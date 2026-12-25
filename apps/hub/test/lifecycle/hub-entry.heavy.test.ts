import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import {
	BACKUP_PART_BYTES,
	type BackupFile,
	type BackupPart,
	type Challenge,
	DEVICE_API_ROUTES,
} from "@draftyak/protocol/device-api";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MasterKey } from "../../src/kernel/master-key.ts";
import {
	BACKUP_ARTIFACT_HEADER_SIZE,
	decodeBackupArtifactHeader,
} from "../../src/recovery/backup-artifact.ts";
import { openRecoveryBytes, openRecoveryFile } from "../../src/recovery/recovery-code.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { FakeDevice, FakeDeviceIdentity } from "../support/fake-device/client.ts";
import {
	ENTRY,
	frame,
	type HubProcess,
	initial,
	type LaunchOptions,
	launch,
	PACKAGE,
	type Ready,
	shutdown,
	WAIT,
} from "./hub-process.ts";
import type { SessionFixture } from "./session-helpers.ts";

requireLoopbackNetworkGuard();
const [
	{ draftyak },
	{ openFakeDevice },
	{ candidateRequest, exchange, pairingRequest, PIN, request },
	{ configureModule, sessionFixture },
	{ envelope },
] = await Promise.all([
	import("../support/draftyak.ts"),
	import("../support/fake-device/client.ts"),
	import("../api/device/route-helpers.ts"),
	import("./session-helpers.ts"),
	import("../m4-pending-admin/fixture.ts"),
]);

const { version: VERSION } = JSON.parse(
	readFileSync(path.join(PACKAGE, "package.json"), "utf8"),
) as { version: string };
const RUNNING = `The hub is running.\nVersion ${VERSION}\nNo recovery is under way.\n`;
const HELD_CLAIM = path.join(import.meta.dirname, "fixtures/desktop-hub-child.ts");
const CANARY = "DYTEST-PRIVATE-DETAIL";
const scratch = (): string =>
	mkdtempSync(path.join(realpathSync.native(tmpdir()), "dy-hub-entry-"));

/** The build as the app installs it: a copy with no workspace and no `node_modules` above it. */
let installed = "";
beforeAll(() => {
	installed = scratch();
	cpSync(path.dirname(ENTRY), installed, { recursive: true });
});
afterAll(() => rmSync(installed, { recursive: true, force: true }));

const children: HubProcess[] = [];
const devices: FakeDevice[] = [];
const fixtures: SessionFixture[] = [];
const stages: string[] = [];

function start(options: LaunchOptions): HubProcess {
	const child = launch({ entry: path.join(installed, "hub.mjs"), ...options });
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
/** The app's first setup: it pairs by the secret that it sent and sets the owner's PIN. */
async function setUp(hub: Ready, secret: Uint8Array): Promise<FakeDevice> {
	const port = hub.l2Port;
	const app = await connect(hub);
	const { claim, reveal } = app.pairing(secret);
	const claimed = await exchange(app, candidateRequest(port, "claim", claim), true);
	expect(claimed.status).toBe(200);
	expect((await exchange(app, candidateRequest(port, "reveal", reveal))).status).toBe(204);

	const pin = Buffer.from(JSON.stringify({ pin: PIN }));
	const headers = ["Content-Type: application/json", `Content-Length: ${pin.length}`];
	const confirm = request(port, "POST", "/device/v1/bootstrap", headers, pin);
	expect((await exchange(await connect(hub, app), confirm)).status).toBe(200);
	return app;
}
/** One request of the app on a connection of its own. */
async function ask<T>(hub: Ready, app: FakeDevice, route: string, body?: unknown, id = "") {
	const row = DEVICE_API_ROUTES.find((known) => known.id === route) ?? expect.unreachable();
	const bytes = Buffer.from(body === undefined ? "" : canonicalize(body));
	const headers = ["Content-Type: application/json", `Content-Length: ${bytes.length}`];
	const { socket } = await connect(hub, app);
	const chunks: Buffer[] = [];
	socket.on("data", (chunk: Buffer) => chunks.push(chunk));
	const closed = once(socket, "close");
	const target = row.path.replace("<id>", id);
	socket.write(request(hub.l2Port, row.method, target, body === undefined ? [] : headers, bytes));
	await closed;
	const reply = Buffer.concat(chunks).toString("utf8");
	return {
		status: Number(reply.slice("HTTP/1.1 ".length, "HTTP/1.1 200".length)),
		body: JSON.parse(reply.slice(reply.indexOf("\r\n\r\n"))) as T,
	};
}
const BACKUP = { kind: "data.backup", ids: [] };
/** "Back up now" as the app does it: approved with the PIN, then fetched in parts. */
async function backUp(hub: Ready, app: FakeDevice): Promise<Buffer> {
	const { id } = (await ask<{ id: string }>(hub, app, "new-operation", BACKUP)).body;
	const wanted = { kind: "admin.v1", id };
	const challenge = (await ask<Challenge>(hub, app, "challenge", wanted)).body;
	const approved = await ask(hub, app, "admin", envelope(challenge, app));
	expect(approved).toEqual({ status: 200, body: wanted });
	const state = async () => (await ask<BackupFile>(hub, app, "backup-file", undefined, id)).body;
	await vi.waitUntil(async () => (await state()).state === "ready", WAIT);
	const file = (await state()) as Extract<BackupFile, { state: "ready" }>;
	const parts: Buffer[] = [];
	for (let offset = 0; offset < file.byteLength; offset += BACKUP_PART_BYTES) {
		const { body } = await ask<BackupPart>(hub, app, "backup-part", { id, offset });
		parts.push(Buffer.from(body.data, "base64url"));
	}
	const bytes = Buffer.concat(parts);
	expect(createHash("sha256").update(bytes).digest("hex")).toBe(file.sha256);
	return bytes;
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
		const app = await setUp(announced, secret);
		// The first pairing window loads modules that the build inlines from a lazy import.
		const device = Buffer.from(JSON.stringify({ role: "device", pin: PIN }));
		const open = pairingRequest(announced.l2Port, device);
		expect((await exchange(await connect(announced, app), open, true)).status).toBe(200);
		// The scheduled list needs the hub's running mode, which only this entry can tell it.
		const list = request(announced.l2Port, "GET", "/api/v1/scheduling/outbox");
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
		// Nothing is due, so the scheduler that this wakes has nothing to say.
		second.send(frame({ power: "resumed" }));
		second.end();
		await second.stopped(0);
		const session = await fixture.open({ masterKey: new MasterKey(key) });
		expect(session.hid).toBe(announced.hid);
	});

	it("backs up with the recovery code of the first start, which no later start changes", async () => {
		const { folder } = dataFolder();
		const [key, secret, code] = [randomBytes(32), randomBytes(16), randomBytes(20)];
		const first = start({ folder });
		first.send(initial(key, secret, code));
		const announced = await first.ready();
		const file = await backUp(announced, await setUp(announced, secret));
		first.send(shutdown());
		await first.stopped(0);
		const expectKey = (recovered: MasterKey): void =>
			expect(recovered.derive("db").equals(new MasterKey(key).derive("db"))).toBe(true);
		const header = decodeBackupArtifactHeader(file.subarray(0, BACKUP_ARTIFACT_HEADER_SIZE));
		expectKey(openRecoveryBytes(header.capsule, Buffer.from(code)));

		for (const [sent, line] of [
			[code, ""],
			[randomBytes(20), "hub: RECOVERY_CODE_IGNORED\n"],
			[code, ""],
		] as const) {
			const next = start({ folder });
			next.send(initial(key, undefined, sent));
			expect((await next.ready()).hid).toBe(announced.hid);
			next.send(shutdown());
			await next.stopped(0, line);
			expectKey(openRecoveryFile(folder, code));
		}
	});

	it("refuses another recovery code by a code of its own while it has no owner", async () => {
		const { folder } = dataFolder();
		const [key, code] = [randomBytes(32), randomBytes(20)];
		for (const [sent, refused] of [
			[code, false],
			[randomBytes(20), true],
			[code, false],
		] as const) {
			const hub = start({ folder });
			hub.send(initial(key, undefined, sent));
			if (refused) await hub.refusedOpening("RECOVERY_CODE_REFUSED");
			else {
				await hub.ready();
				hub.end();
				await hub.stopped(0);
			}
		}
	});

	it("starts without a recovery code, but makes no backup then", async () => {
		const { folder } = dataFolder();
		const secret = randomBytes(16);
		const hub = start({ folder });
		hub.send(initial(undefined, secret));
		const announced = await hub.ready();
		const app = await setUp(announced, secret);
		const refusal = { status: 503, body: { code: "UNAVAILABLE" } };
		expect(await ask(announced, app, "new-operation", BACKUP)).toEqual(refusal);
		hub.end();
		await hub.stopped(0);
	});

	it("refuses a second hub on its folder and keeps running", async () => {
		const { folder } = dataFolder();
		const key = randomBytes(32);
		const first = start({ folder });
		first.send(initial(key));
		const announced = await first.ready();
		const second = start({ folder });
		second.send(initial(key));
		await second.refusedOpening("SESSION_ACTIVE");
		await connect(announced);
		expect(await draftyak(folder, ["status"])).toEqual({ exit: 0, text: RUNNING });
		first.send(shutdown());
		await first.stopped(0);
	});

	it("answers the command line from its start to its stop", async () => {
		const { folder } = dataFolder();
		const key = randomBytes(32);
		const hub = start({ folder });
		hub.send(initial(key));
		await hub.ready();
		expect(await draftyak(folder, ["status"])).toEqual({ exit: 0, text: RUNNING });
		hub.send(shutdown());
		await hub.stopped(0);
		expect(existsSync(path.join(folder, "run", "control.key"))).toBe(false);
		expect(await draftyak(folder, ["status"])).toMatchObject({ exit: 1 });

		// Something else where its key belongs: the app gets its hub all the same.
		mkdirSync(path.join(folder, "run", "control.key"));
		const without = start({ folder });
		without.send(initial(key));
		await connect(await without.ready());
		without.end();
		await without.stopped(0, "hub: CONTROL_PLACE_TAKEN\n");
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

	it("cleans mail in the worker beside it", async () => {
		const worker = new Worker(pathToFileURL(path.join(installed, "worker-entry.mjs")), {
			execArgv: [],
			env: {},
		});
		const messages: unknown[] = [];
		const ended = new Promise((resolve, reject) => {
			worker.on("message", (message) => messages.push(message));
			worker.once("error", reject);
			worker.once("exit", resolve);
		});
		const source = "<style>.x{display:none}</style><p class=x>DYTEST-HIDDEN</p><p>Shown</p>";
		worker.postMessage({ kind: "html", source });
		expect(await ended).toBe(0);
		expect(messages).toEqual([
			{ ready: true },
			{ ok: true, value: expect.objectContaining({ text: "Shown" }) },
		]);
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
	const stage = scratch();
	stages.push(stage);
	copyFileSync(path.join(installed, "hub.mjs"), path.join(stage, "hub.mjs"));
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
		await hub.refusedOpening("UNLOCK_REFUSED");
	});

	it("names a data folder that another app syncs by one code", async () => {
		const folder = path.join(dataFolder().scratch(), "Dropbox", CANARY);
		mkdirSync(folder, { recursive: true });
		const hub = start({ folder });
		hub.send(initial());
		await hub.refusedOpening("STORE_UNAVAILABLE");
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
