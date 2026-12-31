import { copyFileSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { canonicalize } from "@draftyak/protocol/jcs";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AUDIT_FULL_READ_MS,
	AUDIT_LOOKUP_MAX_PLACES,
	AUDIT_STEP_ROWS,
	AUDIT_STEPS_EVERY_MS,
	AUDIT_VERIFY_BATCH_SIZE,
	AuditChain,
} from "../../src/audit/chain.ts";
import { newId } from "../../src/kernel/ids.ts";
import { dropPages, HubStore, type SqlTransaction } from "../../src/store/store.ts";
import { fixture, nativeBinding, overwrite } from "../store/helpers.ts";
import {
	type AuditHead,
	type AuditRow,
	appendForgedRow,
	changedFile,
	openOutside,
	rolledBackAppend,
	settle,
	watchChainReads,
} from "./segment-fixture.ts";

/** What the store sees of its files once this is set: how they were before a change. */
const times = vi.hoisted(() => ({ kept: undefined as Map<unknown, unknown> | undefined }));
vi.mock("node:fs", async (load) => {
	const actual = await load<typeof import("node:fs")>();
	const statSync = (...args: Parameters<typeof actual.statSync>): unknown =>
		times.kept?.get(args[0]) ?? actual.statSync(...args);
	return { ...actual, statSync };
});

const FAILED = "Audit chain verification failed",
	HEAD_FAILED = "Audit head verification failed",
	HOUR = 60 * 60_000;
let f: Awaited<ReturnType<typeof fixture>>;
let key: Buffer;
let audit: AuditChain;
let clock: { wall: number; mono: number; wallMs(): number; monotonicMs(): number };
beforeEach(async () => {
	f = await fixture();
	settle(f.store);
	key = f.key.derive("audit");
	clock = {
		wall: 1_800_000_000_000,
		mono: 5,
		wallMs: () => clock.wall,
		monotonicMs: () => clock.mono,
	};
	audit = new AuditChain(key, clock);
});
afterEach(() => {
	vi.restoreAllMocks();
	times.kept = undefined;
	f.store.close();
	audit.destroy();
	key.fill(0);
	f.key.destroy();
	rmSync(f.dir, { recursive: true, force: true });
});
const event = () => ({
	id: newId(),
	at: 1_800_000_000_000,
	action: "hub.seed",
	actor: { kind: "hub" as const, id: null },
	refs: { device: newId() },
});
const append = (tx: SqlTransaction, count: number): void => {
	for (let index = 0; index < count; index++) audit.append(tx, event());
};
const seed = (count: number): void => f.store.write((tx) => append(tx, count));
const check = (chain = audit): void => f.store.read((db) => chain.verify(db));
const whole = (): void => f.store.read((db) => audit.verifyWhole(db));
const step = () => f.store.read((db) => audit.verifyStep(db));
const rows = (last: number, first = 1): number[] =>
	Array.from({ length: last - first + 1 }, (_, index) => first + index);
/** Another program that has the database key. */
function outside(sql: string): void {
	const db = openOutside(f.filename, f.key);
	try {
		db.exec(sql);
	} finally {
		db.close();
	}
}
/** Without the triggers every check reads every row. */
const unlock = (): void => outside("DROP TRIGGER audit_no_update; DROP TRIGGER audit_no_delete");
/** A write through the store's own connection. */
const change = (sql: string, bindings: (string | number)[] = []): void =>
	f.store.write((tx) => {
		tx.run(sql, bindings);
	});
const EDIT = "UPDATE audit_events SET at=at+1 WHERE seq=?";
const edit = (seq: number): void => change(EDIT, [seq]);
/** Changes the file past SQLite, but neither its bytes nor what they mean. */
const touch = (): void => overwrite(f.filename, readFileSync(f.filename).subarray(0, 1));
/** Changes the files without a trace in their times. */
function unseen(work: () => void): void {
	const kept = new Map(
		[f.filename, `${f.filename}-wal`].map((file) => [file, statSync(file, { bigint: true })]),
	);
	work();
	times.kept = kept;
}
/** Changes the file past SQLite and leaves its times as they were, as through a memory map. */
const hide = (bytes: Uint8Array): void => unseen(() => overwrite(f.filename, bytes));
/** Checks a log of ten rows and then changes one of them on the disk, which nothing shows. */
function hideEdit(sql = EDIT, bindings: number[] = [6]): void {
	seed(10);
	const bytes = changedFile(f, (run) => run(sql, bindings));
	check();
	hide(bytes);
	check();
}
/** A look-up of the row that names this device and nothing else. */
const placeOf = (device: string) =>
	f.store.read((db) =>
		audit
			.lookup(db, device)
			.get("SELECT seq FROM main.audit_events WHERE refs=?", [canonicalize({ device })]),
	);
/** Changes that the times of the files don't show. */
const hidden: [string, string, string, number[]][] = [
	["an old row", FAILED, EDIT, [6]],
	["the head", HEAD_FAILED, "UPDATE audit_meta SET audit_seq=?", [9]],
];

describe("checked point of the audit log", () => {
	it("reads only the last checked row and the new ones in later transactions", () => {
		seed(300);
		const reads = watchChainReads();
		check();
		expect(reads.splice(0)).toEqual(rows(300));
		seed(2);
		f.store.write((tx) => {
			audit.verify(tx);
			append(tx, 1);
			audit.verifyScope(tx);
		});
		expect(reads.splice(0)).toEqual([300, 301, 302, 303]);
		f.store.read((db) => audit.verifySegment(db, 40));
		expect(reads.splice(0)).toEqual([303]);
		check();
		expect(reads).toEqual([303]);
	});
	it.each(hidden)(
		"finds a change to %s that nothing shows at the next full read and not before",
		(_, error, sql, bindings) => {
			hideEdit(sql, bindings);
			clock.mono += AUDIT_FULL_READ_MS - 1;
			check();
			clock.mono += 1;
			expect(() => check()).toThrow(error);
			expect(() => check()).toThrow(error);
		},
	);
	it("finds it at once when it reads the whole log for a backup or a restore", () => {
		hideEdit();
		expect(whole).toThrow(FAILED);
	});
	it("finds it at the next start", () => {
		hideEdit();
		f.store.close();
		times.kept = undefined;
		f.store = new HubStore({
			filename: f.filename,
			nativeBinding,
			masterKey: f.key,
			migrations: f.migrations,
		});
		const next = new AuditChain(key, clock);
		try {
			expect(() => check(next)).toThrow(FAILED);
		} finally {
			next.destroy();
		}
	});
	it.each([10, 11, 12])("finds a change to row %s at once when row 10 was checked last", (seq) => {
		seed(10);
		unlock();
		check();
		seed(2);
		edit(seq);
		expect(() => check()).toThrow(FAILED);
	});
	it("finds a removed last row at once", () => {
		seed(10);
		unlock();
		check();
		change("DELETE FROM audit_events WHERE seq=10");
		expect(() => check()).toThrow(HEAD_FAILED);
	});
	it("finds a made-up row after the checked ones at once", () => {
		seed(10);
		check();
		f.store.write((tx) => appendForgedRow(tx, key));
		expect(() => check()).toThrow(FAILED);
	});
	it("refuses a log once that ends before the checked row or has another one there", () => {
		seed(9);
		const { row, head } = rolledBackAppend(f.store, audit, event()),
			nine = f.store.read((db) =>
				db.get<AuditHead>("SELECT audit_seq,audit_head,audit_tag FROM audit_meta"),
			) as AuditHead,
			place = ({ audit_seq, audit_head, audit_tag }: AuditHead): void =>
				change("UPDATE audit_meta SET audit_seq=?,audit_head=?,audit_tag=?", [
					audit_seq,
					audit_head,
					audit_tag,
				]);
		seed(1);
		unlock();
		check();
		change("DELETE FROM audit_events WHERE seq=10");
		place(nine);
		expect(() => check()).toThrow(HEAD_FAILED);
		check();
		seed(1);
		check();
		change("DELETE FROM audit_events WHERE seq=10");
		const { seq, id, at, action, actor_kind, refs, previous, mac }: AuditRow = row;
		change("INSERT INTO audit_events VALUES(?,?,?,?,?,NULL,?,?,?)", [
			seq,
			id,
			at,
			action,
			actor_kind,
			refs,
			previous,
			mac,
		]);
		place(head);
		expect(() => check()).toThrow(HEAD_FAILED);
		check();
	});
	it("does not move over the rows of a rolled-back transaction", () => {
		seed(10);
		check();
		const reads = watchChainReads();
		expect(() =>
			f.store.write((tx) => {
				append(tx, 3);
				audit.verify(tx);
				throw new Error("undone");
			}),
		).toThrow("undone");
		expect(reads.splice(0)).toEqual([10, 11, 12, 13]);
		seed(3);
		check();
		expect(reads.splice(0)).toEqual([10, 11, 12, 13]);
		check();
		expect(reads).toEqual([13]);
	});
	it("keeps no point from a first check whose transaction was rolled back", () => {
		seed(10);
		const reads = watchChainReads();
		expect(() =>
			f.store.write((tx) => {
				audit.verify(tx);
				throw new Error("undone");
			}),
		).toThrow("undone");
		reads.length = 0;
		check();
		expect(reads).toEqual(rows(10));
	});
	it("starts every session with a full read", () => {
		seed(10);
		check();
		const next = new AuditChain(key, clock),
			reads = watchChainReads();
		try {
			check(next);
			expect(reads).toEqual(rows(10));
		} finally {
			next.destroy();
		}
	});
	it.each([
		["a failed check", () => check()],
		["a failed full read", whole],
		["a failed step of a full read", step],
		["a failed export", () => f.store.read((db) => audit.exportVerifiedJsonl(db))],
	])("reads everything again after %s", (_, fail) => {
		seed(10);
		check();
		clock.mono += 2 * HOUR;
		change("UPDATE audit_meta SET audit_seq=9");
		expect(fail).toThrow();
		change("UPDATE audit_meta SET audit_seq=10");
		const reads = watchChainReads();
		check();
		expect(reads.splice(0)).toEqual(rows(10));
		check();
		expect(reads).toEqual([10]);
	});
	it("reads everything again a day after the last full read, whatever was checked since", () => {
		seed(10);
		check();
		const reads = watchChainReads();
		for (let hour = 1; hour < 24; hour++) {
			clock.mono += HOUR;
			check();
		}
		expect(reads.splice(0)).toEqual(Array.from({ length: 23 }, () => 10));
		clock.mono += HOUR;
		check();
		expect(reads).toEqual(rows(10));
	});
	it.each([
		["back", -400 * 24 * HOUR],
		["forward", 400 * 24 * HOUR],
	])("is not put off or brought forward by a wall clock set %s", (_, by) => {
		seed(10);
		check();
		const reads = watchChainReads();
		clock.wall += by;
		clock.mono += AUDIT_FULL_READ_MS - 1;
		check();
		expect(reads.splice(0)).toEqual([10]);
		clock.mono += 1;
		check();
		expect(reads).toEqual(rows(10));
	});
	it.each([Number.NaN, 4, Number.POSITIVE_INFINITY])(
		"reads everything when the monotonic clock says %s",
		(mono) => {
			seed(10);
			check();
			clock.mono = mono;
			const reads = watchChainReads();
			check();
			check();
			expect(reads.slice(0, 10)).toEqual(rows(10));
		},
	);
});

describe("full read of the audit log in steps", () => {
	const long = AUDIT_STEP_ROWS + 20;
	const DONE = { rows: 0, more: false };

	it("reads a log page by page, with the rows added meanwhile, and moves the checked point", () => {
		seed(long);
		const reads = watchChainReads();
		expect(step()).toEqual({ rows: AUDIT_STEP_ROWS, more: true });
		expect(reads.splice(0)).toEqual(rows(AUDIT_STEP_ROWS));
		seed(2);
		expect(step()).toEqual({ rows: 20, more: true });
		seed(1);
		expect(step()).toEqual({ rows: 2, more: true });
		expect(step()).toEqual({ rows: 1, more: false });
		expect(reads.splice(0)).toEqual(rows(long + 3, AUDIT_STEP_ROWS + 1));
		check();
		expect(reads).toEqual([long + 3]);
	});
	it("leaves an empty log checked", () => {
		expect(step()).toEqual(DONE);
		seed(2);
		const reads = watchChainReads();
		check();
		expect(reads).toEqual(rows(2));
	});
	it("has nothing to do within an hour of a full read, so that a day never passes without one", () => {
		seed(10);
		check();
		const reads = watchChainReads();
		clock.mono += AUDIT_FULL_READ_MS - AUDIT_STEPS_EVERY_MS - 1;
		expect(step()).toEqual(DONE);
		clock.mono += AUDIT_STEPS_EVERY_MS;
		check();
		expect(reads.splice(0)).toEqual([10]);
		expect(step()).toEqual({ rows: 10, more: false });
		reads.length = 0;
		clock.mono += AUDIT_FULL_READ_MS - 1;
		check();
		expect(reads).toEqual([10]);
	});
	it("counts the day from its first step", () => {
		seed(long);
		step();
		clock.mono += HOUR;
		step();
		const reads = watchChainReads();
		clock.mono += AUDIT_FULL_READ_MS - HOUR - 1;
		check();
		expect(reads.splice(0)).toEqual([long]);
		clock.mono += 1;
		check();
		expect(reads).toEqual(rows(long));
	});
	it("reads the rows too that a check of a segment has left out", () => {
		seed(10);
		f.store.read((db) => audit.verifySegment(db, 5));
		const reads = watchChainReads();
		expect(step()).toEqual({ rows: 10, more: false });
		expect(reads).toEqual(rows(10));
	});
	it.each(hidden)("finds a change to %s that nothing shows", (_, error, sql, bindings) => {
		hideEdit(sql, bindings);
		clock.mono += AUDIT_STEPS_EVERY_MS;
		check();
		expect(step).toThrow(error);
		expect(() => check()).toThrow(error);
	});
	it("finds one in a later step that was changed before the first", () => {
		seed(long);
		const bytes = changedFile(f, (run) => run(EDIT, [long]));
		check();
		hide(bytes);
		clock.mono += AUDIT_STEPS_EVERY_MS;
		check();
		expect(step()).toEqual({ rows: AUDIT_STEP_ROWS, more: true });
		expect(step).toThrow(FAILED);
	});
	it("refuses a log that doesn't go on from the checked rows, even if nothing shows it", () => {
		seed(10);
		f.store.checkpoint();
		const older = readFileSync(f.filename),
			twin = path.join(f.dir, "twin.db");
		copyFileSync(f.filename, twin);
		const store = new HubStore({
			filename: twin,
			nativeBinding,
			masterKey: f.key,
			migrations: f.migrations,
		});
		store.write((tx) => append(tx, 1));
		store.checkpoint();
		store.close();
		for (const bytes of [readFileSync(twin), older]) {
			times.kept = undefined;
			seed(1);
			f.store.checkpoint();
			check();
			hide(bytes);
			clock.mono += AUDIT_STEPS_EVERY_MS;
			check();
			expect(step).toThrow(HEAD_FAILED);
			// The rows are authentic, and the refusal happens only once.
			check();
		}
	});
	it("finds a row ahead of it that is changed while it runs", () => {
		seed(long);
		unlock();
		step();
		edit(long - 1);
		expect(step).toThrow(FAILED);
		expect(() => check()).toThrow(FAILED);
	});
	it("finds a made-up row added while it runs", () => {
		seed(long);
		step();
		f.store.write((tx) => appendForgedRow(tx, key));
		expect(step()).toEqual({ rows: 20, more: true });
		expect(step).toThrow(FAILED);
	});
	it("finds rows removed while it runs", () => {
		seed(long);
		unlock();
		step();
		change("DELETE FROM audit_events WHERE seq=1");
		expect(step).toThrow(HEAD_FAILED);
	});
	it.each([
		["if", (work: () => void) => work()],
		["even if not", unseen],
	])(
		"gives up when another connection writes, %s seen in the files' times, and the next check reads everything",
		(_, run) => {
			seed(long);
			unlock();
			step();
			run(() => outside("UPDATE audit_events SET at=at+1 WHERE seq=6"));
			expect(step()).toEqual(DONE);
			expect(() => check()).toThrow(FAILED);
		},
	);
	it("refuses a log that another connection writes to during a step", () => {
		seed(AUDIT_VERIFY_BATCH_SIZE * 2);
		const prepare = Database.prototype.prepare;
		let batches = 0;
		vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
			this: Database.Database,
			sql,
		) {
			if (sql.includes("main.audit_events.seq>?") && ++batches === 2)
				outside("INSERT INTO test_rows VALUES('other',1)");
			return (prepare<unknown[]>).call(this, sql);
		});
		expect(step).toThrow(FAILED);
		expect(batches).toBe(2);
		expect(step()).toEqual({ rows: AUDIT_VERIFY_BATCH_SIZE * 2, more: false });
	});
	it("gives up when something writes past SQLite, and the next check reads everything", () => {
		seed(long);
		check();
		clock.mono += AUDIT_STEPS_EVERY_MS;
		step();
		touch();
		const reads = watchChainReads();
		expect(step()).toEqual(DONE);
		check();
		// As SQLite has the rows in its memory, and from the disk.
		expect(reads.splice(0)).toEqual([...rows(long), ...rows(long)]);
		check();
		expect(reads).toEqual([long]);
	});
	it("leaves everything to the next check if something has written past SQLite before", () => {
		seed(10);
		check();
		clock.mono += AUDIT_STEPS_EVERY_MS;
		touch();
		const reads = watchChainReads();
		expect(step()).toEqual(DONE);
		expect(reads).toEqual([]);
		check();
		expect(reads).toEqual([...rows(10), ...rows(10)]);
	});
	it("reads for the next check what another connection has committed", () => {
		seed(10);
		check();
		outside("INSERT INTO test_rows VALUES('other',1)");
		const reads = watchChainReads();
		expect(step()).toEqual({ rows: 10, more: false });
		check();
		expect(reads).toEqual([...rows(10), 10]);
	});
	it("doesn't vouch for rows that no trigger keeps", () => {
		unlock();
		seed(10);
		step();
		const reads = watchChainReads();
		check();
		expect(reads).toEqual(rows(10));
	});
	it("goes on when a check comes in between, and takes in what that one has read", () => {
		seed(long);
		check();
		clock.mono += AUDIT_STEPS_EVERY_MS;
		step();
		seed(1);
		check();
		expect(step()).toEqual({ rows: 20, more: true });
		expect(step()).toEqual({ rows: 1, more: false });
		const reads = watchChainReads();
		clock.mono += AUDIT_FULL_READ_MS - 1;
		check();
		expect(reads).toEqual([long + 1]);
	});
	it("begins again after a look-up that has found a changed row", () => {
		const device = newId();
		f.store.write((tx) => audit.append(tx, { ...event(), refs: { device } }));
		seed(long);
		const bytes = changedFile(f, (run) => run(EDIT, [1]));
		check();
		clock.mono += AUDIT_STEPS_EVERY_MS;
		step();
		hide(bytes);
		f.store.read(dropPages);
		expect(() => placeOf(device)).toThrow(FAILED);
		expect(step).toThrow(FAILED);
	});
	it("refuses a reader that the store did not issue", () => {
		seed(1);
		f.store.read((db) => {
			expect(() =>
				audit.verifyStep({ get: (sql, b) => db.get(sql, b), all: (sql, b) => db.all(sql, b) }),
			).toThrow(FAILED);
		});
	});
	it("is locked once the chain is destroyed", () => {
		seed(1);
		f.store.read((db) => {
			audit.verify(db);
			audit.destroy();
			expect(() => audit.verifyStep(db)).toThrow("Audit is locked");
		});
		expect(step).toThrow("Audit is locked");
	});
});

describe("look-ups in checked rows", () => {
	const REMOVE = "DELETE FROM audit_events WHERE seq=?",
		many = AUDIT_LOOKUP_MAX_PLACES + 1;
	it.each([
		["changed", 1, 1, EDIT],
		["removed", 1, 1, REMOVE],
		["changed", 1, many, EDIT],
		["removed", 1, many, REMOVE],
		["changed", many, many, EDIT],
		["removed", many, many, REMOVE],
	])(
		"refuse a row that is %s on the disk, number %i of %i that name the id, even if nothing shows it",
		(_, seq, named, sql) => {
			const device = newId();
			f.store.write((tx) => {
				for (let row = 0; row < named; row++) audit.append(tx, { ...event(), refs: { device } });
			});
			hideEdit(sql, [seq]);
			expect(placeOf(device)).toEqual({ seq: 1 });
			// SQLite reads a page from the disk again once other pages have taken its place in the memory.
			f.store.read(dropPages);
			expect(() => placeOf(device)).toThrow(FAILED);
			expect(() => check()).toThrow();
		},
	);
});
