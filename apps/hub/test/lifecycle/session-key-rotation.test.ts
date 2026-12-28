import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	HubKeyRotation,
	type RotationInput,
	type RotationRecord,
} from "../../src/identity/hub-key-rotation/rotation.ts";
import { newId } from "../../src/kernel/ids.ts";
import {
	type HubSession,
	type HubSessionErrorCode,
	nativeHubKeyRotation,
} from "../../src/lifecycle/session.ts";
import { openEncrypted, type SqliteDatabase } from "../../src/store/open.ts";
import { unwrapped } from "../identity/hub-key-rotation/fixture.ts";
import {
	expectErased,
	nativeBinding,
	refusal,
	refusalNow,
	type SessionFixture,
	sessionFixture,
} from "./session-helpers.ts";

const CLI = { kind: "cli", id: null } as const;
const INPUT: RotationInput = { epoch: 0, actor: CLI };
const UNAVAILABLE = "Hub identity rotation unavailable";

let f: SessionFixture;
beforeEach(() => {
	f = sessionFixture("draftyak-session-rotation-");
});
afterEach(() => f.remove());

const digest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const keyHash = (spki: string): string => digest(Buffer.from(spki, "base64url"));
const chain = (session: HubSession): readonly RotationRecord[] =>
	session.store.read((db) => nativeHubKeyRotation(session).chain(db));
const names = (session: HubSession) => ({
	hid: session.hid,
	hubId: session.hubId,
	certificate: session.identity.certificate,
	statementKey: session.identity.statementKey,
});
async function rotate(session: HubSession): Promise<RotationRecord> {
	const rotation = nativeHubKeyRotation(session);
	const prepared = await rotation.prepareSuccessor(session.identity);
	return session.store.write((tx) => rotation.commit(tx, prepared, INPUT));
}

/** The closed database as another holder of its key sees it. */
function file<T>(work: (db: SqliteDatabase) => T): T {
	const db = openEncrypted({ filename: f.database, nativeBinding }, f.key());
	try {
		return work(db);
	} finally {
		db.close();
	}
}
const stored = () =>
	file((db) => {
		const keys = db
			.prepare("SELECT identity_wrapped,statement_wrapped FROM main.hub_meta")
			.raw()
			.get() as (Buffer | null)[];
		return {
			keys: keys.map((key) => key && digest(key)),
			certificate: db.prepare("SELECT identity_cert FROM main.hub_meta").pluck().get(),
			rows: db.prepare("SELECT * FROM main.hub_identity_rotations ORDER BY seq").all(),
			audit: db.prepare("SELECT audit_seq,audit_head FROM main.audit_meta").get(),
		};
	});
/** Changes one row past its table's triggers, which come back exactly as they were. */
function tamper(sql: string, table = "hub_identity_rotations"): void {
	file((db) => {
		const triggers = db
			.prepare(
				"SELECT name,sql FROM main.sqlite_schema WHERE type='trigger' AND tbl_name=? ORDER BY rowid",
			)
			.all(table) as { name: string; sql: string }[];
		expect(triggers).not.toHaveLength(0);
		for (const { name } of triggers) db.exec(`DROP TRIGGER ${name}`);
		expect(db.prepare(sql).run().changes).toBe(1);
		for (const { sql: create } of triggers) db.exec(create);
	});
}
/** Twice, because a start that was refused may not change what the next one finds. */
async function expectRefusedStarts(
	code: HubSessionErrorCode = "IDENTITY_ROTATION_UNAVAILABLE",
): Promise<void> {
	const before = stored();
	for (let start = 0; start < 2; start++) {
		const key = f.key();
		const error = await refusal(f.open({ masterKey: key }));
		expect(error).toMatchObject({ code, message: code });
		expect(error.cause).toBeUndefined();
		expectErased(key);
		expect(stored()).toEqual(before);
	}
}

it("opens a hub that never replaced its key, with one key rotation of its own", async () => {
	const session = await f.open();
	const rotation = nativeHubKeyRotation(session);
	expect(rotation).toBeInstanceOf(HubKeyRotation);
	expect(nativeHubKeyRotation(session)).toBe(rotation);
	expect(Object.values(session)).not.toContain(rotation);
	expect(chain(session)).toEqual([]);
	const first = names(session);
	await session.close();
	expect(refusalNow(() => nativeHubKeyRotation(session)).code).toBe("SESSION_UNAVAILABLE");
	await expect(rotation.prepareSuccessor(session.identity)).rejects.toThrow(UNAVAILABLE);
	const next = await f.open();
	expect(names(next)).toEqual(first);
	expect(nativeHubKeyRotation(next)).not.toBe(rotation);
});

it("opens with the new identity after a finished rotation, at every later start", async () => {
	const session = await f.open();
	const first = names(session);
	const record = await rotate(session);
	await session.close();
	const saved = stored();
	for (let start = 0; start < 2; start++) {
		const next = await f.open();
		expect(next.hid).toBe(keyHash(record.newKey));
		expect(next.hid).not.toBe(first.hid);
		expect(next.identity.certificate).toBe(saved.certificate);
		expect(next.identity.statementKey).toBe(first.statementKey);
		expect(chain(next)).toEqual([record]);
		await next.close();
		expect(stored()).toEqual(saved);
	}
	const next = await f.open();
	expect(await rotate(next)).toMatchObject({ seq: 2, oldKey: record.newKey });
});

it("opens as before after a rotation that was rolled back, and can then replace the key", async () => {
	const session = await f.open();
	const first = names(session);
	const rotation = nativeHubKeyRotation(session);
	const prepared = await rotation.prepareSuccessor(session.identity);
	expect(() =>
		session.store.write((tx) => {
			rotation.commit(tx, prepared, INPUT);
			throw new Error("DYTEST rollback");
		}),
	).toThrow("DYTEST rollback");
	await session.close();
	const next = await f.open();
	expect(names(next)).toEqual(first);
	expect(chain(next)).toEqual([]);
	expect((await rotate(next)).seq).toBe(1);
});

// A caller that swallowed an error could have kept these; a killed process leaves neither.
describe("a rotation that was kept without all of its parts", () => {
	it("refuses its audit entry alone", async () => {
		const session = await f.open();
		session.store.write((tx) =>
			session.audit.append(tx, {
				id: newId(),
				at: 1_800_000_000_000,
				action: "hub.identity_rotated",
				actor: CLI,
				refs: { rotation: newId() },
			}),
		);
		await session.close();
		await expectRefusedStarts();
	});

	it("refuses the old identity beside its signed successor, until the successor is back", async () => {
		const session = await f.open();
		const identity = () =>
			file(
				(db) =>
					db
						.prepare("SELECT identity_wrapped,identity_cert FROM main.hub_meta")
						.raw()
						.get() as unknown[],
			);
		const old = identity();
		const record = await rotate(session);
		await session.close();
		const successor = identity();
		const put = (values: unknown[]): void =>
			file((db) => {
				db.prepare("UPDATE main.hub_meta SET identity_wrapped=?,identity_cert=?").run(...values);
			});
		put(old);
		await expectRefusedStarts();
		put(successor);
		expect((await f.open()).hid).toBe(keyHash(record.newKey));
	});
});

describe("a rotation that was changed in the file", () => {
	it.each([
		[
			"an edited row",
			"UPDATE main.hub_identity_rotations SET epoch=epoch+1",
			"UPDATE main.hub_identity_rotations SET epoch=epoch-1",
		],
		["a removed row", "DELETE FROM main.hub_identity_rotations", undefined],
	] as const)("refuses %s", async (_damage, change, repair) => {
		const session = await f.open();
		const record = await rotate(session);
		await session.close();
		tamper(change);
		await expectRefusedStarts();
		if (repair) {
			tamper(repair);
			expect((await f.open()).hid).toBe(keyHash(record.newKey));
		}
	});

	it.each([
		["its rows and its audit log name", undefined, undefined],
		[
			"only its rows still name",
			"DELETE FROM main.audit_events WHERE action='hub.identity_rotated'",
			"audit_events",
		],
		["only its audit log still names", "DELETE FROM main.hub_identity_rotations", undefined],
	] as const)("makes no new identity when the one %s is gone", async (_by, change, table) => {
		const session = await f.open();
		await rotate(session);
		await session.close();
		if (change) tamper(change, table);
		file((db) =>
			db.exec(
				"UPDATE main.hub_meta SET identity_wrapped=NULL,statement_wrapped=NULL,identity_cert=NULL",
			),
		);
		await expectRefusedStarts("IDENTITY_UNAVAILABLE");
		expect(stored()).toMatchObject({ keys: [null, null], certificate: null });
	});
});

// The rotation opens on a whole audit log only, so damage that has nothing to do with it stops it too.
it.each([
	["never replaced its key", false],
	["finished a rotation", true],
] as const)("names a damaged audit log as the reason in a hub that %s", async (_hub, rotated) => {
	const session = await f.open();
	session.store.write((tx) =>
		session.audit.append(tx, {
			id: newId(),
			at: 1_800_000_000_000,
			action: "device.confirmed",
			actor: { kind: "hub", id: null },
			refs: { device: newId() },
		}),
	);
	const hid = rotated ? keyHash((await rotate(session)).newKey) : session.hid;
	await session.close();
	tamper("UPDATE main.audit_events SET at=at+1 WHERE action='device.confirmed'", "audit_events");
	await expectRefusedStarts("AUDIT_UNAVAILABLE");
	tamper("UPDATE main.audit_events SET at=at-1 WHERE action='device.confirmed'", "audit_events");
	expect((await f.open()).hid).toBe(hid);
});

describe("closing while the key is being replaced", () => {
	it("stops a successor that is still being made", async () => {
		const session = await f.open();
		const first = names(session);
		const pending = nativeHubKeyRotation(session).prepareSuccessor(session.identity);
		const stopped = expect(pending).rejects.toThrow(UNAVAILABLE);
		await session.close();
		await stopped;
		const next = await f.open();
		expect(names(next)).toEqual(first);
		expect(chain(next)).toEqual([]);
	});

	it("erases a prepared successor, which was never stored", async () => {
		const session = await f.open();
		const first = names(session);
		await session.close();
		const saved = stored();
		const again = await f.open();
		const secrets = f.key().derive("secrets");
		const concat = vi.spyOn(Buffer, "concat");
		const prepared = await nativeHubKeyRotation(again).prepareSuccessor(again.identity);
		const made = concat.mock.results.map((result) => result.value as Buffer);
		concat.mockRestore();
		// The one that opens as an identity key is the successor's.
		const [wrapped, ...others] = made.filter((bytes) => unwrapped(bytes, secrets, "identity"));
		secrets.fill(0);
		expect(others).toEqual([]);
		await again.close();
		expect(wrapped?.every((byte) => byte === 0)).toBe(true);
		expect(stored()).toEqual(saved);
		const next = await f.open();
		expect(names(next)).toEqual(first);
		expect(() =>
			next.store.write((tx) => nativeHubKeyRotation(next).commit(tx, prepared, INPUT)),
		).toThrow(UNAVAILABLE);
		expect(chain(next)).toEqual([]);
	});

	it.each([
		["before", 0],
		["after", 1],
	] as const)(
		"keeps all of it or nothing when the close comes %s the commit in its transaction",
		async (order, rotations) => {
			const session = await f.open();
			const first = names(session);
			const rotation = nativeHubKeyRotation(session);
			const prepared = await rotation.prepareSuccessor(session.identity);
			let closing: Promise<unknown> | undefined;
			const close = (): void => {
				closing = refusal(session.close());
			};
			const work = (): RotationRecord =>
				session.store.write((tx) => {
					if (order === "before") close();
					const record = rotation.commit(tx, prepared, INPUT);
					close();
					return record;
				});
			let hid = first.hid;
			if (order === "before") expect(work).toThrow(UNAVAILABLE);
			else hid = keyHash(work().newKey);
			expect(await closing).toMatchObject({ code: "CLOSE_INCOMPLETE" });
			await session.close();
			const next = await f.open();
			expect(next.hid).toBe(hid);
			expect(chain(next)).toHaveLength(rotations);
		},
	);
});
