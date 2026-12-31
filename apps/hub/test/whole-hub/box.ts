import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Readable } from "node:stream";
import type {
	Challenge,
	ChallengeRequest,
	DeviceStatus,
	OperationReview,
	SendReview,
	SignedEnvelope,
} from "@draftyak/protocol/device-api";
import { canonicalize } from "@draftyak/protocol/jcs";
import type { GmailFlowStatus } from "../../src/channels/gmail/connection/flow-values.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { FakeDevice, FakeDeviceIdentity } from "../support/fake-device/client.ts";
import type { Google, GoogleOptions } from "./google.ts";
import type { Stage } from "./stage.ts";

requireLoopbackNetworkGuard();
const [
	{ openFakeDevice },
	{ candidateRequest, exchange, PIN },
	{ sessionFixture },
	{ http, reply },
	{ CLIENT, openGoogle, REDIRECT },
] = await Promise.all([
	import("../support/fake-device/client.ts"),
	import("../api/device/route-helpers.ts"),
	import("../lifecycle/session-helpers.ts"),
	import("../m4-device-routes/standings.ts"),
	import("./google.ts"),
]);

/** Far longer than any part needs. On a busy computer the hub takes minutes to prepare its plugins. */
const STEP_MS = 480_000;
const FLOW = "/api/v1/accounts/gmail/flow";
const STEP = "/device/v1/accounts/gmail/flow";

/** What the start file needs to know. */
export interface StartInput {
	readonly ports: Readonly<Record<string, number>>;
	readonly ca: string;
	/** The version of the Gmail plugin that the owner is to approve. */
	readonly offer?: string;
}
interface Ready {
	readonly l2Port: number;
	readonly hid: string;
}
interface Answer {
	readonly status: string;
	readonly value: unknown;
}
/** How a hub ended, what it left on stderr, and its frames to the app after the first one. */
export interface Stopped {
	readonly how: string;
	readonly errors: string;
	readonly output: readonly unknown[];
}

function frame(value: unknown): Buffer {
	const body = Buffer.from(JSON.stringify(value));
	const header = Buffer.alloc(4);
	header.writeUInt32BE(body.length);
	return Buffer.concat([header, body]);
}

/** One run of the hub, started over its pipes as the desktop app does it. */
function runHub({ executable, entry }: Stage, folder: string, input: StartInput) {
	const env: NodeJS.ProcessEnv = {
		DRAFTYAK_DATA_DIR: folder,
		DRAFTYAK_WHOLE_HUB: JSON.stringify(input),
	};
	for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP"])
		if (process.env[name] !== undefined) env[name] = process.env[name];
	const child = spawn(executable, ["--disable-sigusr1", entry], {
		env,
		stdio: ["pipe", "pipe", "pipe", "pipe"],
		windowsHide: true,
	});
	let stdout = Buffer.alloc(0);
	let stderr = "";
	let told = "";
	const changed = new Set<() => void>();
	const change = (): void => {
		for (const look of changed) look();
	};
	const exited = new Promise<string>((resolve) => {
		child.once("close", (code, signal) => resolve(signal ?? `exit ${code}`));
	});
	let ended: string | undefined;
	void exited.then((how) => {
		ended = how;
		change();
	});
	child.once("error", change);
	child.stdin.on("error", () => {});
	child.stdout.on("data", (chunk: Buffer) => {
		stdout = Buffer.concat([stdout, chunk]);
		change();
	});
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk;
	});
	(child.stdio[3] as Readable).on("data", (chunk: Buffer) => {
		told += chunk;
		change();
	});
	/** The frames on stdout so far, and the bytes that are no whole frame. */
	function output(): { readonly frames: readonly unknown[]; readonly rest: string } {
		const frames: unknown[] = [];
		let at = 0;
		while (stdout.length >= at + 4) {
			const end = at + 4 + stdout.readUInt32BE(at);
			if (stdout.length < end) break;
			frames.push(JSON.parse(stdout.toString("utf8", at + 4, end)));
			at = end;
		}
		return { frames, rest: stdout.toString("latin1", at) };
	}
	/** Settles with the first value that isn't undefined, and rejects once the hub has ended. */
	function wait<T>(look: () => T | undefined): Promise<T> {
		return new Promise((resolve, reject) => {
			const again = (): void => {
				const found = look();
				if (found === undefined && ended === undefined) return;
				changed.delete(again);
				if (found === undefined) reject(new Error(`the hub ended with ${ended}`));
				else resolve(found);
			};
			changed.add(again);
			again();
		});
	}
	return {
		exited,
		errors: () => stderr,
		send: (value: unknown) => child.stdin.write(frame(value)),
		kill: () => child.kill("SIGKILL"),
		ready: () => wait(() => output().frames[0] as Ready | undefined),
		/** The ids under which the owner approves the plugin that was to be offered. */
		offered: () =>
			wait(() => (told.endsWith("\n") ? (JSON.parse(told) as readonly string[]) : undefined)),
		/** Everything that it wrote to stdout after its ready frame. */
		more(): readonly unknown[] {
			const { frames, rest } = output();
			return [...frames.slice(1), ...(rest === "" ? [] : [rest])];
		},
	};
}

/** A hub that knows of no other world than the fakes, and the owner's app in front of it. */
export interface Box {
	readonly google: Google;
	readonly folder: string;
	/** Runs one part of the story. It fails with the part's name, also when that part takes too long. */
	step<T>(name: string, work: () => Promise<T>): Promise<T>;
	start(offer?: string): Promise<void>;
	/** Asks the hub to stop as the desktop app does, and returns what it said since it was ready. */
	stop(): Promise<Stopped>;
	/** Ends the hub as a crash does. */
	kill(): Promise<void>;
	/** The first start: the app proves the secret it gave the hub, and the owner chooses a PIN. */
	pair(): Promise<DeviceStatus>;
	/** The ids of the plugin that waits for the owner's approval. */
	offered(): Promise<readonly string[]>;
	call(method: string, target: string, body?: unknown): Promise<Answer>;
	/** The same, for what has to work. */
	ok<T>(method: string, target: string, body?: unknown): Promise<T>;
	/** Signs a challenge as the app does after it has compared it with what it shows. */
	sign(request: ChallengeRequest, review: SendReview | OperationReview): Promise<SignedEnvelope>;
	/** What the owner is shown for an operation, once the PIN has approved it. */
	approve(kind: string, ids: readonly string[]): Promise<OperationReview>;
	/** Signs the mailbox in at Google and returns the flow as soon as Google has answered. */
	signIn(): Promise<GmailFlowStatus>;
	flow(): Promise<GmailFlowStatus>;
	close(): Promise<void>;
}

export async function openBox(stage: Stage, options?: GoogleOptions): Promise<Box> {
	const files = sessionFixture("draftyak-whole-hub-");
	const google = await openGoogle(options);
	const masterKey = randomBytes(32).toString("hex");
	const secret = randomBytes(16);
	let hub: ReturnType<typeof runHub> | undefined;
	let ready: Ready | undefined;
	let identity: FakeDeviceIdentity | undefined;
	let device: string | undefined;
	/** What the app asked the hub for, each with its answer once there is one. */
	const asked: string[] = [];

	const running = (): ReturnType<typeof runHub> => {
		if (!hub) throw new Error("no hub is running");
		return hub;
	};
	/** The app on a connection of its own. */
	async function connected<T>(work: (app: FakeDevice, port: number) => T | Promise<T>): Promise<T> {
		if (!ready) throw new Error("no hub is ready");
		const app = await openFakeDevice({ port: ready.l2Port, hid: ready.hid }, identity);
		try {
			return await work(app, ready.l2Port);
		} finally {
			await app.close();
		}
	}
	const box: Box = {
		google,
		folder: files.folder,
		async step(name, work) {
			const late = Promise.withResolvers<never>();
			const timer = setTimeout(
				() => late.reject(new Error(`took longer than ${STEP_MS / 1000} s`)),
				STEP_MS,
			);
			try {
				return await Promise.race([work(), late.promise]);
			} catch (error) {
				const { message } = error as Error;
				const story = [
					`${name}: ${message}`,
					`The hub said: ${hub?.errors() ?? ""}`,
					"The app asked:",
					...asked.slice(-5),
					"Google was asked:",
					...google.requests.slice(-10),
				];
				throw new Error(story.join("\n"), { cause: error });
			} finally {
				clearTimeout(timer);
			}
		},
		async start(offer) {
			const { ports, ca } = google.routes;
			hub = runHub(stage, files.folder, { ports, ca, ...(offer !== undefined && { offer }) });
			hub.send({ masterKey, bootstrapSecret: secret.toString("hex") });
			ready = await hub.ready();
		},
		async stop() {
			const stopping = running();
			stopping.send({ shutdown: true });
			const how = await stopping.exited;
			hub = undefined;
			ready = undefined;
			return { how, errors: stopping.errors(), output: stopping.more() };
		},
		async kill() {
			const killed = running();
			killed.kill();
			await killed.exited;
			hub = undefined;
			ready = undefined;
		},
		async pair() {
			await connected(async (app, port) => {
				const { transportKey, certificate, privateKey } = app;
				identity = { transportKey, certificate, privateKey };
				const { claim, reveal } = app.pairing(secret);
				const claimed = await exchange(app, candidateRequest(port, "claim", claim), true);
				const revealed = await exchange(app, candidateRequest(port, "reveal", reveal));
				if (claimed.status !== 200 || revealed.status !== 204)
					throw new Error(`the pairing answered ${claimed.status} and ${revealed.status}`);
			});
			const status = await box.ok<DeviceStatus>("POST", "/device/v1/bootstrap", { pin: PIN });
			device = status.deviceId;
			return status;
		},
		offered: () => running().offered(),
		async call(method, target, body) {
			if (!ready || !identity) throw new Error("no app is paired with a running hub");
			const { l2Port } = ready;
			const text = body === undefined ? "" : canonicalize(body);
			const place = asked.push(`${method} ${target}`) - 1;
			const answer = await reply(l2Port, identity, http(l2Port, method, target, [], text));
			asked[place] += ` ${answer.status}`;
			const json = Buffer.from(answer.body, "latin1").toString("utf8");
			return { status: answer.status, value: json === "" ? undefined : JSON.parse(json) };
		},
		async ok<T>(method: string, target: string, body?: unknown) {
			const { status, value } = await box.call(method, target, body);
			if (!/^20\d$/.test(status))
				throw new Error(`${method} ${target} answered ${status} ${JSON.stringify(value)}`);
			return value as T;
		},
		async sign(request, review) {
			const challenge = await box.ok<Challenge>("POST", "/device/v1/challenges", request);
			return connected((app) =>
				app.envelope({ challenge, request, review, device: device ?? "", pin: PIN }),
			);
		},
		async approve(kind, ids) {
			// On a busy computer checking a plugin takes longer than one request may, so ask again then.
			const propose = async (): Promise<{ id: string }> => {
				const { status, value } = await box.call("POST", "/device/v1/operations", { kind, ids });
				if (status === "503") return propose();
				if (!/^20\d$/.test(status))
					throw new Error(`${kind} answered ${status} ${JSON.stringify(value)}`);
				return value as { id: string };
			};
			const { id } = await propose();
			const review = await box.ok<OperationReview>("GET", `/device/v1/operations/${id}`);
			await box.ok("POST", "/device/v1/admin", await box.sign({ kind: "admin.v1", id }, review));
			return review;
		},
		flow: () => box.ok("GET", `${FLOW}/current`),
		async signIn() {
			const { id: flowId } = await box.ok<GmailFlowStatus>("POST", `${FLOW}/start`, {
				mode: "full",
				disclosureVersion: 2,
				historyLimitDays: 90,
			});
			const client = { flowId, client: CLIENT, redirectUri: REDIRECT };
			await box.ok("POST", `${STEP}/client`, client);
			const { authorizationUrl } = await box.ok<{ authorizationUrl: string }>(
				"POST",
				`${STEP}/authorize`,
				{ flowId },
			);
			const answer = await google.consent(authorizationUrl);
			await box.ok("POST", `${STEP}/relay`, { flowId, ...answer, redirectUri: REDIRECT });
			for (;;) {
				const flow = await box.flow();
				if (flow.phase !== "exchanging") return flow;
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
		},
		async close() {
			if (hub) await box.kill();
			await google.close();
			// A killed hub's plugins end by themselves a moment later, and hold their folder until then.
			for (let tries = 30; ; tries--)
				try {
					return await files.remove();
				} catch (error) {
					if (tries === 0) throw error;
					await new Promise((resolve) => setTimeout(resolve, 200));
				}
		},
	};
	return box;
}
