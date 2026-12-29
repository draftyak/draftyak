import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { openNativeDraftingSources } from "../ai/drafting-source.ts";
import {
	closeFailedNativeDeviceContext,
	type NativeDeviceApiContext,
	NativeDeviceContextError,
	openNativeDeviceApi,
} from "../api/device/context.ts";
import type { ExtensionLogEntry } from "../extensions/registry.ts";
import { systemClock, type TimerClock, withDeadline } from "../kernel/clock.ts";
import type { HubComposition, HubCompositionLoader } from "../kernel/composition.ts";
import {
	receiveSidecarInput,
	type SidecarInput,
	SidecarInputError,
} from "../kernel/sidecar-input.ts";
import { openSidecarOutput, SidecarOutputError } from "../kernel/sidecar-output.ts";
import { HOLD_RETRY_MS } from "../outbox/scheduler-rules.ts";
import { type ChannelServices, ChannelServicesError } from "./channel-services.ts";
import { loadHubComposition } from "./composition-load.ts";
import { checkLaunch, type LaunchInput, StartupRefusal } from "./preflight.ts";
import { RestoreStartError, restoreFromBackup } from "./restore-start.ts";
import { type SendPath, SendPathError } from "./send-path.ts";
import { HubSessionError } from "./session.ts";
import { bindSidecarResumes } from "./sidecar-resume.ts";
import { bindSidecarShutdown } from "./sidecar-stop.ts";
import { createHubLifecycle, type HubLifecycle, HubLifecycleError } from "./state.ts";

/** How long an exit waits for the last line on stderr, which a pipe may take a moment to accept. */
const STDERR_FLUSH_MS = 500;

const DEVICE_API = {
	testUpstreams: false,
	runtimeMode: "sidecar",
	// The desktop app adds nothing below what the owner wrote.
	footerPolicy: Object.freeze({ footer: "" }),
} as const;
const CODED_ERRORS = [
	StartupRefusal,
	SidecarInputError,
	SidecarOutputError,
	HubLifecycleError,
	HubSessionError,
	NativeDeviceContextError,
	RestoreStartError,
	SendPathError,
	ChannelServicesError,
] as const;
/** A new hub waits for its owner, which is no failure. */
const WAITING: readonly string[] = ["SEND_PATH_NO_OWNER", "CHANNEL_SERVICES_NO_OWNER"];
const ignore = (): void => {};

export interface DesktopHubOptions extends LaunchInput {
	readonly stdin: Readable;
	readonly stdout: Writable;
	readonly stderr: Writable;
	readonly env: Readonly<Record<string, string | undefined>>;
	/** The entry's own folder: the only place the native binding is looked up from. */
	readonly entryFolder: string;
	/** Where signals and uncaught errors arrive: the process. */
	readonly events: Pick<NodeJS.EventEmitter, "on">;
	/** The release that `draftyak status` names. */
	readonly version: string;
	readonly exit: (code: 0 | 1) => void;
	readonly clock?: TimerClock;
	readonly lifecycle?: HubLifecycle;
	readonly open?: typeof openNativeDeviceApi;
	/**
	 * The optional module. It is loaded at every start, since a store that holds its tables opens only
	 * with it and nothing tells before.
	 */
	readonly load?: HubCompositionLoader;
	/** Runs before the hub opens, and only when the first frame names a backup file. */
	readonly restore?: typeof restoreFromBackup;
}

/** Only our own errors carry a fixed code; any other could hold a path or private text. */
function codeOf(error: unknown): string {
	for (const known of CODED_ERRORS) if (error instanceof known) return error.code;
	return "START_FAILED";
}

const incomplete = (error: unknown): boolean =>
	error instanceof NativeDeviceContextError && error.code === "OPEN_INCOMPLETE";

/**
 * The app names and creates the folder; the session then admits and locks it. A name that is its
 * own real path is also set, absolute and existing.
 */
function dataFolder(folder = ""): string {
	try {
		if (realpathSync.native(folder) === folder) return folder;
	} catch {
		// Refused below, without the path.
	}
	throw new StartupRefusal("DATA_DIR_INVALID");
}

/** Beside the entry in a build, or in the native package that a release bundle ships next to it. */
function nativeBinding(entryFolder: string): string {
	const name = `${process.platform}-${process.arch}.node`;
	for (const folder of ["native", "../native/prebuilds"]) {
		const file = path.join(entryFolder, folder, name);
		if (statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
	}
	throw new StartupRefusal("NATIVE_BINDING_MISSING");
}

/**
 * The hub as the desktop app runs it. The first frame on stdin unlocks it, or first makes it from a
 * backup file, and one ready frame on stdout announces it. A shutdown frame, a closed stdin, a signal
 * and every failure end it the same way: through its input and the one binding that stops the
 * lifecycle and exits. A failure leaves one fixed code on stderr, and so does a recovery code that an
 * owner's hub went on without. Settles once the exit was requested.
 */
export async function runDesktopHub(options: DesktopHubOptions): Promise<void> {
	const {
		stdin,
		stdout,
		stderr,
		events,
		version,
		clock = systemClock,
		open = openNativeDeviceApi,
		restore: restoreBackup = restoreFromBackup,
	} = options;
	const exited = Promise.withResolvers<void>();
	const cancel = new AbortController();
	let said = Promise.resolve();
	let failed = false;
	let input: SidecarInput;

	function say(code: string): void {
		said = new Promise((resolve) => {
			stderr.write(`hub: ${code}\n`, () => resolve());
		});
	}
	/** The one entry of the hub's own that says why `draftyak` in a terminal finds no hub. */
	function log({ module, action, refs }: ExtensionLogEntry): void {
		if (failed || module !== "hub" || action !== "control.open_failed") return;
		if (refs.code) say(refs.code);
	}
	async function exit(code: 0 | 1): Promise<void> {
		try {
			await withDeadline(clock, STDERR_FLUSH_MS, () => said);
		} finally {
			options.exit(failed ? 1 : code);
			exited.resolve();
		}
	}
	/** The first failure is the reason; the ones that follow from it stay silent. */
	function fail(code: string): void {
		if (!failed) say(code);
		failed = true;
		void input.dispose();
	}
	const stopping = (): boolean => input.state === "closing" || input.state === "closed";

	stderr.on("error", ignore);
	const output = openSidecarOutput(stdout);
	// Only frames reach stdout from here on: a console.log, a dependency's too, goes to stderr.
	stdout.write = stderr.write.bind(stderr) as typeof stdout.write;
	try {
		const launch = checkLaunch(options);
		if (!launch.temporal) say(launch.warning);
		input = receiveSidecarInput(stdin, { signal: cancel.signal });
	} catch (error) {
		say(codeOf(error));
		return exit(1);
	}

	const lifecycle = options.lifecycle ?? createHubLifecycle({ clock });
	const ended = new AbortController();
	void input.terminal.then(({ code }) => {
		ended.abort();
		if (code !== undefined) fail(code);
	});
	void output.lost.then(() => {
		if (!stopping()) fail("SIDECAR_OUTPUT_LOST");
	});
	for (const signal of ["SIGINT", "SIGTERM"]) events.on(signal, () => cancel.abort());
	for (const event of ["uncaughtException", "unhandledRejection"])
		events.on(event, () => fail("UNEXPECTED_ERROR"));
	void bindSidecarShutdown({ input, lifecycle, clock, exit: (code) => void exit(code) });

	let refusal: unknown;
	async function openDevices(
		folder: string,
		binding: string,
		composition: HubComposition | undefined,
	): Promise<NativeDeviceApiContext> {
		// Taken only here: until now the receiver held them all, and it erases them at any stop.
		const { masterKey, bootstrapSecret, recoveryCode, restore } = input.takeInitial();
		try {
			if (restore) {
				await restoreBackup({
					folder,
					nativeBinding: binding,
					masterKey,
					restore,
					stopping,
					compositionEntry: composition?.entry,
				});
				// A stop that has begun takes no further stop step, so nothing may open after it.
				if (stopping()) throw new HubLifecycleError("HUB_STOPPING");
			}
			const opening = open(
				{ folder, nativeBinding: binding, masterKey, clock, lifecycle, log, composition },
				Object.freeze({ ...DEVICE_API, version }),
				bootstrapSecret,
				recoveryCode,
				openNativeDraftingSources,
			);
			// An open that failed and couldn't close everything gets one more try.
			lifecycle.addStopStep(() =>
				opening.then(ignore, (error) =>
					incomplete(error) ? closeFailedNativeDeviceContext(error) : undefined,
				),
			);
			return await opening;
		} catch (error) {
			refusal = error;
			bootstrapSecret.fill(0);
			recoveryCode?.fill(0);
			if (!incomplete(error)) masterKey.destroy();
			throw error;
		}
	}
	/**
	 * Without the sending and the channels' services the hub still shows, drafts and approves. So a
	 * start is tried until it works: a new hub has no owner yet, and a clock that was set back has to
	 * catch up first. It ends without a result once the hub stops, or when its clock can't wait.
	 */
	async function started<Part>(start: () => Part): Promise<Part> {
		let told = false;
		for (;;) {
			try {
				// Nothing is written while a backup or another maintenance runs.
				if (lifecycle.state === "ready") return start();
			} catch (error) {
				const code = codeOf(error);
				if (!told && !stopping() && !WAITING.includes(code)) {
					say(code);
					told = true;
				}
			}
			await clock.after(HOLD_RETRY_MS, ended.signal);
		}
	}
	/** Neither one waits for the other. The shutdown cuts at once what would outlast it. */
	async function startWork(context: NativeDeviceApiContext): Promise<void> {
		const { keepAwake } = output;
		const { terminal } = input;
		const shared = {
			lifecycle,
			clock,
			// The app takes the last code as the reason of a stop, so nothing may follow that one.
			onError: (code: string) => {
				if (!failed) say(code);
			},
		};
		let sending: SendPath | undefined;
		let services: ChannelServices | undefined;
		void started(() => context.startSending({ ...shared, keepAwake }))
			.then((path) => {
				sending = path;
				return terminal.then(() => path.drain());
			})
			.catch(ignore);
		void started(() => context.startServices(shared))
			.then((channels) => {
				services = channels;
				return terminal.then(() => channels.close());
			})
			.catch(ignore);
		await bindSidecarResumes(input, () => {
			sending?.scheduler.resumed();
			services?.wake();
		});
	}
	try {
		await input.initialReady;
		const folder = dataFolder(options.env.DRAFTYAK_DATA_DIR);
		const binding = nativeBinding(options.entryFolder);
		// The receiver still holds the key: any stop erases it at once and waits for no import.
		const composition = options.load && (await loadHubComposition(options.load));
		const context = await lifecycle.unlock(() => openDevices(folder, binding, composition));
		if (context.recoveryCodeIgnored) say("RECOVERY_CODE_IGNORED");
		await output.ready(context.endpoint);
		void startWork(context).catch(ignore);
	} catch (error) {
		// After a stop the start can't finish; a stop by a fault has already named its code.
		if (!stopping()) fail(codeOf(refusal ?? error));
	}
	return exited.promise;
}
