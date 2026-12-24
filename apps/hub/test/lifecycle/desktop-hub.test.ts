import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { SNAPSHOT_UNICODE_VERSION } from "@draftyak/protocol/snapshot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NativeDeviceContextError, openNativeDeviceApi } from "../../src/api/device/context.ts";
import { CredentialKindRegistry } from "../../src/credentials/registry.ts";
import { MAX_WAIT_MS, systemClock, type TimerClock } from "../../src/kernel/clock.ts";
import type {
	HubComposed,
	HubCompositionAdapter,
	HubCompositionLoader,
} from "../../src/kernel/composition.ts";
import { HUB_COMPOSITION_RUNTIME } from "../../src/kernel/composition-runtime.ts";
import { loadComposition } from "../../src/kernel/compositions.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { ChannelServicesError } from "../../src/lifecycle/channel-services.ts";
import { type DesktopHubOptions, runDesktopHub } from "../../src/lifecycle/desktop-hub.ts";
import { RestoreStartError } from "../../src/lifecycle/restore-start.ts";
import { createLifecycleScheduler } from "../../src/lifecycle/scheduler.ts";
import { SendPathError } from "../../src/lifecycle/send-path.ts";
import { HubSessionError } from "../../src/lifecycle/session.ts";
import { createHubLifecycle } from "../../src/lifecycle/state.ts";
import type { SchedulerTick } from "../../src/outbox/scheduler-loop.ts";
import { settle } from "../kernel/fake-clock.ts";
import { nativeBinding } from "../store/helpers.ts";

const closeFailed = vi.hoisted(() => vi.fn<(error: unknown) => Promise<void>>());
vi.mock("../../src/api/device/context.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../src/api/device/context.ts")>()),
	closeFailedNativeDeviceContext: closeFailed,
}));

type Open = typeof openNativeDeviceApi;
type Devices = Awaited<ReturnType<Open>>;

/** A slow CI disk can stretch a start past the one second that waitFor allows by default. */
const until = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: 15_000 });

const CANARY = "DYTEST-PRIVATE-DETAIL";
const HID = "0cdac297491e0980".padEnd(64, "ab");
const READY = { ready: true, l2Port: 47_614, hubId: "DYK-0CDA-C297-491E-0980", hid: HID };
const BINDING = `${process.platform}-${process.arch}.node`;

let root: string;
let folder: string;
let entry: string;

function placeBinding(directory: string): string {
	mkdirSync(directory, { recursive: true });
	const file = path.join(directory, BINDING);
	writeFileSync(file, "DYTEST binding");
	return file;
}

beforeEach(() => {
	const temporary = realpathSync.native(os.tmpdir());
	root = realpathSync.native(mkdtempSync(path.join(temporary, "draftyak-desktop-hub-")));
	folder = path.join(root, "data");
	entry = path.join(root, "app", "hub");
	mkdirSync(folder);
	placeBinding(path.join(entry, "native"));
	closeFailed.mockReset().mockResolvedValue(undefined);
	// The launch check reads the live environment, where a developer's own Node settings may be.
	for (const name of Object.keys(process.env))
		if (/^(?:NODE_(?!ENV$)|OPENSSL_CONF$|CREDENTIALS_DIRECTORY$|DRAFTYAK_MASTER_KEY$)/i.test(name))
			vi.stubEnv(name, undefined);
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

function frame(value: unknown): Buffer {
	const body = Buffer.from(JSON.stringify(value), "utf8");
	const header = Buffer.alloc(4);
	header.writeUInt32BE(body.length);
	return Buffer.concat([header, body]);
}
const initial = (
	key: Uint8Array = randomBytes(32),
	secret: Uint8Array = randomBytes(16),
	code?: Uint8Array,
): Buffer =>
	frame({
		masterKey: Buffer.from(key).toString("hex"),
		bootstrapSecret: Buffer.from(secret).toString("hex"),
		...(code && { recoveryCode: Buffer.from(code).toString("hex") }),
	});
const firstStart = (): Buffer => initial(undefined, undefined, randomBytes(20));
const shutdown = (): Buffer => frame({ shutdown: true });

function sink() {
	const chunks: Buffer[] = [];
	const stream = new Writable({
		write(chunk: Buffer, _encoding, done) {
			chunks.push(Buffer.from(chunk));
			done();
		},
	});
	return {
		stream,
		text: (): string => Buffer.concat(chunks).toString("utf8"),
		/** Every byte has to belong to a frame. */
		frames(): unknown[] {
			const bytes = Buffer.concat(chunks);
			const frames: unknown[] = [];
			for (let at = 0; at < bytes.length; ) {
				const end = at + 4 + bytes.readUInt32BE(at);
				expect(end).toBeLessThanOrEqual(bytes.length);
				frames.push(JSON.parse(bytes.toString("utf8", at + 4, end)));
				at = end;
			}
			return frames;
		},
	};
}

function manualClock() {
	const waits: { readonly ms: number; readonly fire: () => void }[] = [];
	const clock: TimerClock = {
		wallMs: () => 0,
		monotonicMs: () => 0,
		after: (ms, signal) =>
			new Promise<void>((resolve, reject) => {
				waits.push({ ms, fire: resolve });
				signal?.addEventListener("abort", () => reject(new Error("DYTEST-ABORTED")), {
					once: true,
				});
			}),
	};
	return { clock, waits };
}

type StartSending = Devices["startSending"];
/** A real loop with its own work. Its waits aren't among those of the hub's own clock. */
const sendingWith =
	(tick: SchedulerTick): StartSending =>
	({ lifecycle }) => {
		const scheduler = createLifecycleScheduler({ lifecycle, clock: systemClock, tick });
		return {
			scheduler,
			holds: () => [],
			watch: () => () => {},
			drain: async () => {},
			close: () => scheduler.stop(),
		};
	};
const startSending = sendingWith(() => MAX_WAIT_MS);
type StartServices = Devices["startServices"];
const startServices: StartServices = () => ({
	wake: () => {},
	watch: () => () => {},
	close: async () => {},
});
const devices = (
	close: () => Promise<void>,
	start: StartSending = startSending,
	services: StartServices = startServices,
): Devices =>
	({
		endpoint: { address: "127.0.0.1", port: READY.l2Port, hid: HID },
		close,
		startSending: start,
		startServices: services,
	}) as unknown as Devices;

/** A hub that has an owner and was given a code that isn't its own. */
const ownersHub = (close: () => Promise<void>): Devices => ({
	...devices(close),
	recoveryCodeIgnored: true,
});

function launch(overrides: Partial<DesktopHubOptions> = {}) {
	const stdin = new Readable({ read() {} });
	const stdout = sink();
	const stderr = sink();
	const events = new EventEmitter();
	const exit = vi.fn((_code: 0 | 1) => {});
	const close = vi.fn(async () => {});
	const open = vi.fn<Open>(async () => devices(close));
	const done = runDesktopHub({
		stdin,
		stdout: stdout.stream,
		stderr: stderr.stream,
		argv: [],
		execArgv: ["--disable-sigusr1"],
		ipc: false,
		unicodeVersion: SNAPSHOT_UNICODE_VERSION,
		temporal: {},
		env: { DRAFTYAK_DATA_DIR: folder },
		entryFolder: entry,
		events,
		version: "0.4.0",
		exit,
		open,
		...overrides,
	});
	return { stdin, stdout, stderr, events, exit, close, open, done };
}
type Hub = ReturnType<typeof launch>;

const announced = (hub: Hub): Promise<void> =>
	until(() => expect(hub.stdout.frames()).toEqual([READY]));

/** An optional module whose code arrives, or fails to, when the test says so. */
function optionalModule() {
	const composition = Object.freeze({
		entry: Object.freeze({ namespace: "notes", migrations: folder }),
		credentialKinds: new CredentialKindRegistry(),
		compose: async () => ({}) as HubComposed,
	});
	const adapter = vi.fn<HubCompositionAdapter>(() => composition);
	const { promise, resolve, reject } = Promise.withResolvers<{ default: HubCompositionAdapter }>();
	return {
		composition,
		adapter,
		load: vi.fn<HubCompositionLoader>(() => promise),
		arrive: () => resolve({ default: adapter }),
		fail: () => reject(new Error(CANARY)),
	};
}

async function ended(hub: Hub, code: 0 | 1, line = ""): Promise<void> {
	await hub.done;
	expect(hub.exit).toHaveBeenCalledExactlyOnceWith(code);
	expect(hub.stderr.text()).toBe(line === "" ? "" : `hub: ${line}\n`);
	expect(hub.stdin.destroyed).toBe(true);
}

describe("start and stop", () => {
	it.each(["shutdown", "eof"] as const)(
		"announces itself once and exits with 0 after closing its services on %s",
		async (reason) => {
			const hub = launch();
			hub.stdin.push(initial());
			await announced(hub);
			expect(hub.close).not.toHaveBeenCalled();
			hub.stdin.push(reason === "shutdown" ? shutdown() : null);
			await ended(hub, 0);
			expect(hub.close).toHaveBeenCalledTimes(1);
			expect(hub.stdout.frames()).toEqual([READY]);
		},
	);

	it("opens the app's folder once with the frame's own key and secret", async () => {
		const key = randomBytes(32);
		const secret = randomBytes(16);
		const hub = launch();
		hub.stdin.push(initial(key, secret));
		await announced(hub);
		expect(hub.open).toHaveBeenCalledTimes(1);
		const [options, config, bootstrapSecret] = hub.open.mock.calls[0] ?? expect.unreachable();
		expect(options.folder).toBe(folder);
		expect(options.nativeBinding).toBe(path.join(entry, "native", BINDING));
		// The session's daily maintenance follows this state.
		expect(options.lifecycle?.state).toBe("ready");
		expect(options.masterKey.derive("db")).toEqual(new MasterKey(key).derive("db"));
		expect(options.composition).toBeUndefined();
		expect(bootstrapSecret).toEqual(secret);
		expect(config).toEqual({
			testUpstreams: false,
			runtimeMode: "sidecar",
			footerPolicy: { footer: "" },
			version: "0.4.0",
		});
		expect(Object.isFrozen(config)).toBe(true);
		expect(Object.isFrozen(config.footerPolicy)).toBe(true);
		hub.stdin.push(null);
		await ended(hub, 0);
	});

	it("hands over the recovery code that a frame has, and none for a frame without", async () => {
		const code = randomBytes(20);
		for (const sent of [code, undefined]) {
			const hub = launch();
			hub.stdin.push(initial(undefined, undefined, sent));
			await announced(hub);
			expect(hub.open.mock.calls[0]?.[3]).toEqual(sent);
			hub.stdin.push(shutdown());
			await ended(hub, 0);
		}
	});

	it("goes on with a hint when an owner's hub doesn't take the recovery code", async () => {
		const hub = launch({ open: async () => ownersHub(hub.close) });
		hub.stdin.push(firstStart());
		await announced(hub);
		expect(hub.stderr.text()).toBe("hub: RECOVERY_CODE_IGNORED\n");
		hub.stdin.push(shutdown());
		await ended(hub, 0, "RECOVERY_CODE_IGNORED");
		expect(hub.close).toHaveBeenCalledTimes(1);
	});

	it("doesn't let that hint follow the reason why a start ends", async () => {
		const opening = Promise.withResolvers<Devices>();
		const open = vi.fn<Open>(() => opening.promise);
		const hub = launch({ open });
		hub.stdin.push(firstStart());
		await until(() => expect(open).toHaveBeenCalledTimes(1));
		hub.stdout.stream.destroy();
		await until(() => expect(hub.stdin.destroyed).toBe(true));
		opening.resolve(ownersHub(hub.close));
		await ended(hub, 1, "SIDECAR_OUTPUT_LOST");
		expect(hub.close).toHaveBeenCalledTimes(1);
	});

	it("says by one code why the control channel didn't open, and nothing else of the log", async () => {
		const open = vi.fn<Open>(async ({ log }) => {
			const warning = { level: "warn", refs: { code: CANARY } } as const;
			log?.({ ...warning, module: "hub", action: "snapshots.expiry_failed" });
			log?.({ ...warning, module: "dytest", action: "control.open_failed" });
			const refs = { code: "CONTROL_PLACE_TAKEN" };
			log?.({ ...warning, module: "hub", action: "control.open_failed", refs });
			return devices(async () => {});
		});
		const hub = launch({ open });
		hub.stdin.push(initial());
		await announced(hub);
		hub.stdin.push(null);
		await ended(hub, 0, "CONTROL_PLACE_TAKEN");
	});

	it("closes a store that was still opening when the stop came and never announces it", async () => {
		const opening = Promise.withResolvers<Devices>();
		const open = vi.fn<Open>(() => opening.promise);
		const hub = launch({ open });
		hub.stdin.push(initial());
		await until(() => expect(open).toHaveBeenCalledTimes(1));
		hub.stdin.push(shutdown());
		await until(() => expect(hub.stdin.destroyed).toBe(true));
		expect(hub.exit).not.toHaveBeenCalled();
		opening.resolve(devices(hub.close));
		await ended(hub, 0);
		expect(hub.close).toHaveBeenCalledTimes(1);
		expect(hub.stdout.text()).toBe("");
	});

	it("starts sending after the ready frame and stops it before the devices close", async () => {
		const { clock } = manualClock();
		const order: string[] = [];
		const close = async (): Promise<void> => void order.push("devices closed");
		const start = vi.fn<StartSending>((options) => {
			order.push(`started while ${options.lifecycle.state}`);
			void options.keepAwake?.(1_800_000_000_000);
			const sending = startSending(options);
			// A request is under way. The stop waits for it, so nothing else may have to cut it.
			const running = options.lifecycle.beginClaim();
			options.lifecycle.addStopStep(() => void order.push("stop steps"));
			return {
				...sending,
				async drain() {
					order.push("drained");
					running.release();
				},
			};
		});
		const hub = launch({ clock, open: async () => devices(close, start) });
		hub.stdin.push(initial());
		await until(() => expect(start).toHaveBeenCalledTimes(1));
		expect(hub.stdout.frames()).toEqual([READY, { keepAwake: 1_800_000_000_000 }]);
		hub.stdin.push(shutdown());
		await ended(hub, 0);
		expect(order).toEqual(["started while ready", "drained", "stop steps", "devices closed"]);
	});

	it("writes to stderr what goes wrong while it sends", async () => {
		const start = vi.fn<StartSending>((options) => {
			options.onError?.("SEND_NOT_SETTLED");
			return startSending(options);
		});
		const hub = launch({ open: async () => devices(async () => {}, start) });
		hub.stdin.push(initial());
		await until(() => expect(start).toHaveBeenCalledTimes(1));
		hub.stdin.push(shutdown());
		await ended(hub, 0, "SEND_NOT_SETTLED");
	});

	it("starts sending as soon as it can, and says once that it can't", async () => {
		const { clock, waits } = manualClock();
		const lifecycle = createHubLifecycle({ clock });
		const reasons: string[] = [];
		const opened = sendingWith(({ reason }) => {
			reasons.push(reason);
			return MAX_WAIT_MS;
		});
		const refusals = ["SEND_PATH_NO_OWNER", "SEND_PATH_UNAVAILABLE", "SEND_PATH_UNAVAILABLE"];
		const start = vi.fn<StartSending>((options) => {
			const code = refusals.shift();
			if (code) throw new SendPathError(code as SendPathError["code"]);
			return opened(options);
		});
		const next = async (tries: number): Promise<void> => {
			await until(() => expect(waits).toHaveLength(tries));
			expect(waits.at(-1)?.ms).toBe(15_000);
			waits.at(-1)?.fire();
		};
		const hub = launch({ clock, lifecycle, open: async () => devices(async () => {}, start) });
		hub.stdin.push(initial());
		await next(1);
		await next(2);
		await until(() => expect(waits).toHaveLength(3));
		const lease = await lifecycle.enterMaintenance();
		await next(3);
		await until(() => expect(waits).toHaveLength(4));
		expect(start).toHaveBeenCalledTimes(3);
		lease.release();
		await next(4);
		await until(() => expect(reasons).toEqual(["start"]));
		expect(start).toHaveBeenCalledTimes(4);
		hub.stdin.push(frame({ power: "resumed" }));
		await until(() => expect(reasons).toEqual(["start", "resumed"]));
		hub.stdin.push(shutdown());
		await ended(hub, 0, "SEND_PATH_UNAVAILABLE");
	});

	it("goes on without sending when the send path can't open", async () => {
		const start: StartSending = () => {
			throw new SendPathError("SEND_PATH_UNAVAILABLE");
		};
		const hub = launch({ open: async () => devices(async () => {}, start) });
		hub.stdin.push(initial());
		await until(() => expect(hub.stderr.text()).toBe("hub: SEND_PATH_UNAVAILABLE\n"));
		expect(hub.stdout.frames()).toEqual([READY]);
		expect(hub.exit).not.toHaveBeenCalled();
		// Resumed frames that nothing reads don't hold up the shutdown.
		for (let wake = 0; wake < 3; wake++) {
			hub.stdin.push(frame({ power: "resumed" }));
			await new Promise((resolve) => setImmediate(resolve));
		}
		expect(hub.stdin.readableLength).toBe(0);
		hub.stdin.push(shutdown());
		await ended(hub, 0, "SEND_PATH_UNAVAILABLE");
	});

	it("runs the channels' services from the ready frame until the shutdown, which cuts them at once", async () => {
		const { clock } = manualClock();
		const lifecycle = createHubLifecycle({ clock });
		const order: string[] = [];
		const wake = vi.fn();
		const start = vi.fn<StartServices>((options) => {
			order.push(`started while ${options.lifecycle.state}`);
			options.lifecycle.addStopStep(() => void order.push("stop steps"));
			options.onError?.("SYNC_STORE");
			return {
				wake,
				watch: () => () => {},
				close: async () => void order.push("services closed"),
			};
		});
		const close = async (): Promise<void> => void order.push("devices closed");
		const reasons: string[] = [];
		const sending = sendingWith(({ reason }) => {
			reasons.push(reason);
			return MAX_WAIT_MS;
		});
		const hub = launch({ clock, lifecycle, open: async () => devices(close, sending, start) });
		hub.stdin.push(initial());
		await until(() => expect(start).toHaveBeenCalledTimes(1));
		expect(hub.stdout.frames()).toEqual([READY]);
		await until(() => expect(reasons).toEqual(["start"]));
		expect(wake).not.toHaveBeenCalled();
		hub.stdin.push(frame({ power: "resumed" }));
		await until(() => expect(reasons).toEqual(["start", "resumed"]));
		expect(wake).toHaveBeenCalledTimes(1);

		// The hub's own stop steps still wait for this send.
		const claim = lifecycle.beginClaim();
		hub.stdin.push(shutdown());
		await until(() => expect(order).toEqual(["started while ready", "services closed"]));
		claim.release();
		await ended(hub, 0, "SYNC_STORE");
		expect(order.slice(2)).toEqual(["stop steps", "devices closed"]);
	});

	it("tries the services again until there is an owner, whatever becomes of the sending", async () => {
		const { clock, waits } = manualClock();
		const wake = vi.fn();
		const refusals = ["NO_OWNER", "UNAVAILABLE", "UNAVAILABLE"] as const;
		let tries = 0;
		const start: StartServices = () => {
			const refusal = refusals[tries++];
			if (refusal) throw new ChannelServicesError(`CHANNEL_SERVICES_${refusal}`);
			return { wake, watch: () => () => {}, close: async () => {} };
		};
		const noSending: StartSending = () => {
			throw new SendPathError("SEND_PATH_NO_OWNER");
		};
		const hub = launch({ clock, open: async () => devices(async () => {}, noSending, start) });
		hub.stdin.push(initial());
		for (let round = 1; round <= refusals.length; round++) {
			await until(() => expect(waits).toHaveLength(2 * round));
			expect(tries).toBe(round);
			// A resume finds nothing to wake yet, and ends no wait.
			hub.stdin.push(frame({ power: "resumed" }));
			await settle(10);
			for (const { ms, fire } of waits.slice(-2)) {
				expect(ms).toBe(15_000);
				fire();
			}
		}
		await until(() => expect(tries).toBe(4));
		expect(wake).not.toHaveBeenCalled();
		hub.stdin.push(frame({ power: "resumed" }));
		await until(() => expect(wake).toHaveBeenCalledTimes(1));
		hub.stdin.push(shutdown());
		await ended(hub, 0, "CHANNEL_SERVICES_UNAVAILABLE");
		expect(tries).toBe(4);
	});

	it("goes on without the services, and still sends", async () => {
		const reasons: string[] = [];
		const sending = sendingWith(({ reason }) => {
			reasons.push(reason);
			return MAX_WAIT_MS;
		});
		const start: StartServices = () => {
			throw new Error(CANARY);
		};
		const hub = launch({ open: async () => devices(async () => {}, sending, start) });
		hub.stdin.push(initial());
		await until(() => expect(hub.stderr.text()).toBe("hub: START_FAILED\n"));
		hub.stdin.push(frame({ power: "resumed" }));
		await until(() => expect(reasons).toEqual(["start", "resumed"]));
		expect(hub.exit).not.toHaveBeenCalled();
		hub.stdin.push(shutdown());
		await ended(hub, 0, "START_FAILED");
	});

	it("exits with 1 when a claim is still open after ten seconds", async () => {
		const { clock, waits } = manualClock();
		const lifecycle = createHubLifecycle({ clock });
		const hub = launch({ clock, lifecycle });
		hub.stdin.push(initial());
		await announced(hub);
		lifecycle.beginClaim();
		hub.stdin.push(shutdown());
		await until(() => expect(waits.map(({ ms }) => ms)).toEqual([10_000, 10_000]));
		expect(hub.exit).not.toHaveBeenCalled();
		for (const { fire } of [...waits]) fire();
		await ended(hub, 1);
	});

	it.each(["SIGINT", "SIGTERM"])("closes its services on %s and exits with 1", async (signal) => {
		const hub = launch();
		hub.stdin.push(initial());
		await announced(hub);
		hub.events.emit(signal, signal);
		await ended(hub, 1);
		expect(hub.close).toHaveBeenCalledTimes(1);
	});

	it("ends without a word when the signal comes before the first frame", async () => {
		const hub = launch();
		hub.events.emit("SIGTERM", "SIGTERM");
		await ended(hub, 1);
		expect(hub.stdout.text()).toBe("");
	});
});

describe("the optional module", () => {
	it("is loaded once the key is here, before the store opens with its composition", async () => {
		const { composition, adapter, load, arrive } = optionalModule();
		const hub = launch({ load });
		await new Promise((resolve) => setImmediate(resolve));
		expect(load).not.toHaveBeenCalled();
		hub.stdin.push(initial());
		await until(() => expect(load).toHaveBeenCalledTimes(1));
		expect(hub.open).not.toHaveBeenCalled();
		arrive();
		await announced(hub);
		expect(adapter).toHaveBeenCalledExactlyOnceWith(HUB_COMPOSITION_RUNTIME);
		const opened = hub.open.mock.calls[0]?.[0].composition;
		expect(opened).toEqual({ ...composition, compose: expect.any(Function) });
		expect(opened?.credentialKinds).toBe(composition.credentialKinds);
		hub.stdin.push(null);
		await ended(hub, 0);
		expect(load).toHaveBeenCalledTimes(1);
	});

	it.each<[string, (hub: Hub) => unknown, 0 | 1, "arrive" | "fail"]>([
		["a shutdown frame", (hub) => hub.stdin.push(shutdown()), 0, "arrive"],
		["a closed stdin", (hub) => hub.stdin.push(null), 0, "fail"],
		["a signal", (hub) => hub.events.emit("SIGTERM", "SIGTERM"), 1, "arrive"],
	])(
		"still loading holds up no stop by %s, and nothing opens later",
		async (_, stop, code, late) => {
			const destroy = vi.spyOn(MasterKey.prototype, "destroy");
			const module = optionalModule();
			const hub = launch({ load: module.load });
			hub.stdin.push(initial());
			await until(() => expect(module.load).toHaveBeenCalledTimes(1));
			stop(hub);
			await until(() => expect(hub.exit).toHaveBeenCalledExactlyOnceWith(code));
			const erased = destroy.mock.contexts as MasterKey[];
			expect(erased).toHaveLength(1);
			expect(() => erased[0]?.derive("db")).toThrow("locked");
			module[late]();
			await ended(hub, code);
			expect(hub.open).not.toHaveBeenCalled();
			expect(hub.stdout.text()).toBe("");
		},
	);

	it("connected to the hub, starts with it every time, and its store never opens without it", async () => {
		// Windows removes no loaded binding, so this opens the built one instead of a copy.
		const open: Open = (session, ...rest) =>
			openNativeDeviceApi({ ...session, nativeBinding }, ...rest);
		const key = randomBytes(32);
		for (let start = 0; start < 2; start++) {
			const hub = launch({ open, load: loadComposition });
			hub.stdin.push(initial(key));
			await until(() => expect(hub.stdout.frames()).toMatchObject([{ ready: true }]));
			hub.stdin.push(shutdown());
			await ended(hub, 0);
		}
		const hub = launch({ open });
		hub.stdin.push(initial(key));
		await ended(hub, 1, "STORE_UNAVAILABLE");
	});
});

describe("standard output and errors", () => {
	it("sends every other writer to stderr", async () => {
		const stdout = sink();
		const open = vi.fn<Open>(async () => {
			stdout.stream.write("a dependency's console line\n");
			return devices(async () => {});
		});
		const hub = launch({ stdout: stdout.stream, open });
		hub.stdin.push(initial());
		await until(() => expect(stdout.frames()).toEqual([READY]));
		stdout.stream.write("another one\n");
		expect(stdout.frames()).toEqual([READY]);
		expect(hub.stderr.text()).toBe("a dependency's console line\nanother one\n");
		hub.stdin.push(null);
		await hub.done;
	});

	it("stops by itself when stdout is lost after the ready frame", async () => {
		const hub = launch();
		hub.stdin.push(initial());
		await announced(hub);
		hub.stdout.stream.destroy();
		await ended(hub, 1, "SIDECAR_OUTPUT_LOST");
		expect(hub.close).toHaveBeenCalledTimes(1);
	});

	it("stops by itself when the ready frame can't be written", async () => {
		const stdout = new Writable({ write: (_frame, _encoding, done) => done(new Error(CANARY)) });
		const hub = launch({ stdout });
		hub.stdin.push(initial());
		await ended(hub, 1, "SIDECAR_OUTPUT_LOST");
		expect(hub.close).toHaveBeenCalledTimes(1);
	});

	it.each(["uncaughtException", "unhandledRejection"])(
		"stops on %s with a fixed code instead of the error",
		async (event) => {
			const hub = launch();
			hub.stdin.push(initial());
			await announced(hub);
			hub.events.emit(event, new Error(CANARY));
			hub.events.emit(event, new Error(CANARY));
			await ended(hub, 1, "UNEXPECTED_ERROR");
			expect(hub.close).toHaveBeenCalledTimes(1);
		},
	);

	/** A hub whose services are still closing after a shutdown frame. */
	async function closingHub(): Promise<{ hub: Hub; finish: () => void }> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const close = vi.fn(() => promise);
		const hub = launch({ open: async () => devices(close) });
		hub.stdin.push(initial());
		await announced(hub);
		hub.stdin.push(shutdown());
		await until(() => expect(close).toHaveBeenCalledTimes(1));
		return { hub, finish: resolve };
	}

	it("doesn't call a stop clean when an error escapes during it", async () => {
		const { hub, finish } = await closingHub();
		hub.events.emit("uncaughtException", new Error(CANARY));
		finish();
		await ended(hub, 1, "UNEXPECTED_ERROR");
	});

	it("keeps the reason of a stop as the last line, whatever a service reports after it", async () => {
		const reports: (() => void)[] = [];
		const closing = Promise.withResolvers<void>();
		const close = vi.fn(() => closing.promise);
		const context = devices(
			close,
			(options) => {
				reports.push(() => options.onError?.("SEND_NOT_SETTLED"));
				return startSending(options);
			},
			(options) => {
				reports.push(() => options.onError?.("SYNC_STORE"));
				return startServices(options);
			},
		);
		const open = vi.fn<Open>(async ({ log }) => {
			const refs = { code: "CONTROL_PLACE_TAKEN" };
			const entry = { level: "warn", module: "hub", action: "control.open_failed", refs } as const;
			reports.push(() => log?.(entry));
			return context;
		});
		const hub = launch({ open });
		hub.stdin.push(initial());
		await until(() => expect(reports).toHaveLength(3));
		hub.events.emit("uncaughtException", new Error(CANARY));
		await until(() => expect(close).toHaveBeenCalledTimes(1));
		for (const report of reports) report();
		closing.resolve();
		await ended(hub, 1, "UNEXPECTED_ERROR");
	});

	it("stays clean when the app closes stdout after it asked for a stop", async () => {
		const { hub, finish } = await closingHub();
		hub.stdout.stream.destroy();
		await once(hub.stdout.stream, "close");
		finish();
		await ended(hub, 0);
	});

	it.each(["the line is taken", "half a second has passed"])(
		"exits after a refusal only once %s",
		async (release) => {
			const { clock, waits } = manualClock();
			const lines: { readonly text: string; readonly taken: () => void }[] = [];
			const stderr = new Writable({
				write: (chunk: Buffer, _encoding, taken) =>
					void lines.push({ text: chunk.toString("utf8"), taken }),
			});
			const hub = launch({ clock, stderr, argv: ["serve"] });
			await until(() => expect(waits.map(({ ms }) => ms)).toEqual([500]));
			expect(lines.map(({ text }) => text)).toEqual(["hub: LAUNCH_ARGUMENTS\n"]);
			expect(hub.exit).not.toHaveBeenCalled();
			if (release === "the line is taken") lines[0]?.taken();
			else waits[0]?.fire();
			await hub.done;
			expect(hub.exit).toHaveBeenCalledExactlyOnceWith(1);
		},
	);

	it("keeps running when stderr breaks", async () => {
		const stderr = new Writable({ write: (_line, _encoding, done) => done(new Error(CANARY)) });
		const hub = launch({ stderr, temporal: undefined });
		hub.stdin.push(initial());
		await announced(hub);
		hub.stdin.push(shutdown());
		await ended(hub, 0);
	});
});

describe("refused starts", () => {
	it.each([
		["an argument", { argv: ["serve"] }, "LAUNCH_ARGUMENTS"],
		["a missing flag", { execArgv: [] }, "LAUNCH_FLAGS"],
		["an extra flag", { execArgv: ["--disable-sigusr1", "--inspect"] }, "LAUNCH_FLAGS"],
		["an open IPC channel", { ipc: true }, "LAUNCH_FLAGS"],
		["another Unicode version", { unicodeVersion: "16.0" }, "UNICODE_VERSION"],
	])("refuses %s before it reads stdin", async (_, overrides, code) => {
		const hub = launch(overrides);
		hub.stdin.push(initial());
		await hub.done;
		expect(hub.exit).toHaveBeenCalledExactlyOnceWith(1);
		expect(hub.stderr.text()).toBe(`hub: ${code}\n`);
		expect(hub.stdout.text()).toBe("");
		expect(hub.stdin.readableDidRead).toBe(false);
		expect(hub.open).not.toHaveBeenCalled();
	});

	it("only warns when Temporal is missing", async () => {
		const hub = launch({ temporal: undefined });
		hub.stdin.push(initial());
		await announced(hub);
		hub.stdin.push(shutdown());
		await ended(hub, 0, "TEMPORAL_MISSING");
	});

	it("refuses a stdin that something else has read", async () => {
		const stdin = new Readable({ read() {} });
		stdin.on("data", () => {});
		const hub = launch({ stdin });
		await hub.done;
		expect(hub.exit).toHaveBeenCalledExactlyOnceWith(1);
		expect(hub.stderr.text()).toBe("hub: SIDECAR_INPUT_SOURCE\n");
	});

	const oversized = Buffer.alloc(4);
	oversized.writeUInt32BE(1_048_577);
	it.each([
		["a malformed frame", () => [frame({ masterKey: CANARY })], "SIDECAR_INPUT_FORMAT"],
		["an oversized frame", () => [Buffer.from(oversized)], "SIDECAR_INPUT_BOUNDS"],
		["a partial frame", () => [initial().subarray(0, 40), null], "SIDECAR_INPUT_TRUNCATED"],
		["no frame at all", () => [null], "SIDECAR_INPUT_TRUNCATED"],
		["a control frame first", () => [shutdown()], "SIDECAR_INPUT_ORDER"],
		["a repeated first frame", () => [initial(), initial()], "SIDECAR_INPUT_ORDER"],
	])("refuses %s", async (_, input, code) => {
		const hub = launch();
		for (const chunk of input()) hub.stdin.push(chunk);
		await ended(hub, 1, code);
		expect(hub.open).not.toHaveBeenCalled();
		expect(hub.stdout.text()).toBe("");
	});

	it("names a frame that breaks the order after the hub is ready", async () => {
		const hub = launch();
		hub.stdin.push(initial());
		await announced(hub);
		hub.stdin.push(initial());
		await ended(hub, 1, "SIDECAR_INPUT_ORDER");
		expect(hub.close).toHaveBeenCalledTimes(1);
		expect(hub.stdout.frames()).toEqual([READY]);
	});

	/** The receiver still holds the key when nothing was opened, and erases it as the hub stops. */
	async function refusedUnopened(hub: Hub, code: string): Promise<void> {
		const destroy = vi.spyOn(MasterKey.prototype, "destroy");
		hub.stdin.push(initial());
		await ended(hub, 1, code);
		expect(hub.open).not.toHaveBeenCalled();
		expect(hub.stdout.text()).toBe("");
		const erased = destroy.mock.contexts as MasterKey[];
		expect(erased).toHaveLength(1);
		expect(() => erased[0]?.derive("db")).toThrow("locked");
	}

	it.each([
		["no data folder", () => undefined],
		["an empty data folder name", () => ""],
		["a relative data folder", () => "."],
		["a data folder that doesn't exist", () => path.join(root, CANARY)],
		["another spelling of the data folder", () => `${folder}${path.sep}`],
	])("refuses %s and erases the key", async (_, name) => {
		const hub = launch({ env: { DRAFTYAK_DATA_DIR: name() } });
		await refusedUnopened(hub, "DATA_DIR_INVALID");
	});

	it("refuses to start without the native binding and erases the key", async () => {
		rmSync(path.join(entry, "native"), { recursive: true });
		await refusedUnopened(launch(), "NATIVE_BINDING_MISSING");
	});

	it.each<[string, HubCompositionLoader]>([
		["can't be imported", () => Promise.reject(new Error(CANARY))],
		["gives no adapter", async () => ({}) as Awaited<ReturnType<HubCompositionLoader>>],
		[
			"refuses the hub's functions",
			async () => ({
				default: () => {
					throw new Error(CANARY);
				},
			}),
		],
		["makes no composition", async () => ({ default: () => ({}) as never })],
	])("names an optional module that %s by one code and erases the key", async (_, load) => {
		await refusedUnopened(launch({ load }), "COMPOSITION_UNAVAILABLE");
	});

	it("loads no optional module for a data folder it refuses", async () => {
		const { load } = optionalModule();
		await refusedUnopened(launch({ env: {}, load }), "DATA_DIR_INVALID");
		expect(load).not.toHaveBeenCalled();
	});

	it("falls back to the native package beside the hub in a release bundle", async () => {
		const bundled = placeBinding(path.join(root, "app", "native", "prebuilds"));
		for (const expected of [path.join(entry, "native", BINDING), bundled]) {
			const hub = launch();
			hub.stdin.push(initial());
			await announced(hub);
			expect(hub.open.mock.calls[0]?.[0].nativeBinding).toBe(expected);
			hub.stdin.push(null);
			await ended(hub, 0);
			rmSync(path.join(entry, "native"), { recursive: true, force: true });
		}
	});

	it.each([
		["a wrong key", () => new HubSessionError("UNLOCK_REFUSED"), "UNLOCK_REFUSED"],
		["a folder in use", () => new HubSessionError("SESSION_ACTIVE"), "SESSION_ACTIVE"],
		["a refused listener", () => new NativeDeviceContextError("OPEN_REFUSED"), "OPEN_REFUSED"],
		[
			"a refused recovery code",
			() => new NativeDeviceContextError("RECOVERY_CODE_REFUSED"),
			"RECOVERY_CODE_REFUSED",
		],
		["an unknown error", () => new Error(CANARY), "START_FAILED"],
		["an object that only looks like ours", () => ({ code: CANARY }), "START_FAILED"],
	])("names %s by a fixed code and erases what the app sent", async (_, reason, code) => {
		const open = vi.fn<Open>(async () => {
			throw reason();
		});
		const hub = launch({ open });
		hub.stdin.push(firstStart());
		await ended(hub, 1, code);
		expect(hub.stdout.text()).toBe("");
		expect(open).toHaveBeenCalledTimes(1);
		const [options, , ...sent] = open.mock.calls[0] ?? expect.unreachable();
		expect(() => options.masterKey.derive("db")).toThrow("locked");
		expect(sent).toEqual([Buffer.alloc(16), Buffer.alloc(20)]);
		expect(closeFailed).not.toHaveBeenCalled();
	});
});

describe("a start from a backup file", () => {
	type Restore = NonNullable<DesktopHubOptions["restore"]>;
	const code = randomBytes(20);
	const pin = "27182818";
	const file = path.resolve(CANARY, "Sicherung ä.dyk");
	const restoring = (key: Uint8Array = randomBytes(32), secret: Uint8Array = randomBytes(16)) =>
		frame({
			masterKey: Buffer.from(key).toString("hex"),
			bootstrapSecret: Buffer.from(secret).toString("hex"),
			recoveryCode: code.toString("hex"),
			pin,
			backupFile: Buffer.from(file).toString("hex"),
		});

	it("restores into the app's folder, then opens it with the same key and secret", async () => {
		const secret = randomBytes(16);
		const restored = Promise.withResolvers<void>();
		const restore = vi.fn<Restore>(({ restore: material }) => {
			expect(material.recoveryCode).toEqual(code);
			expect(material.pin.toString("latin1")).toBe(pin);
			expect(material.backupFile.toString("utf8")).toBe(file);
			return restored.promise;
		});
		const hub = launch({ restore });
		hub.stdin.push(restoring(undefined, secret));
		await until(() => expect(restore).toHaveBeenCalledTimes(1));
		await new Promise((resolve) => setImmediate(resolve));
		expect(hub.open).not.toHaveBeenCalled();
		restored.resolve();
		await announced(hub);
		const [start] = restore.mock.calls[0] ?? expect.unreachable();
		expect(start.folder).toBe(folder);
		expect(start.nativeBinding).toBe(path.join(entry, "native", BINDING));
		const [options, , bootstrapSecret] = hub.open.mock.calls[0] ?? expect.unreachable();
		expect(options.folder).toBe(folder);
		expect(options.masterKey).toBe(start.masterKey);
		expect(bootstrapSecret).toEqual(secret);
		hub.stdin.push(shutdown());
		await ended(hub, 0);
		expect(restore).toHaveBeenCalledTimes(1);
	});

	it("restores with the tables of the module that the hub then opens with", async () => {
		const { composition, load, arrive } = optionalModule();
		const restore = vi.fn<Restore>(async () => {});
		const hub = launch({ load, restore });
		hub.stdin.push(restoring());
		arrive();
		await announced(hub);
		expect(restore.mock.calls[0]?.[0].compositionEntry).toEqual(composition.entry);
		expect(hub.open.mock.calls[0]?.[0].composition?.entry).toEqual(composition.entry);
		hub.stdin.push(shutdown());
		await ended(hub, 0);
	});

	it("restores nothing for the usual first frame, nor for a later one", async () => {
		const restore = vi.fn<Restore>(async () => {});
		const hub = launch({ restore });
		hub.stdin.push(initial());
		await announced(hub);
		hub.stdin.push(restoring());
		await ended(hub, 1, "SIDECAR_INPUT_ORDER");
		expect(restore).not.toHaveBeenCalled();
	});

	it.each([
		["a refusal", () => new RestoreStartError("RESTORE_BACKUP_REFUSED"), "RESTORE_BACKUP_REFUSED"],
		["an unknown error", () => new Error(CANARY), "START_FAILED"],
	])("names %s by a fixed code, erases the key and opens nothing", async (_, reason, line) => {
		const restore = vi.fn<Restore>(async () => {
			throw reason();
		});
		const hub = launch({ restore });
		hub.stdin.push(restoring());
		await ended(hub, 1, line);
		expect(hub.stdout.text()).toBe("");
		expect(hub.open).not.toHaveBeenCalled();
		expect(() => restore.mock.calls[0]?.[0].masterKey.derive("db")).toThrow("locked");
	});

	it.each(["is done", "gives up"])(
		"opens nothing when the restore %s after a stop",
		async (outcome) => {
			const restored = Promise.withResolvers<void>();
			const restore = vi.fn<Restore>(() => restored.promise);
			const hub = launch({ restore });
			hub.stdin.push(restoring());
			await until(() => expect(restore).toHaveBeenCalledTimes(1));
			const [start] = restore.mock.calls[0] ?? expect.unreachable();
			expect(start.stopping()).toBe(false);
			hub.stdin.push(shutdown());
			await until(() => expect(hub.stdin.destroyed).toBe(true));
			expect(start.stopping()).toBe(true);
			expect(hub.exit).not.toHaveBeenCalled();
			if (outcome === "is done") restored.resolve();
			else restored.reject(new RestoreStartError("RESTORE_FAILED"));
			await ended(hub, 0);
			expect(hub.open).not.toHaveBeenCalled();
			expect(hub.stdout.text()).toBe("");
			expect(() => start.masterKey.derive("db")).toThrow("locked");
		},
	);
});

describe("an open that failed and couldn't close everything", () => {
	it("is closed once more, with its key still in place", async () => {
		const failure = new NativeDeviceContextError("OPEN_INCOMPLETE");
		const open = vi.fn<Open>(async () => {
			throw failure;
		});
		closeFailed.mockImplementation(async () => {
			const [options, , ...sent] = open.mock.calls[0] ?? expect.unreachable();
			expect(options.masterKey.derive("db")).toHaveLength(32);
			expect(sent).toEqual([Buffer.alloc(16), Buffer.alloc(20)]);
		});
		const hub = launch({ open });
		hub.stdin.push(firstStart());
		await ended(hub, 1, "OPEN_INCOMPLETE");
		expect(closeFailed).toHaveBeenCalledExactlyOnceWith(failure);
		await expect(closeFailed.mock.results[0]?.value).resolves.toBeUndefined();
		expect(hub.stdout.text()).toBe("");
	});

	it.each([
		["works", 0],
		["fails too", 1],
	] as const)(
		"decides the exit code after a requested stop: the second close %s",
		async (outcome, code) => {
			const opening = Promise.withResolvers<Devices>();
			const open = vi.fn<Open>(() => opening.promise);
			if (outcome === "fails too") closeFailed.mockRejectedValue(new Error(CANARY));
			const hub = launch({ open });
			hub.stdin.push(initial());
			await until(() => expect(open).toHaveBeenCalledTimes(1));
			hub.stdin.push(shutdown());
			await until(() => expect(hub.stdin.destroyed).toBe(true));
			opening.reject(new NativeDeviceContextError("OPEN_INCOMPLETE"));
			await ended(hub, code);
			expect(closeFailed).toHaveBeenCalledTimes(1);
		},
	);
});
