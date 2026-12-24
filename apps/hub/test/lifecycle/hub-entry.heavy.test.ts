import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { displayHubId } from "@draftyak/protocol/pairing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { FakeDevice, FakeDeviceIdentity } from "../support/fake-device/client.ts";
import type { SessionFixture } from "./session-helpers.ts";

requireLoopbackNetworkGuard();
const [
	{ openFakeDevice },
	{ candidateRequest, exchange, pairingRequest, PIN, request },
	{ configureModule, sessionFixture },
] = await Promise.all([
	import("../support/fake-device/client.ts"),
	import("../api/device/route-helpers.ts"),
	import("./session-helpers.ts"),
]);

const PACKAGE = path.resolve(import.meta.dirname, "../..");
const ENTRY = path.join(PACKAGE, "dist/hub.mjs");
const HELD_CLAIM = path.join(import.meta.dirname, "fixtures/desktop-hub-child.ts");
const CANARY = "DYTEST-PRIVATE-DETAIL";
const WAIT = { timeout: 60_000, interval: 25 };

function frame(value: unknown): Buffer {
	const body = Buffer.from(JSON.stringify(value), "utf8");
	const header = Buffer.alloc(4);
	header.writeUInt32BE(body.length);
	return Buffer.concat([header, body]);
}
const initial = (key: Uint8Array = randomBytes(32), secret: Uint8Array = randomBytes(16)): Buffer =>
	frame({
		masterKey: Buffer.from(key).toString("hex"),
		bootstrapSecret: Buffer.from(secret).toString("hex"),
	});
const shutdown = (): Buffer => frame({ shutdown: true });

interface Ready {
	readonly l2Port: number;
	readonly hubId: string;
	readonly hid: string;
}

interface LaunchOptions {
	readonly folder?: string | undefined;
	readonly entry?: string;
	readonly execArgv?: readonly string[];
	readonly args?: readonly string[];
}

/** Starts the built entry as the app does: over three pipes, with almost no environment. */
function launch(options: LaunchOptions) {
	const { folder, entry = ENTRY, execArgv = ["--disable-sigusr1"], args = [] } = options;
	const env: NodeJS.ProcessEnv = {};
	for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP"])
		if (process.env[name] !== undefined) env[name] = process.env[name];
	if (folder !== undefined) env.DRAFTYAK_DATA_DIR = folder;
	const child = spawn(process.execPath, [...execArgv, entry, ...args], {
		env,
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
	let stdout = Buffer.alloc(0);
	let stderr = "";
	let exit: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | undefined;
	const closed = new Promise<void>((resolve) => {
		child.once("close", (code, signal) => {
			exit = { code, signal };
			resolve();
		});
	});
	child.stdin.on("error", () => {});
	child.stdout.on("data", (chunk: Buffer) => {
		stdout = Buffer.concat([stdout, chunk]);
	});
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8");
	});
	const announced = (): boolean => stdout.length > 4 && stdout.length >= 4 + stdout.readUInt32BE(0);
	const exited = async () => {
		await vi.waitUntil(() => exit !== undefined, WAIT);
		return { ...exit, stdout: stdout.toString("latin1"), stderr };
	};
	return {
		send: (bytes: Buffer): boolean => child.stdin.write(bytes),
		end: () => child.stdin.end(),
		loseStdout: () => child.stdout.destroy(),
		terminate: () => child.kill("SIGTERM"),
		exited,
		says: (text: string) => vi.waitUntil(() => exit !== undefined || stderr.includes(text), WAIT),
		async ready(): Promise<Ready> {
			await vi.waitUntil(() => exit !== undefined || announced(), WAIT);
			expect(announced(), stderr).toBe(true);
			expect(stdout.length).toBe(4 + stdout.readUInt32BE(0));
			const ready = JSON.parse(stdout.toString("utf8", 4)) as Ready;
			expect(ready).toEqual({
				ready: true,
				l2Port: expect.any(Number),
				hubId: displayHubId(ready.hid),
				hid: expect.stringMatching(/^[0-9a-f]{64}$/),
			});
			return ready;
		},
		/** Stdout has to end with what it carried when the stop was asked for. */
		async stopped(code: 0 | 1, stderr = ""): Promise<void> {
			const before = stdout.toString("latin1");
			expect(await exited()).toEqual({ code, signal: null, stdout: before, stderr });
		},
		async refused(code: string): Promise<void> {
			const line = `hub: ${code}\n`;
			expect(await exited()).toEqual({ code: 1, signal: null, stdout: "", stderr: line });
		},
		async cleanup(): Promise<void> {
			if (exit === undefined) child.kill("SIGKILL");
			await closed;
		},
	};
}

const children: ReturnType<typeof launch>[] = [];
const devices: FakeDevice[] = [];
const fixtures: SessionFixture[] = [];
const stages: string[] = [];

function start(options: LaunchOptions): ReturnType<typeof launch> {
	const child = launch(options);
	children.push(child);
	return child;
}
function dataFolder(): SessionFixture {
	const fixture = sessionFixture("draftyak-hub-entry-");
	fixtures.push(fixture);
	return fixture;
}
/** The TLS client pins the hub ID from the ready frame. */
async function connect({ l2Port, hid }: Ready, identity?: FakeDeviceIdentity): Promise<FakeDevice> {
	const device = await openFakeDevice({ port: l2Port, hid }, identity);
	devices.push(device);
	return device;
}

afterEach(async () => {
	for (const device of devices.splice(0)) await device.close();
	for (const child of children.splice(0)) await child.cleanup();
	for (const fixture of fixtures.splice(0)) await fixture.remove();
	for (const stage of stages.splice(0)) rmSync(stage, { recursive: true, force: true });
});

describe("the built hub as the desktop app runs it", () => {
	it("pairs the app by the secret it sent and frees the folder for the next start", async () => {
		const fixture = dataFolder();
		const { folder } = fixture;
		const key = randomBytes(32);
		const secret = randomBytes(16);
		const first = start({ folder });
		first.send(initial(key, secret));
		const announced = await first.ready();
		const port = announced.l2Port;
		const app = await connect(announced);
		const { claim, reveal } = app.pairing(secret);
		const claimed = await exchange(app, candidateRequest(port, "claim", claim), true);
		expect(claimed.status).toBe(200);
		expect((await exchange(app, candidateRequest(port, "reveal", reveal))).status).toBe(204);

		const pin = Buffer.from(JSON.stringify({ pin: PIN }));
		const headers = ["Content-Type: application/json", `Content-Length: ${pin.length}`];
		const confirm = request(port, "POST", "/device/v1/bootstrap", headers, pin);
		expect((await exchange(await connect(announced, app), confirm)).status).toBe(200);
		// The first pairing window loads modules that the build inlines from a lazy import.
		const open = pairingRequest(port, Buffer.from(JSON.stringify({ role: "device", pin: PIN })));
		expect((await exchange(await connect(announced, app), open, true)).status).toBe(200);
		// The scheduled list needs the hub's running mode, which only this entry can tell it.
		const list = request(port, "GET", "/api/v1/scheduling/outbox");
		const { status, body } = await exchange(await connect(announced, app), list);
		expect([status, JSON.parse(body.toString("utf8"))]).toEqual([
			200,
			{
				scheduling: { mode: "sidecar", scheduler: "unavailable", syncPaused: false },
				holdsKnown: false,
				sends: [],
				nextId: null,
			},
		]);
		first.send(shutdown());
		await first.stopped(0);

		const second = start({ folder });
		second.send(initial(key));
		expect((await second.ready()).hid).toBe(announced.hid);
		second.end();
		await second.stopped(0);
		const session = await fixture.open({ masterKey: new MasterKey(key) });
		expect(session.hid).toBe(announced.hid);
	});

	it("refuses a second hub on its folder and keeps running", async () => {
		const { folder } = dataFolder();
		const key = randomBytes(32);
		const first = start({ folder });
		first.send(initial(key));
		const announced = await first.ready();
		const second = start({ folder });
		second.send(initial(key));
		await second.refused("SESSION_ACTIVE");
		await connect(announced);
		first.send(shutdown());
		await first.stopped(0);
	});

	it("keeps what a module prints off stdout", async () => {
		const fixture = dataFolder();
		configureModule(
			fixture,
			"noisy",
			'console.log("DYTEST-CONSOLE"); process.stdout.write("DYTEST-RAW\\n");',
		);
		const hub = start({ folder: fixture.folder });
		hub.send(initial());
		await hub.ready();
		hub.end();
		await hub.stopped(0, "DYTEST-CONSOLE\nDYTEST-RAW\n");
	});

	it("closes a store that was still opening when the stop came and never announces it", async () => {
		const fixture = dataFolder();
		configureModule(
			fixture,
			"slow",
			'console.log("DYTEST-OPENING"); await new Promise((go) => process.stdin.once("close", go));',
		);
		const hub = start({ folder: fixture.folder });
		hub.send(initial());
		await hub.says("DYTEST-OPENING\n");
		hub.send(shutdown());
		await hub.stopped(0, "DYTEST-OPENING\n");
	});

	it.each([
		["a thrown error", `process.nextTick(() => { throw new Error("${CANARY}"); });`],
		["a rejected promise", `void Promise.reject(new Error("${CANARY}"));`],
	])("stops on %s that nothing handles, without showing it", async (_, code) => {
		const fixture = dataFolder();
		configureModule(fixture, "faulty", code);
		const hub = start({ folder: fixture.folder });
		hub.send(initial());
		// Whether the hub was ready by then depends on when Node reports the error.
		const { stdout, ...end } = await hub.exited();
		expect(end).toEqual({ code: 1, signal: null, stderr: "hub: UNEXPECTED_ERROR\n" });
		expect(stdout).not.toContain(CANARY);
	});

	it("stops by itself when the app stops reading its stdout", async () => {
		const { folder } = dataFolder();
		const hub = start({ folder });
		hub.loseStdout();
		hub.send(initial());
		await hub.refused("SIDECAR_OUTPUT_LOST");
	});

	it("closes its services on SIGTERM and exits with 1", { tags: ["requires:posix"] }, async () => {
		const { folder } = dataFolder();
		const hub = start({ folder });
		hub.send(initial());
		await hub.ready();
		hub.terminate();
		await hub.stopped(1);
	});

	it("gives up on a claim that never finishes after about ten seconds", async () => {
		const { folder } = dataFolder();
		const hub = start({ folder, entry: HELD_CLAIM });
		hub.send(initial());
		await hub.ready();
		const asked = performance.now();
		hub.send(shutdown());
		await hub.stopped(1);
		const waited = performance.now() - asked;
		expect(waited).toBeGreaterThanOrEqual(9_500);
		expect(waited).toBeLessThan(20_000);
	});
});

const oversized = (): Buffer => {
	const header = Buffer.alloc(4);
	header.writeUInt32BE(1_048_577);
	return header;
};

/** A copy of the entry in a folder that has no native binding beside it. */
function unboundEntry(): string {
	const modules = realpathSync.native(path.join(PACKAGE, "node_modules"));
	const stage = mkdtempSync(path.join(modules, ".hub-entry-"));
	stages.push(stage);
	copyFileSync(ENTRY, path.join(stage, "hub.mjs"));
	return path.join(stage, "hub.mjs");
}

describe("a refused start", () => {
	it.each<[string, string, (fixture: SessionFixture) => LaunchOptions]>([
		["a missing Node flag", "LAUNCH_FLAGS", () => ({ execArgv: [] })],
		["an argument", "LAUNCH_ARGUMENTS", () => ({ args: [CANARY] })],
		["no data folder", "DATA_DIR_INVALID", () => ({ folder: undefined })],
		["a relative data folder", "DATA_DIR_INVALID", () => ({ folder: "." })],
		[
			"a data folder that doesn't exist",
			"DATA_DIR_INVALID",
			({ folder }) => ({ folder: path.join(folder, CANARY) }),
		],
		[
			"a data folder that another app syncs",
			"STORE_UNAVAILABLE",
			(fixture) => {
				const folder = path.join(fixture.scratch(), "Dropbox", CANARY);
				mkdirSync(folder, { recursive: true });
				return { folder };
			},
		],
		["no native binding", "NATIVE_BINDING_MISSING", () => ({ entry: unboundEntry() })],
	])("names %s by one code", async (_, code, options) => {
		const fixture = dataFolder();
		const hub = start({ folder: fixture.folder, ...options(fixture) });
		hub.send(initial());
		await hub.refused(code);
	});

	it("names a wrong key by one code", async () => {
		const fixture = dataFolder();
		await (await fixture.open()).close();
		const hub = start({ folder: fixture.folder });
		hub.send(initial());
		await hub.refused("UNLOCK_REFUSED");
	});

	it.each<[string, string, () => Buffer]>([
		["a malformed frame", "SIDECAR_INPUT_FORMAT", () => frame({ masterKey: CANARY })],
		["an oversized frame", "SIDECAR_INPUT_BOUNDS", oversized],
		["a control frame first", "SIDECAR_INPUT_ORDER", shutdown],
		["a repeated first frame", "SIDECAR_INPUT_ORDER", () => Buffer.concat([initial(), initial()])],
	])("names %s by one code", async (_, code, input) => {
		const hub = start(dataFolder());
		hub.send(input());
		await hub.refused(code);
	});

	it.each([0, 40])("names a stdin that closes after %i bytes by one code", async (length) => {
		const hub = start(dataFolder());
		if (length > 0) hub.send(initial().subarray(0, length));
		hub.end();
		await hub.refused("SIDECAR_INPUT_TRUNCATED");
	});
});
