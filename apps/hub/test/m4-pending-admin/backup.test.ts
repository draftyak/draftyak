import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import path from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import {
	BACKUP_PART_BYTES,
	type BackupFile,
	type BackupPart,
	checkBackupFile,
	checkBackupPart,
	checkChallenge,
} from "@draftyak/protocol/device-api";
import type { ConfirmationPreset } from "@draftyak/protocol/entities/device";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingAdminService } from "../../src/identity/pending-admin/service.ts";
import type { TimerClock } from "../../src/kernel/clock.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ServiceFixture } from "./service-fixture.ts";

requireLoopbackNetworkGuard();
/** Stands in for the encrypted image, which the listener's own test makes for real. */
const artifact = vi.hoisted(() => ({
	bytes: new Uint8Array(),
	/** Holds the making back until the test lets it go on. */
	hold: Promise.resolve(),
	closed: 0,
}));
// Its real module and the session import each other, so nothing of it is loaded here.
vi.mock("../../src/recovery/backup-artifact-native.ts", () => ({
	createNativeBackupArtifactsHandle: () => expect.unreachable("DYTEST real artifacts"),
	openNativeBackupArtifacts: (session: unknown) => ({
		async create(execution: unknown, peer: unknown) {
			const { assertNativeBackupExecutionCurrent, assertNativeBackupExecutionSigner } =
				await import("../../src/identity/backup-operations.ts");
			const { bytes } = artifact;
			const check = (): void => {
				assertNativeBackupExecutionCurrent(execution, session);
				assertNativeBackupExecutionSigner(execution, session, peer as never);
			};
			check();
			return {
				byteLength: bytes.byteLength,
				sha256: createHash("sha256").update(bytes).digest("hex"),
				async *bytes() {
					for (let at = 0; at < bytes.byteLength; at += 65_536) {
						await artifact.hold;
						check();
						yield bytes.subarray(at, at + 65_536);
					}
				},
				async close() {
					artifact.closed++;
				},
			};
		},
	}),
}));
const { envelope, refusal, refusalOf, refused, SAS } = await import("./fixture.ts");
const { native, serviceFixture } = await import("./service-fixture.ts");
const { Authorizer } = await import("../../src/authz/authorizer.ts");
const { revokePinScope } = await import("../../src/authz/scopes.ts");
const {
	BACKUP_OPERATION_TTL_MS,
	BACKUP_WORK_TTL_MS,
	NativeBackupOperations,
	openNativeBackupOperation,
} = await import("../../src/identity/backup-operations.ts");
const { createNativeApprovalsHandle } = await import(
	"../../src/identity/native-account-approvals.ts"
);
const { BACKUP_FILE_MAX_MS, BACKUP_FILE_TTL_MS, createBackupDeliveries } = await import(
	"../../src/identity/pending-admin/backup.ts"
);
const { createPendingAdminService } = await import("../../src/identity/pending-admin/service.ts");
const { advanceEpochForRestore } = await import("../../src/identity/devices.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { CHECKED_AT_ONCE } = await import("../../src/outbox/damaged-end.ts");
const { openNativeBackupRecovery } = await import("../../src/recovery/backup-recovery.ts");
const { generateRecoveryCode } = await import("../../src/recovery/recovery-code.ts");
const { watchChainReads } = await import("../audit/segment-fixture.ts");

const REQUEST = { kind: "data.backup", ids: [] } as const;
const NOT_FOUND = refused("NOT_FOUND");
const UNAVAILABLE = refused("UNAVAILABLE");
const FORBIDDEN = refused("DEVICE_REFUSED", "FORBIDDEN");
const INVALID = refused("INVALID_REQUEST");
const STALE = refused("STALE");
type Ready = Extract<BackupFile, { state: "ready" }>;

const BYTES = 2 * BACKUP_PART_BYTES + 1_000;

let f: ServiceFixture;
/** More devices of the same owner: two that may approve, and one that may not. */
let desktop: TestDevice;
let laptop: TestDevice;
let phone: TestDevice;
const services: PendingAdminService[] = [];
beforeAll(async () => {
	f = await serviceFixture();
	await openNativeBackupRecovery(f.session).enroll(generateRecoveryCode());
	desktop = await confirmed("desktop");
	laptop = await confirmed("desktop");
	phone = await confirmed("mobile");
});
beforeEach(() => {
	artifact.bytes = randomBytes(BYTES);
	artifact.hold = Promise.resolve();
	artifact.closed = 0;
});
afterEach(async () => {
	vi.restoreAllMocks();
	for (const service of services.splice(0)) await service.close();
	expect(leftovers()).toEqual([]);
});
afterAll(() => f.close());

function hub(clock: TimerClock = f.clock, pairConfirmSas?: () => string): PendingAdminService {
	const ports = pairConfirmSas ? { pairConfirmSas } : {};
	const service = createPendingAdminService(
		createNativeApprovalsHandle(f.session, f.key, clock, ports),
	);
	services.push(service);
	return service;
}
/** A clock whose waits end when the test says so. */
function manualClock() {
	const waits: number[] = [];
	const waiting = new Set<() => void>();
	const clock: TimerClock = {
		wallMs: () => f.time.wall,
		monotonicMs: () => f.time.mono,
		after: (ms, signal) =>
			new Promise((resolve, reject) => {
				waits.push(ms);
				waiting.add(resolve);
				signal?.addEventListener("abort", () => reject(new Error("DYTEST aborted")));
			}),
	};
	const tick = (): void => {
		for (const wake of [...waiting]) {
			waiting.delete(wake);
			wake();
		}
	};
	/** Lets time pass on a computer that stays awake. */
	const run = async (ms: number): Promise<void> => {
		for (let rest = ms; rest > 0; rest -= 15_000) {
			pass(Math.min(rest, 15_000));
			tick();
			await turn();
		}
	};
	return { clock, run, tick, waits };
}
async function confirmed(preset: ConfirmationPreset): Promise<TestDevice> {
	const candidate = await f.candidate();
	const service = hub(f.clock, () => SAS);
	const { id } = service.open(f.device.peer, {
		kind: "pair-confirm",
		ids: [native.idOf(candidate)],
		preset,
	});
	const challenge = service.challenge(f.device.peer, { kind: "pair-confirm.v1", id });
	await service.accept(f.device.peer, "pair-confirm.v1", envelope(challenge, f.device));
	return candidate;
}
async function revoke(target: TestDevice): Promise<void> {
	const { pins, devices, store } = f.session;
	const id = native.idOf(target);
	const proof = await pins.verify(native.owner(f.native), native.PIN, revokePinScope(id));
	store.write((tx) => devices.revoke(tx, id, { kind: "device", id: native.idOf(f.device), proof }));
}

/** Everything up to the PIN, as the approval window does it. */
function review(service: PendingAdminService, device = f.device) {
	const { id } = service.open(device.peer, REQUEST);
	const shown = service.review(device.peer, id);
	expect(shown).toMatchObject({ id, kind: "data.backup", subject: { scope: "backup" } });
	const request = { kind: "admin.v1", id } as const;
	const challenge = service.challenge(device.peer, request);
	const context = { hub: f.session.identity.hid, device: native.idOf(device) };
	expect(checkChallenge(challenge, shown, request, context)).toBe(true);
	return { id, challenge, signed: envelope(challenge, device) };
}
const accept = (service: PendingAdminService, signed: unknown, device = f.device) =>
	service.accept(device.peer, "admin.v1", signed);
async function approve(service: PendingAdminService, device = f.device): Promise<string> {
	const { id, signed } = review(service, device);
	expect(await accept(service, signed, device)).toEqual({ kind: "admin.v1", id });
	return id;
}
async function ready(service: PendingAdminService, id: string, device = f.device): Promise<Ready> {
	for (;;) {
		const file = service.backupFile(device.peer, id);
		expect(checkBackupFile(file, { operation: id, device: native.idOf(device) })).toBe(true);
		if (file.state === "ready") return file;
		await turn();
	}
}
const partOf =
	(service: PendingAdminService, id: string, device = f.device) =>
	(offset: number, sent?: () => Promise<unknown>): Promise<BackupPart> =>
		service.backupPart(device.peer, { id, offset }, sent);
const leftovers = (): string[] =>
	readdirSync(f.files.folder).filter((name) => name.startsWith(".backup-"));
const gone = () => vi.waitFor(() => expect(leftovers()).toEqual([]), { timeout: 10_000 });
/** The one file that waits for its device. */
function onDisk(): string {
	const [name, ...rest] = leftovers().filter((entry) => entry.startsWith(".backup-delivery-"));
	if (!name || rest.length > 0) throw new Error("DYTEST expected one waiting file");
	return path.join(f.files.folder, name);
}
const happened = (id: string): string[] =>
	f.session.store.read((db) =>
		db
			.all<{ action: string }>(
				"SELECT action FROM main.audit_events WHERE refs=? AND action LIKE 'admin.data_backup.%' ORDER BY seq",
				[JSON.stringify({ operation: id })],
			)
			.map(({ action }) => action.replace("admin.data_backup.", "")),
	);

/** Keeps the file in preparation until the returned call. */
function hold(): () => void {
	const { promise, resolve } = Promise.withResolvers<void>();
	artifact.hold = promise;
	return resolve;
}
/** What every open file inherits, so that a test can stand between the hub and its disk. */
async function fileHandles(): Promise<FileHandle> {
	const probe = await open(f.files.database, "r");
	await probe.close();
	return Object.getPrototypeOf(probe) as FileHandle;
}
const state = (service: PendingAdminService, id: string, device = f.device) =>
	service.backupFile(device.peer, id).state;
const remaining = (service: PendingAdminService, id: string): number => {
	const file = service.backupFile(f.device.peer, id);
	return file.state === "ready" ? file.remainingMs : expect.unreachable("DYTEST not ready");
};
const pass = (ms: number): void => {
	f.time.wall += ms;
	f.time.mono += ms;
};

describe("an approved backup", () => {
	it("is made after the approval, though the connection that signed has ended", async () => {
		const service = hub();
		const signing = await native.device(f.native, f.device);
		const { id, signed } = review(service, signing);
		expect(refusal(() => service.backupFile(f.device.peer, id))).toEqual(NOT_FOUND);
		const release = hold();
		await accept(service, signed, signing);
		signing.socket.destroy();
		await turn();
		expect(service.backupFile(f.device.peer, id)).toEqual({
			state: "preparing",
			id,
			device: native.idOf(f.device),
		});
		expect(await refusalOf(partOf(service, id)(0))).toEqual(STALE);
		expect(happened(id)).toEqual(["opened", "applied"]);
		release();
		const file = await ready(service, id);
		expect(file).toMatchObject({ byteLength: BYTES, remainingMs: BACKUP_FILE_TTL_MS });
		expect(readFileSync(onDisk())).toEqual(artifact.bytes);
		expect([happened(id), artifact.closed]).toEqual([["opened", "applied", "made"], 1]);
	});

	it("comes in parts, each again while its answer gets lost, and is deleted after the end", async () => {
		const service = hub();
		const id = await approve(service);
		const part = partOf(service, id);
		const file = await ready(service, id);
		const [second, third] = [BACKUP_PART_BYTES, 2 * BACKUP_PART_BYTES];
		const refusedAt = async (...offsets: number[]) => {
			for (const offset of offsets)
				expect(await refusalOf(part(offset)), `${offset}`).toEqual(STALE);
		};
		const given: Buffer[] = [];
		const take = async (offset: number): Promise<void> => {
			const answer = await part(offset);
			expect(checkBackupPart(answer, { id, offset }, file)).toBe(true);
			given.push(Buffer.from(answer.data, "base64url"));
			for (let lost = 0; lost < 3; lost++) expect(await part(offset)).toEqual(answer);
		};
		await refusedAt(1, second, third, BYTES, BYTES + 1, Number.MAX_SAFE_INTEGER);
		await take(0);
		await refusedAt(third, BYTES);
		await take(second);
		await refusedAt(0, second + 1);
		expect(happened(id)).toEqual(["opened", "applied", "made"]);
		await take(third);
		expect(happened(id)).toEqual(["opened", "applied", "made", "fetched"]);
		await refusedAt(second, BYTES + 1);
		expect(Buffer.concat(given)).toEqual(artifact.bytes);
		expect(file.sha256).toBe(createHash("sha256").update(artifact.bytes).digest("hex"));

		expect(await part(BYTES)).toEqual({ id, offset: BYTES, data: "" });
		expect(leftovers()).toEqual([]);
		expect(await refusalOf(part(BYTES))).toEqual(NOT_FOUND);
		expect(refusal(() => service.backupFile(f.device.peer, id))).toEqual(NOT_FOUND);
		expect(happened(id)).toEqual(["opened", "applied", "made", "fetched"]);
	});

	it("needs the right PIN and one fresh signature", async () => {
		const service = hub();
		const { id, challenge, signed } = review(service);
		const wrong = envelope(challenge, f.device, "111111");
		expect((await refusalOf(accept(service, wrong))).wire).toBe("PIN_INVALID");
		expect((await refusalOf(accept(service, signed))).wire).toBe("CHALLENGE_INVALID");
		expect(refusal(() => service.backupFile(f.device.peer, id))).toEqual(NOT_FOUND);
		expect(happened(id)).toEqual(["opened"]);

		const next = review(service);
		await accept(service, next.signed);
		expect((await refusalOf(accept(service, next.signed))).wire).toBe("CHALLENGE_INVALID");
		await ready(service, next.id);
		expect(happened(next.id)).toEqual(["opened", "applied", "made"]);
	});

	it("is refused on a hub without a recovery code, and nothing is written", async () => {
		const service = hub();
		const { store } = f.session;
		const binding = store.read((db) =>
			db.get<{ binding: Uint8Array }>("SELECT binding FROM main.native_backup_recovery"),
		)?.binding;
		if (!binding) throw new Error("DYTEST binding missing");
		const counts = () =>
			store.read((db) =>
				db.get(
					"SELECT (SELECT count(*) FROM main.native_backup_operations) AS backups,(SELECT count(*) FROM main.pending_admin_operations) AS pending,(SELECT count(*) FROM main.audit_events) AS audit",
				),
			);
		store.write((tx) => tx.run("DELETE FROM main.native_backup_recovery"));
		try {
			const before = counts();
			expect(refusal(() => service.open(f.device.peer, REQUEST))).toEqual(
				refused("RECOVERY_CODE_MISSING", "UNAVAILABLE"),
			);
			expect(counts()).toEqual(before);
		} finally {
			store.write((tx) =>
				tx.run("INSERT INTO main.native_backup_recovery(singleton,binding) VALUES(1,?)", [binding]),
			);
		}
	});

	it("reads as unknown to every other device, and as forbidden without the right", async () => {
		const service = hub();
		const id = await approve(service);
		await ready(service, id);
		const unknown = newId(f.time.wall);
		for (const [device, asked, code] of [
			[desktop, id, NOT_FOUND],
			[desktop, unknown, NOT_FOUND],
			[f.device, unknown, NOT_FOUND],
			[phone, id, FORBIDDEN],
			[phone, unknown, FORBIDDEN],
		] as const) {
			expect(refusal(() => service.backupFile(device.peer, asked))).toEqual(code);
			expect(await refusalOf(partOf(service, asked, device)(0))).toEqual(code);
		}
		expect(refusal(() => service.backupFile(f.device.peer, "../x"))).toEqual(INVALID);
		for (const wrong of [{ id }, { id, offset: -1 }, { id, offset: 0, path: "/" }, null])
			expect(await refusalOf(service.backupPart(f.device.peer, wrong))).toEqual(INVALID);
		expect(await partOf(service, id)(0)).toMatchObject({ id, offset: 0 });
	});

	it("is the only one: others wait, and only its own device's newer one replaces it", async () => {
		const service = hub();
		const waiting = review(service, desktop);
		const release = hold();
		const first = await approve(service);
		for (const device of [f.device, desktop])
			expect(refusal(() => service.open(device.peer, REQUEST))).toEqual(UNAVAILABLE);
		expect(await refusalOf(accept(service, waiting.signed, desktop))).toEqual(UNAVAILABLE);
		release();
		await ready(service, first);
		expect(refusal(() => service.open(desktop.peer, REQUEST))).toEqual(UNAVAILABLE);
		expect(await refusalOf(accept(service, waiting.signed, desktop))).toEqual(UNAVAILABLE);
		expect(happened(waiting.id)).toEqual(["opened"]);

		const second = await approve(service);
		expect(refusal(() => service.backupFile(f.device.peer, first))).toEqual(NOT_FOUND);
		await ready(service, second);
		expect(happened(first)).toEqual(["opened", "applied", "made", "expired"]);
		expect(onDisk()).toBeTruthy();
		const part = partOf(service, second);
		for (const offset of [0, BACKUP_PART_BYTES, 2 * BACKUP_PART_BYTES, BYTES]) await part(offset);

		// The refusals spent nothing: the other device's approval is still good.
		await accept(service, waiting.signed, desktop);
		expect(await ready(service, waiting.id, desktop)).toMatchObject({ byteLength: BYTES });
	});

	it("is kept for an hour after it was ready, and as long after each part", async () => {
		const { clock, run } = manualClock();
		const service = hub(clock);
		const id = await approve(service);
		const part = partOf(service, id);
		expect(await ready(service, id)).toMatchObject({ remainingMs: BACKUP_FILE_TTL_MS });
		// The last one again: its answer was lost.
		for (const offset of [0, BACKUP_PART_BYTES, BACKUP_PART_BYTES]) {
			await run(BACKUP_FILE_TTL_MS - 1);
			expect(await refusalOf(part(BYTES))).toEqual(STALE);
			expect(remaining(service, id)).toBe(1);
			await part(offset);
			expect(remaining(service, id)).toBe(BACKUP_FILE_TTL_MS);
		}
		await run(BACKUP_FILE_TTL_MS - 1);
		pass(1);
		expect(await refusalOf(part(2 * BACKUP_PART_BYTES))).toEqual(NOT_FOUND);
		await gone();
		expect(happened(id)).toEqual(["opened", "applied", "made", "expired"]);

		const left = await approve(service);
		await ready(service, left);
		// It goes without another request.
		await run(BACKUP_FILE_TTL_MS);
		await gone();
		expect(happened(left)).toEqual(["opened", "applied", "made", "expired"]);
	});

	it("waits for its device while the computer sleeps", async () => {
		const { clock, run, tick } = manualClock();
		const service = hub(clock);
		const id = await approve(service);
		await ready(service, id);
		await partOf(service, id)(0);
		// On Linux only the time of day runs through the sleep, on macOS and Windows both clocks do.
		for (const [mono, counted] of [
			[0, 0],
			[8 * BACKUP_FILE_TTL_MS, 15_000],
		] as const) {
			f.time.wall += 8 * BACKUP_FILE_TTL_MS;
			f.time.mono += mono;
			tick();
			await turn();
			expect(remaining(service, id)).toBe(BACKUP_FILE_TTL_MS - counted);
		}
		expect(await partOf(service, id)(BACKUP_PART_BYTES)).toMatchObject({ id });
		await run(BACKUP_FILE_TTL_MS);
		await gone();
	});

	it("is gone a day after its approval, whatever it gave and however the clock is set", async () => {
		const { clock, run, tick } = manualClock();
		const service = hub(clock);
		const release = hold();
		const id = await approve(service);
		await turn();
		const [minutes, hours] = [BACKUP_FILE_TTL_MS / 3, 10 * BACKUP_FILE_TTL_MS];
		pass(minutes);
		release();
		expect(await ready(service, id)).toMatchObject({ remainingMs: BACKUP_FILE_TTL_MS });
		f.time.wall += BACKUP_FILE_MAX_MS - 2 * minutes;
		for (const offset of [0, BACKUP_PART_BYTES]) {
			tick();
			await turn();
			expect(remaining(service, id)).toBe(minutes);
			await partOf(service, id)(offset);
			expect(remaining(service, id)).toBe(minutes);
			f.time.wall -= hours;
		}
		await run(minutes - 1);
		expect(remaining(service, id)).toBe(1);
		await run(1);
		await gone();
		expect(refusal(() => state(service, id))).toEqual(NOT_FOUND);
		expect(happened(id)).toEqual(["opened", "applied", "made", "expired"]);
	});

	it("may take thirty minutes to make, and not longer", async () => {
		const approvals = createNativeApprovalsHandle(f.session, f.key, f.clock, {});
		const service = createPendingAdminService(approvals);
		services.push(service);
		const started = async (): Promise<{ id: string; release: () => void }> => {
			const release = hold();
			const id = await approve(service);
			await turn();
			return { id, release };
		};
		const slow = await started();
		pass(BACKUP_OPERATION_TTL_MS + 1);
		// Another approval sweeps the ones whose two minutes are over, but never work that runs.
		openNativeBackupOperation(approvals.get().backups, desktop.peer, REQUEST);
		pass(BACKUP_WORK_TTL_MS - BACKUP_OPERATION_TTL_MS - 1);
		slow.release();
		expect(await ready(service, slow.id)).toMatchObject({
			byteLength: BYTES,
			remainingMs: BACKUP_FILE_TTL_MS,
		});

		const failed = (id: string) =>
			vi.waitFor(() => expect(happened(id)).toEqual(["opened", "applied", "failed"]), {
				timeout: 10_000,
			});
		const late = await started();
		pass(BACKUP_WORK_TTL_MS + 1);
		expect(state(service, late.id)).toBe("preparing");
		late.release();
		await failed(late.id);
		expect(refusal(() => state(service, late.id))).toEqual(NOT_FOUND);

		// One that hangs gives way after an hour, and its end is still recorded once.
		const stuck = await started();
		pass(BACKUP_FILE_TTL_MS);
		expect(refusal(() => state(service, stuck.id))).toEqual(NOT_FOUND);
		await turn();
		stuck.release();
		await failed(stuck.id);
	});

	it("can fail on a full disk, which leaves nothing behind and blocks nothing", async () => {
		const service = hub();
		const full = Object.assign(new Error("DYTEST disk full"), { code: "ENOSPC" });
		vi.spyOn(await fileHandles(), "write").mockRejectedValueOnce(full);
		const id = await approve(service);
		await vi.waitFor(() => expect(happened(id)).toEqual(["opened", "applied", "failed"]), {
			timeout: 10_000,
		});
		expect(refusal(() => service.backupFile(f.device.peer, id))).toEqual(NOT_FOUND);
		expect([leftovers(), artifact.closed]).toEqual([[], 1]);
		await ready(service, await approve(service));
	});

	it.each(["changed", "replaced"])("is refused once its file was %s on the disk", async (how) => {
		const service = hub();
		const id = await approve(service);
		const part = partOf(service, id);
		await ready(service, id);
		await part(0);
		const file = onDisk();
		if (how === "replaced") unlinkSync(file);
		const changed = Buffer.from(artifact.bytes).fill(0, BACKUP_PART_BYTES);
		writeFileSync(file, how === "changed" ? changed : artifact.bytes);
		expect(await refusalOf(part(BACKUP_PART_BYTES))).toEqual(UNAVAILABLE);
		expect(await refusalOf(part(BACKUP_PART_BYTES))).toEqual(NOT_FOUND);
		expect(happened(id)).toEqual(["opened", "applied", "made", "failed"]);
		// Someone else's file under that name is not the hub's to delete.
		if (how === "replaced") unlinkSync(file);
	});

	it("ends with the hub, in preparation or half fetched", async () => {
		const making = hub();
		const release = hold();
		const unfinished = await approve(making);
		await turn();
		const closed = making.close();
		release();
		await closed;
		expect(leftovers()).toEqual([]);
		expect(happened(unfinished)).toEqual(["opened", "applied", "failed"]);

		const service = hub();
		const id = await approve(service);
		await ready(service, id);
		const late = refusalOf(partOf(service, id)(0));
		await service.close();
		expect(await late).toEqual(UNAVAILABLE);
		expect(leftovers()).toEqual([]);
		expect(refusal(() => state(service, id))).toEqual(UNAVAILABLE);
		expect(happened(id)).toEqual(["opened", "applied", "made", "expired"]);
	});

	it("doesn't hold up a hub that closes while the file is read back", async () => {
		const service = hub();
		const handles = await fileHandles();
		const actual = handles.read;
		const { promise: closed, resolve } = Promise.withResolvers<void>();
		const reads = vi.spyOn(handles, "read").mockImplementation(function (
			this: FileHandle,
			...args
		) {
			resolve(service.close());
			return Reflect.apply(actual, this, args);
		});
		const id = await approve(service);
		await closed;
		expect(reads).toHaveBeenCalledTimes(1);
		expect(leftovers()).toEqual([]);
		expect(happened(id)).toEqual(["opened", "applied", "failed"]);
	});

	it("isn't said to have failed when the hub closes on another approval", () => {
		const { session, clock } = f;
		const operations = new NativeBackupOperations(session, f.key, clock);
		const authorizer = new Authorizer(session.devices);
		const deliveries = createBackupDeliveries({
			...{ session, operations, authorizer, clock },
			damaged: [],
		});
		const other = newId(f.time.wall);
		operations.lock();
		deliveries.start(f.device.peer, other);
		expect(happened(other)).toEqual([]);
	});

	it("reads the whole audit log once before it is offered, however large it is", async () => {
		const { store, audit } = f.session;
		const event = () => ({
			id: newId(f.time.wall),
			at: f.time.wall,
			action: "hub.seed",
			actor: { kind: "hub" as const, id: null },
			refs: {},
		});
		store.write((tx) => {
			for (let row = 0; row < 3_000; row++) audit.append(tx, event());
		});
		const service = hub();
		const reads = watchChainReads();
		for (const pieces of [1, 40]) {
			artifact.bytes = randomBytes(pieces * 65_536);
			const release = hold();
			const id = await approve(service);
			await turn();
			reads.length = 0;
			release();
			await ready(service, id);
			const whole = reads.filter((seq) => seq === 1).length;
			expect([pieces, whole]).toEqual([pieces, 1]);
			// Besides, each piece reads the few rows since the approval, not a part of the log.
			expect(reads.length).toBeLessThan(Math.max(...reads) + 500);
		}
	});

	it("is made all the same, but the log names what would keep it from being restored", async () => {
		const { store, audit } = f.session;
		const service = createPendingAdminService(
			createNativeApprovalsHandle(f.session, f.key, f.clock, { proposals: f.providers }),
		);
		services.push(service);
		const message = f.propose();
		const send = { kind: "approval.send.v1", id: message, flagsAcked: [] } as const;
		const asked = service.challenge(f.device.peer, send);
		await service.accept(f.device.peer, send.kind, envelope(asked, f.device));
		const rowOf = (table: string, column: string, value: string) =>
			store.read((db) =>
				db.get<{ id: string; mac: string }>(`SELECT id,mac FROM main.${table} WHERE ${column}=?`, [
					value,
				]),
			) ?? expect.unreachable("DYTEST row missing");
		const approval = rowOf("approvals", "outbox_id", message).id;
		const said = async (): Promise<unknown[]> => {
			const id = await approve(service);
			await ready(service, id);
			expect(happened(id)).toEqual(["opened", "applied", "made"]);
			return store
				.read((db) =>
					db.all<{ refs: string }>(
						"SELECT refs FROM main.audit_events WHERE action='admin.data_backup.unusable' AND json_extract(refs,'$.operation')=?",
						[id],
					),
				)
				.map(({ refs }) => {
					const { operation: _, ...named } = JSON.parse(refs);
					return named;
				});
		};
		const tag = (table: string, id: string, mac = "0".repeat(64)): void => {
			store.write((tx) => tx.run(`UPDATE main.${table} SET mac=? WHERE id=?`, [mac, id]));
		};

		expect(await said()).toEqual([]);
		for (const [table, id, named] of [
			// A restore takes the message back, so it needs the draft too.
			["native_drafts", f.outbox(message).draftId, { outbox: message }],
			["outbox", message, { outbox: message }],
			["approvals", approval, { approval }],
		] as const) {
			const { mac } = rowOf(table, "id", id);
			tag(table, id);
			expect(await said(), table).toEqual([named]);
			tag(table, id, mac);
		}
		tag("outbox", message);
		tag("approvals", approval);
		expect(await said()).toEqual([{ outbox: message, approval }]);

		// As the hub ends a damaged message. A restore takes both of them as ended then.
		store.write((tx) => {
			for (const action of ["outbox.damaged", "outbox.cancelled"])
				audit.append(tx, {
					id: newId(f.time.wall),
					at: f.time.wall,
					action,
					actor: { kind: "hub", id: null },
					refs: { outbox: message },
				});
			tx.run("UPDATE main.outbox SET state='CANCELLED' WHERE id=?", [message]);
		});
		expect(await said()).toEqual([]);

		// More messages than one step reads, and only the last one is damaged.
		for (let made = 0; made < CHECKED_AT_ONCE; made++) f.propose();
		const last =
			store.read((db) => db.get<{ id: string }>("SELECT max(id) AS id FROM main.outbox"))?.id ??
			expect.unreachable("DYTEST message missing");
		tag("outbox", last);
		expect(await said()).toEqual([{ outbox: last }]);
	});

	// From here on every test takes a device's right away for good.
	it("holds one part at a time, and ends when its device is revoked", async () => {
		const { clock, tick, waits } = manualClock();
		const service = hub(clock);
		const id = await approve(service, desktop);
		const part = partOf(service, id, desktop);
		await ready(service, id, desktop);
		const sent = Promise.withResolvers<void>();
		await part(0, () => sent.promise);
		const next = part(BACKUP_PART_BYTES);
		expect(await Promise.race([next, turn("held")])).toBe("held");
		sent.reject(new Error("DYTEST connection lost"));
		expect(await next).toMatchObject({ offset: BACKUP_PART_BYTES });

		// The rights are read again after the wait.
		const last = Promise.withResolvers<void>();
		await part(BACKUP_PART_BYTES, () => last.promise);
		const late = refusalOf(part(2 * BACKUP_PART_BYTES));
		await revoke(desktop);
		last.resolve();
		expect(await late).toEqual(FORBIDDEN);
		expect(refusal(() => state(service, id, desktop))).toEqual(FORBIDDEN);
		expect(happened(id)).toEqual(["opened", "applied", "made"]);

		// It goes without another request.
		expect(leftovers()).toHaveLength(1);
		tick();
		await gone();
		expect(happened(id)).toEqual(["opened", "applied", "made", "expired"]);
		expect(Math.max(...waits)).toBeLessThanOrEqual(15_000);
	});

	it("is not finished for a device that is revoked while it is made", async () => {
		const service = hub();
		const release = hold();
		const id = await approve(service, laptop);
		await turn();
		await revoke(laptop);
		release();
		await gone();
		expect(happened(id)).toEqual(["opened", "applied", "failed"]);
	});

	it("ends when the confirmation of its device ends", async () => {
		const { clock, tick } = manualClock();
		const service = hub(clock);
		const id = await approve(service);
		await ready(service, id);
		await partOf(service, id)(0);
		f.session.store.write((tx) => advanceEpochForRestore(f.session.devices, tx));
		expect(refusal(() => state(service, id))).toEqual(FORBIDDEN);
		expect(await refusalOf(partOf(service, id)(BACKUP_PART_BYTES))).toEqual(FORBIDDEN);
		tick();
		await gone();
		expect(happened(id)).toEqual(["opened", "applied", "made", "expired"]);
	});
});
