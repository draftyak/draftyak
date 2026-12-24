import { createHash, randomBytes } from "node:crypto";
import {
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	closeNativeBackupPreparation,
	installNativeBackup,
	prepareNativeBackup,
	resetNativeBackupAuthority,
} from "../../src/index.ts";
import {
	BACKUP_ARTIFACT_HEADER_SIZE,
	decodeBackupArtifactHeader,
	encodeBackupArtifactHeader,
} from "../../src/recovery/backup-artifact.ts";
import { generateRecoveryCode, RECOVERY_FILE } from "../../src/recovery/recovery-code.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import {
	APPROVED_PROPOSAL,
	AuthorityResetFixture,
	FRESH_PENDING_PROPOSAL,
	NEW_PIN,
	requiredAuthorityResetBinding,
	SCHEDULED_PROPOSAL,
} from "../recovery/authority-reset-fixture.ts";
import {
	type RestoreArtifactFacts,
	selectedRestoreArtifact,
} from "../recovery/restore-artifact-fixture.ts";
import {
	backupKey,
	EARLIER,
	flipped,
	LOST_NAMESPACE,
	laterBackup,
	rehashed,
	rewrittenBackup,
} from "../recovery/restore-files.ts";
import type { FakeDevice, FakeDeviceIdentity } from "../support/fake-device/client.ts";
import {
	frame,
	type HubProcess,
	initial,
	type LaunchOptions,
	launch,
	OPENING,
	type Ready,
	shutdown,
} from "./hub-process.ts";

requireLoopbackNetworkGuard();
const [{ openFakeDevice }, { candidateRequest, exchange, request }] = await Promise.all([
	import("../support/fake-device/client.ts"),
	import("../api/device/route-helpers.ts"),
]);

const CHILD = path.join(import.meta.dirname, "fixtures/restore-start-child.ts");
const OUTBOX = "/device/v1/scheduling/outbox";
const nativeBinding = requiredAuthorityResetBinding();

interface Backup {
	readonly file: string;
	readonly code: Buffer;
	/** What the app gets by opening the file's capsule with the code. */
	readonly key: Buffer;
}
const fixtures: AuthorityResetFixture[] = [];
const children: HubProcess[] = [];
const devices: FakeDevice[] = [];
let root = "";
let names = 0;
let source: ReturnType<typeof selectedRestoreArtifact>;
/** Backed up by a real hub over its own approval, with the device that approved it. */
let real: Backup;
let facts: RestoreArtifactFacts;
/** Holds messages that wait for an approval, have one and are scheduled. */
let marked: Backup;
/** The same without a sent message, whose receipt no earlier version could have stored. */
let unsent: Backup;

beforeAll(async () => {
	root = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), "draftyak-restore-start-"));
	const file = path.join(root, "DYTEST-Sicherung ä.dyk");
	const code = generateRecoveryCode();
	source = selectedRestoreArtifact(file, code);
	facts = await source.ready;
	real = { file, code, key: backupKey(file, code) };
	marked = await archived(true);
	unsent = await archived(false);
});
afterEach(async () => {
	for (const device of devices.splice(0)) await device.close();
	for (const child of children.splice(0)) await child.cleanup();
});
afterAll(async () => {
	await source.close();
	for (const fixture of fixtures) await fixture.close();
	if (root) rmSync(root, { recursive: true, force: true });
});

const free = (name: string): string => path.join(root, `${++names}-${name}`);
const tree = (folder: string): string[] =>
	readdirSync(folder, { recursive: true, encoding: "utf8" }).toSorted();
function emptyFolder(): string {
	const folder = free("data");
	mkdirSync(folder, { mode: 0o700 });
	return folder;
}
async function archived(withTickets: boolean): Promise<Backup> {
	const { artifactFile, recoveryCode } = await AuthorityResetFixture.create(
		nativeBinding,
		fixtures,
		true,
		true,
		withTickets,
	);
	return { file: artifactFile, code: recoveryCode, key: backupKey(artifactFile, recoveryCode) };
}
function start(options: LaunchOptions): HubProcess {
	const child = launch(options);
	children.push(child);
	return child;
}
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const restoring = (backup: Backup, secret: Uint8Array = randomBytes(16)): Buffer =>
	frame({
		masterKey: hex(backup.key),
		bootstrapSecret: hex(secret),
		recoveryCode: hex(backup.code),
		pin: NEW_PIN,
		backupFile: hex(Buffer.from(backup.file)),
	});
/** A copy of the marked backup with one byte changed. */
function changed(at: number, change: (byte: number) => number): Backup {
	const bytes = readFileSync(marked.file);
	bytes[at] = change(bytes[at] ?? 0);
	return written(bytes);
}
function written(bytes: Buffer): Backup {
	const file = free("changed.dyk");
	writeFileSync(file, bytes, { mode: 0o600 });
	return { ...marked, file };
}
/** A copy with this SQL run in its database, whole in every other way. */
function rewritten(backup: Backup, change: string): Backup {
	const file = free("rewritten.dyk");
	rewrittenBackup(backup.file, backup.code, nativeBinding, file, change);
	return { ...backup, file };
}
/** A copy with one byte of its database changed and the digest computed again. */
const damaged = (at: number): Backup => written(rehashed(flipped(readFileSync(marked.file), at)));
/** Right in its header, with a body of zeros that takes seconds to copy. */
function large(): Backup {
	const zeros = Buffer.alloc(2 ** 20);
	const hash = createHash("sha256");
	for (let count = 0; count < 64; count++) hash.update(zeros);
	const size = 64 * zeros.length;
	const { capsule, binding } = decodeBackupArtifactHeader(
		readFileSync(marked.file).subarray(0, BACKUP_ARTIFACT_HEADER_SIZE),
	);
	const backup = written(encodeBackupArtifactHeader(capsule, binding, size, hash.digest("hex")));
	truncateSync(backup.file, BACKUP_ARTIFACT_HEADER_SIZE + size);
	return backup;
}

async function ask(
	{ l2Port, hid }: Ready,
	identity: FakeDeviceIdentity | undefined,
	make: (device: FakeDevice, port: number) => Buffer,
	persistent = false,
) {
	const device = await openFakeDevice({ port: l2Port, hid }, identity);
	devices.push(device);
	const { status, body } = await exchange(device, make(device, l2Port), persistent);
	return { status, text: body.toString("utf8"), device };
}
const get = (ready: Ready, identity: FakeDeviceIdentity, target: string) =>
	ask(ready, identity, (_, port) => request(port, "GET", target));
/** Pairs as the app that started the hub does, and only the new PIN completes it. */
async function pair(ready: Ready, secret: Uint8Array, oldPin?: string): Promise<FakeDevice> {
	const device = await openFakeDevice({ port: ready.l2Port, hid: ready.hid });
	devices.push(device);
	const { claim, reveal } = device.pairing(secret);
	const send = (route: "claim" | "reveal", body: Uint8Array) =>
		exchange(device, candidateRequest(ready.l2Port, route, body), route === "claim");
	expect((await send("claim", claim)).status).toBe(200);
	expect((await send("reveal", reveal)).status).toBe(204);
	const confirm = async (pin: string): Promise<number> => {
		const body = Buffer.from(JSON.stringify({ pin }));
		const headers = ["Content-Type: application/json", `Content-Length: ${body.length}`];
		const { status } = await ask(ready, device, (_, port) =>
			request(port, "POST", "/device/v1/bootstrap", headers, body),
		);
		return status;
	};
	if (oldPin !== undefined) expect(await confirm(oldPin)).toBeGreaterThanOrEqual(400);
	expect(await confirm(NEW_PIN)).toBe(200);
	return device;
}

describe("the built hub started from a backup file", () => {
	it("is the backed-up hub, which only its new app can use", async () => {
		const backup = readFileSync(real.file);
		const folder = emptyFolder();
		const secret = randomBytes(16);
		const first = start({ folder });
		first.send(restoring(real, secret));
		const ready = await first.ready();
		expect(ready.hid).toBe(facts.sourceIdentity.hid);
		// The old app still knows the hub, but no right of its is left.
		expect((await get(ready, facts.sourceDevice, OUTBOX)).status).toBe(403);
		const app = await pair(ready, secret, facts.sourceIdentity.pin);
		expect((await get(ready, app, OUTBOX)).status).toBe(200);
		expect((await get(ready, facts.sourceDevice, OUTBOX)).status).toBe(403);
		first.send(shutdown());
		await first.stopped(0);
		expect(readFileSync(real.file).equals(backup)).toBe(true);

		const second = start({ folder });
		second.send(initial(real.key));
		const again = await second.ready();
		expect(again.hid).toBe(ready.hid);
		expect((await get(again, app, OUTBOX)).status).toBe(200);
		expect((await get(again, facts.sourceDevice, OUTBOX)).status).toBe(403);
		second.end();
		await second.stopped(0);
	});

	it.each<[string, () => Backup]>([
		["this version", () => marked],
		...EARLIER.map(([lacks, change]): [string, () => Backup] => [
			`before ${lacks}`,
			() => rewritten(unsent, change),
		]),
	])("shows a backup's messages from %s, none of which can still go out", async (_, backup) => {
		const folder = emptyFolder();
		const secret = randomBytes(16);
		const hub = start({ folder });
		hub.send(restoring(backup(), secret));
		const ready = await hub.ready();
		const app = await pair(ready, secret);
		const outbox = async (): Promise<Record<string, unknown>> =>
			JSON.parse((await get(ready, app, OUTBOX)).text);
		// A restored account may only read, so the running hub withdraws what still waits for an approval.
		await vi.waitUntil(async () => (await outbox()).pendingApprovalCount === 0, {
			timeout: 30_000,
			interval: 250,
		});
		expect(await outbox()).toMatchObject({
			pendingApprovalCount: 0,
			pendingApprovalIds: [],
			scheduledCount: 0,
			items: [],
		});
		for (const [id, state, stateReason] of [
			[FRESH_PENDING_PROPOSAL, "CANCELLED", null],
			[APPROVED_PROPOSAL, "NEEDS_REAPPROVAL", "restored"],
			[SCHEDULED_PROPOSAL, "NEEDS_REAPPROVAL", "restored"],
		]) {
			const review = await get(ready, app, `/device/v1/outbox/${id}/snapshot`);
			expect(review.status).toBe(200);
			expect(JSON.parse(review.text)).toMatchObject({
				state,
				stateReason,
				snapshot: { body: { text: "Synthetic archive body" } },
			});
		}
		hub.end();
		await hub.stopped(0);
	});
});

/** Makes a new hub, which no trace of another may be in the way of. */
async function usualStart(folder: string): Promise<void> {
	const hub = start({ folder });
	hub.send(initial());
	await hub.ready();
	hub.end();
	await hub.stopped(0);
}

describe("a stop during a start from a backup file", () => {
	it("ends the copy at once, as any other stop, and leaves nothing", async () => {
		const folder = emptyFolder();
		const hub = start({ folder });
		hub.send(restoring(large()));
		await vi.waitUntil(() => tree(folder).some((name) => path.basename(name) === "image.db"), {
			timeout: 60_000,
			interval: 5,
		});
		hub.send(shutdown());
		await hub.stopped(0);
		expect(tree(folder).filter((name) => !name.startsWith("run"))).toEqual([]);
		await usualStart(folder);
	});
});

describe("a refused start from a backup file", () => {
	it.each<[string, string, () => Backup]>([
		["a wrong code", "RESTORE_BACKUP_REFUSED", () => ({ ...marked, code: real.code })],
		["a damaged file", "RESTORE_BACKUP_REFUSED", () => changed(9_000, (byte) => byte ^ 1)],
		["a damaged first page", "RESTORE_BACKUP_REFUSED", () => damaged(1_000)],
		["a damaged last page", "RESTORE_BACKUP_REFUSED", () => damaged(-100)],
		["another kind of file", "RESTORE_BACKUP_REFUSED", () => ({ ...marked, file: CHILD })],
		["a folder as the file", "RESTORE_BACKUP_REFUSED", () => ({ ...marked, file: root })],
		[
			"a link as the file",
			"RESTORE_BACKUP_REFUSED",
			() => {
				const file = free("link.dyk");
				try {
					symlinkSync(marked.file, file);
				} catch {
					// Windows may allow only hard links, which are refused as well.
					linkSync(marked.file, file);
				}
				return { ...marked, file };
			},
		],
		["a later format", "RESTORE_BACKUP_NEWER", () => changed(4, () => 2)],
		[
			"a later version's data",
			"RESTORE_BACKUP_NEWER",
			() => {
				const file = free("later.dyk");
				laterBackup(marked.file, marked.code, nativeBinding, file);
				return { ...marked, file };
			},
		],
		[
			"data without a namespace that every version has had",
			"RESTORE_BACKUP_REFUSED",
			() => rewritten(marked, LOST_NAMESPACE),
		],
		["another hub's key", "RESTORE_FAILED", () => ({ ...marked, key: real.key })],
		["a missing file", "RESTORE_FAILED", () => ({ ...marked, file: free("missing.dyk") })],
	])("names %s by one code and leaves the folder empty", async (_, code, backup) => {
		const folder = emptyFolder();
		const hub = start({ folder });
		hub.send(restoring(backup()));
		await hub.refusedOpening(code);
		expect(tree(folder).filter((name) => !name.startsWith("run"))).toEqual([]);
		await usualStart(folder);
	});

	it("names a folder with a foreign file in it", async () => {
		const folder = emptyFolder();
		writeFileSync(path.join(folder, "notes.txt"), "DYTEST");
		const hub = start({ folder });
		hub.send(restoring(marked));
		await hub.refusedOpening("RESTORE_FOLDER_NOT_EMPTY");
		expect(tree(folder)).toEqual(["notes.txt"]);
	});

	it("names a folder with a hub in it and disturbs neither the hub nor its folder", async () => {
		const folder = emptyFolder();
		const running = start({ folder });
		running.send(initial());
		const ready = await running.ready();
		const second = start({ folder });
		second.send(restoring(marked));
		await second.refusedOpening("RESTORE_FOLDER_NOT_EMPTY");
		const { status } = await ask(ready, undefined, (_, port) => request(port, "GET", OUTBOX));
		expect(status).toBe(403);
		running.send(shutdown());
		await running.stopped(0);
	});

	it("keeps out of a folder that another restore is working in", async () => {
		const folder = emptyFolder();
		const token = await prepareNativeBackup({
			artifactFile: marked.file,
			destination: folder,
			recoveryCode: marked.code,
			nativeBinding,
		});
		try {
			const before = tree(folder);
			const second = start({ folder });
			second.send(restoring(marked));
			await second.refusedOpening("RESTORE_FAILED");
			expect(tree(folder)).toEqual(before);
			await resetNativeBackupAuthority(token, NEW_PIN);
			await installNativeBackup(token);
		} finally {
			await closeNativeBackupPreparation(token);
		}
		expect(tree(folder)).toContain("draftyak.db");
	});
});

describe("a restore that a crash ended", () => {
	/** Leaves the folder as the crash right after this step does. */
	async function crashed(step: string): Promise<string> {
		const folder = emptyFolder();
		const hub = start({ folder, entry: CHILD, args: [step] });
		hub.send(restoring(marked));
		const { stdout, stderr } = await hub.exited();
		expect(stdout).toBe(OPENING.toString("latin1"));
		expect(stderr).toBe(`DYTEST ${step}\n`);
		return folder;
	}
	async function starts(folder: string, first: Buffer): Promise<void> {
		const hub = start({ folder });
		hub.send(first);
		await hub.ready();
		hub.end();
		await hub.stopped(0);
	}

	it.each(["copying", "prepared", "reset", "recovery-file"])(
		"after %s is no hub to a normal start, and the same frame starts over",
		async (step) => {
			const folder = await crashed(step);
			const left = tree(folder);
			expect(left).not.toContain("draftyak.db");
			expect(left.some((name) => path.basename(name) === "image.db")).toBe(true);
			const normal = start({ folder });
			normal.send(initial(marked.key));
			await normal.refusedOpening("HUB_STATE_INCOMPLETE");
			expect(tree(folder)).toEqual(left);
			await starts(folder, restoring(marked));
			expect(tree(folder).some((name) => path.basename(name) === "image.db")).toBe(false);
		},
	);

	it("after the last step is the finished hub, which only a normal start opens", async () => {
		const folder = await crashed("installed");
		expect(tree(folder)).toEqual(expect.arrayContaining(["draftyak.db", RECOVERY_FILE]));
		const again = start({ folder });
		again.send(restoring(marked));
		await again.refusedOpening("RESTORE_FOLDER_NOT_EMPTY");
		await starts(folder, initial(marked.key));
	});
});
