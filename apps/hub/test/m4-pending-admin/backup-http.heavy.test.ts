import { createHash } from "node:crypto";
import fs, { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	BACKUP_PART_BYTES,
	type BackupFile,
	type BackupPart,
	type Challenge,
	checkApiErrorBytes,
	checkBackupFile,
	checkBackupPart,
	checkChallenge,
	checkRouteResponseBytes,
	DEVICE_API_ROUTES,
	type OperationReview,
} from "@draftyak/protocol/device-api";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, expect, it, vi } from "vitest";
import type { NativeDeviceContext } from "../../src/api/device/context.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ServiceFixture } from "./service-fixture.ts";

requireLoopbackNetworkGuard();
const { openNativeDeviceApi } = await import("../../src/api/device/context.ts");
const { BACKUP_ARTIFACT_HEADER_SIZE, decodeBackupArtifactHeader } = await import(
	"../../src/recovery/backup-artifact.ts"
);
const { openNativeBackupRecovery } = await import("../../src/recovery/backup-recovery.ts");
const { closeNativeBackupPreparation, prepareNativeBackup } = await import(
	"../../src/recovery/backup-restore.ts"
);
const { formatRecoveryCode, generateRecoveryCode, openRecoveryBytes } = await import(
	"../../src/recovery/recovery-code.ts"
);
const { openEncrypted } = await import("../../src/store/open.ts");
const { request } = await import("../api/device/route-helpers.ts");
const { nativeBinding } = await import("../lifecycle/session-helpers.ts");
const { openFakeDevice } = await import("../support/fake-device/client.ts");
const { envelope, SAS } = await import("./fixture.ts");
const { native, serviceFixture } = await import("./service-fixture.ts");

interface Reply {
	readonly status: number;
	readonly body: Buffer;
}
interface Running {
	readonly f: ServiceFixture;
	readonly hub: NativeDeviceContext;
	readonly code: Buffer;
	/** A second device of the owner that may approve. */
	readonly desktop: TestDevice;
	/** Every answer and log line the hub gave, with the bytes of each part decoded. */
	readonly seen: Buffer[];
	send(device: TestDevice | undefined, route: string, body?: unknown, id?: string): Promise<Reply>;
}
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A hub with an owner, two desktops, mail to back up and its recovery code, behind its listener. */
async function running(): Promise<Running> {
	const f = await serviceFixture();
	cleanups.push(() => f.close());
	const code = generateRecoveryCode();
	await openNativeBackupRecovery(f.session).enroll(Buffer.from(code));
	f.propose();
	const desktop = await f.candidate();
	const service = f.create({ pairConfirmSas: () => SAS });
	const { id } = service.open(f.device.peer, {
		kind: "pair-confirm",
		ids: [native.idOf(desktop)],
		preset: "desktop",
	});
	const challenge = service.challenge(f.device.peer, { kind: "pair-confirm.v1", id });
	await service.accept(f.device.peer, "pair-confirm.v1", envelope(challenge, f.device));
	await f.retire();
	const seen: Buffer[] = [];
	const hub = await openNativeDeviceApi(
		{
			folder: f.files.folder,
			nativeBinding,
			masterKey: f.files.key(),
			log: (entry) => seen.push(Buffer.from(JSON.stringify(entry))),
		},
		Object.freeze({ testUpstreams: false }),
	);
	cleanups.push(() => hub.close());
	return {
		f,
		hub,
		code,
		desktop,
		seen,
		async send(device, route, body, subject) {
			const row = DEVICE_API_ROUTES.find(({ id: name }) => name === route);
			if (!row) throw new Error("DYTEST route missing");
			const { port, hid } = hub.endpoint;
			const client = await openFakeDevice({ port, hid }, device);
			const bytes = Buffer.from(body === undefined ? "" : canonicalize(body));
			const chunks: Buffer[] = [];
			const { promise, resolve } = Promise.withResolvers<void>();
			client.socket.on("data", (chunk: Buffer) => chunks.push(chunk));
			client.socket.once("close", () => resolve());
			client.socket.write(
				request(
					port,
					row.method,
					row.path.replace("<id>", subject ?? ""),
					body === undefined
						? []
						: ["Content-Type: application/json", `Content-Length: ${bytes.byteLength}`],
					bytes,
				),
			);
			await promise;
			await client.close();
			const raw = Buffer.concat(chunks);
			seen.push(raw);
			const split = raw.indexOf("\r\n\r\n");
			const status = Number(/^HTTP\/1\.1 (\d{3}) /.exec(raw.toString("latin1", 0, 13))?.[1]);
			return { status, body: raw.subarray(split + 4) };
		},
	};
}
async function answer<T>(route: string, reply: Promise<Reply>): Promise<T> {
	const { status, body } = await reply;
	expect([status, body.toString().slice(0, 200)]).toEqual([200, expect.any(String)]);
	expect(checkRouteResponseBytes(route, body)).toBe(true);
	return JSON.parse(body.toString()) as T;
}
async function refused(reply: Promise<Reply>, status: number, code: string): Promise<void> {
	const got = await reply;
	expect([got.status, JSON.parse(got.body.toString())]).toEqual([status, { code }]);
	expect(checkApiErrorBytes(got.body, status)).toBe(true);
}
/** What the approval window does for a backup: ask, review, sign with the PIN. */
async function approve({ hub, send }: Running, device: TestDevice): Promise<string> {
	const operation = { kind: "data.backup", ids: [] };
	const { id } = await answer<{ id: string }>(
		"new-operation",
		send(device, "new-operation", operation),
	);
	const review = await answer<OperationReview>(
		"operation-review",
		send(device, "operation-review", undefined, id),
	);
	const wanted = { kind: "admin.v1", id } as const;
	const issue = async (): Promise<Challenge> => {
		const challenge = await answer<Challenge>("challenge", send(device, "challenge", wanted));
		const context = { hub: hub.endpoint.hid, device: native.idOf(device) };
		expect(checkChallenge(challenge, review, wanted, context)).toBe(true);
		return challenge;
	};
	await refused(
		send(device, "admin", envelope(await issue(), device, "111111")),
		403,
		"PIN_INVALID",
	);
	await refused(send(device, "backup-file", undefined, id), 404, "NOT_FOUND");
	const signed = envelope(await issue(), device);
	expect(await answer("admin", send(device, "admin", signed))).toEqual(wanted);
	await refused(send(device, "admin", signed), 409, "CHALLENGE_INVALID");
	return id;
}
async function ready({ send }: Running, device: TestDevice, id: string) {
	for (;;) {
		const file = await answer<BackupFile>(
			"backup-file",
			send(device, "backup-file", undefined, id),
		);
		expect(checkBackupFile(file, { operation: id, device: native.idOf(device) })).toBe(true);
		if (file.state === "ready") return file;
		await delay(100);
	}
}
const leftovers = ({ f }: Running): string[] =>
	readdirSync(f.files.folder).filter((name) => name.startsWith(".backup-"));

it("gives the signing device a file that restores with the recovery code, and nobody else", async () => {
	const h = await running();
	const { f, code, desktop, seen, send } = h;
	const id = await approve(h, f.device);
	const file = await ready(h, f.device, id);
	const take = async (offset: number): Promise<Buffer> => {
		const asked = { id, offset };
		const part = await answer<BackupPart>("backup-part", send(f.device, "backup-part", asked));
		expect(checkBackupPart(part, asked, file)).toBe(true);
		const bytes = Buffer.from(part.data, "base64url");
		seen.push(bytes);
		return bytes;
	};
	const parts: Buffer[] = [];
	for (let offset = 0; offset < file.byteLength; offset += BACKUP_PART_BYTES) {
		parts.push(await take(offset));
		// Nobody else learns that there is a file, not even with the same rights.
		await refused(send(desktop, "backup-file", undefined, id), 404, "NOT_FOUND");
		await refused(send(desktop, "backup-part", { id, offset }), 404, "NOT_FOUND");
		await refused(send(undefined, "backup-part", { id, offset }), 403, "FORBIDDEN");
	}
	// The answer to the last part gets lost more than once, so the device asks again and again.
	const last = (parts.length - 1) * BACKUP_PART_BYTES;
	for (let lost = 0; lost < 3; lost++) expect(await take(last)).toEqual(parts.at(-1));
	await refused(send(f.device, "backup-part", { id, offset: file.byteLength + 1 }), 409, "STALE");
	const bytes = Buffer.concat(parts);
	expect(createHash("sha256").update(bytes).digest("hex")).toBe(file.sha256);
	expect(await take(file.byteLength)).toHaveLength(0);
	expect(leftovers(h)).toEqual([]);
	await refused(send(f.device, "backup-file", undefined, id), 404, "NOT_FOUND");
	await refused(send(f.device, "backup-part", { id, offset: file.byteLength }), 404, "NOT_FOUND");

	// The file opens with the code alone, and holds the owner's data.
	const folder = f.files.scratch();
	const image = path.join(folder, "image.db");
	writeFileSync(image, bytes.subarray(BACKUP_ARTIFACT_HEADER_SIZE), { mode: 0o600 });
	const header = decodeBackupArtifactHeader(bytes.subarray(0, BACKUP_ARTIFACT_HEADER_SIZE));
	const recovered = openRecoveryBytes(header.capsule, Buffer.from(code));
	const restored = openEncrypted({ filename: image, nativeBinding }, recovered);
	try {
		expect(
			restored
				.prepare("SELECT count(*) AS n FROM main.accounts WHERE account_json LIKE ?")
				.get("%dytest-owner@example.invalid%"),
		).toEqual({ n: 1 });
	} finally {
		restored.close();
		recovered.destroy();
	}
	// The hub's own restore takes it into an empty folder.
	const artifactFile = path.join(folder, "fetched.dyb");
	writeFileSync(artifactFile, bytes, { mode: 0o600 });
	const destination = path.join(folder, "restored");
	mkdirSync(destination, { mode: 0o700 });
	const preparation = await prepareNativeBackup({
		artifactFile,
		destination,
		recoveryCode: Buffer.from(code),
		nativeBinding,
	});
	expect(readdirSync(destination)).toContainEqual(
		expect.stringMatching(/^\.backup-image-restore-/),
	);
	await closeNativeBackupPreparation(preparation);
});

it("shows no content, address, path or code in answers, events, logs or the audit log", async () => {
	const h = await running();
	const { f, hub, code, desktop, seen, send } = h;
	const first = await approve(h, desktop);
	await ready(h, desktop, first);
	await answer("backup-part", send(desktop, "backup-part", { id: first, offset: 0 }));
	const [name] = leftovers(h);
	// The waiting file is damaged on the disk, and the next one can't be written.
	writeFileSync(path.join(f.files.folder, name ?? ""), "DYTEST damage");
	const next = { id: first, offset: BACKUP_PART_BYTES };
	await refused(send(desktop, "backup-part", next), 503, "UNAVAILABLE");
	await refused(send(desktop, "backup-part", next), 404, "NOT_FOUND");
	const full = Object.assign(new Error("ENOSPC: no space left on device, mkdtemp"), {
		code: "ENOSPC",
		path: f.files.folder,
	});
	vi.spyOn(fs, "mkdtempSync").mockImplementationOnce(() => {
		throw full;
	});
	syncBuiltinESMExports();
	const second = await approve(h, f.device);
	await vi.waitFor(
		() => refused(send(f.device, "backup-file", undefined, second), 404, "NOT_FOUND"),
		{ timeout: 60_000, interval: 200 },
	);
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	// Half of the third one is fetched when the hub closes.
	const third = await approve(h, desktop);
	await ready(h, desktop, third);
	await answer("backup-part", send(desktop, "backup-part", { id: third, offset: 0 }));
	expect(leftovers(h)).toHaveLength(1);
	await hub.close();
	expect(leftovers(h)).toEqual([]);

	const session = await f.files.open({ masterKey: f.files.key() });
	try {
		const stored = session.store.read((db) => ({
			audit: db.all<{ action: string; refs: string }>("SELECT * FROM main.audit_events"),
			events: db.all("SELECT * FROM main.events"),
		}));
		const happened = (id: string): string[] =>
			stored.audit
				.filter(({ refs }) => refs === JSON.stringify({ operation: id }))
				.map(({ action }) => action.replace("admin.data_backup.", ""));
		expect([first, second, third].map(happened)).toEqual([
			["opened", "applied", "made", "failed"],
			["opened", "applied", "failed"],
			["opened", "applied", "made", "expired"],
		]);
		seen.push(Buffer.from(JSON.stringify(stored)));
	} finally {
		await session.close();
	}
	const { folder } = f.files;
	const marks = [
		"DYTEST",
		"example.invalid",
		"ENOSPC",
		".backup-",
		"mk.recovery",
		folder,
		JSON.stringify(folder).slice(1, -1),
		folder.replaceAll("\\", "/"),
		native.PIN,
		formatRecoveryCode(code),
		code.toString("hex"),
		code.toString("base64url"),
		code.toString("base64"),
	];
	expect(seen.length).toBeGreaterThan(30);
	const everything = Buffer.concat(seen);
	for (const mark of marks) expect(everything.includes(mark), mark).toBe(false);
	expect(everything.includes(code)).toBe(false);
});
