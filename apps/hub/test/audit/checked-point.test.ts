import { rmSync } from "node:fs";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AUDIT_FULL_READ_MS,
	AUDIT_STEP_ROWS,
	AUDIT_STEPS_EVERY_MS,
	AuditChain,
} from "../../src/audit/chain.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import { fixture, nativeBinding } from "../store/helpers.ts";
import {
	type AuditHead,
	type AuditRow,
	appendForgedRow,
	rolledBackAppend,
	watchChainReads,
} from "./segment-fixture.ts";

const FAILED = "Audit chain verification failed",
	HEAD_FAILED = "Audit head verification failed",
	HOUR = 60 * 60_000;
let f: Awaited<ReturnType<typeof fixture>>;
let key: Buffer;
let audit: AuditChain;
let clock: { wall: number; mono: number; wallMs(): number; monotonicMs(): number };
beforeEach(async () => {
	f = await fixture();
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
	const dbKey = f.key.derive("db"),
		db = new Database(f.filename, { nativeBinding });
	try {
		db.pragma("cipher='chacha20'");
		db.key(dbKey);
		db.exec(sql);
	} finally {
		dbKey.fill(0);
		db.close();
	}
}
const unlock = (): void => outside("DROP TRIGGER audit_no_update; DROP TRIGGER audit_no_delete");
/** A write through the store's own connection, which a later check cannot tell from an append. */
const change = (sql: string, bindings: (string | number)[] = []): void =>
	f.store.write((tx) => {
		tx.run(sql, bindings);
	});
const edit = (seq: number): void => change("UPDATE audit_events SET at=at+1 WHERE seq=?", [seq]);
const undo = (seq: number): void => change("UPDATE audit_events SET at=at-1 WHERE seq=?", [seq]);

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
	it("finds a changed old row at the next full read and not before", () => {
		seed(10);
		unlock();
		check();
		edit(6);
		clock.mono += AUDIT_FULL_READ_MS - 1;
		check();
		clock.mono += 1;
		expect(() => check()).toThrow(FAILED);
		expect(() => check()).toThrow(FAILED);
	});
	it("finds it at once when it reads the whole log for a backup or a restore", () => {
		seed(10);
		unlock();
		check();
		edit(6);
		check();
		expect(whole).toThrow(FAILED);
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
	it("reads everything when the log ends before the checked row or has another one there", () => {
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
		const reads = watchChainReads();
		change("DELETE FROM audit_events WHERE seq=10");
		place(nine);
		check();
		expect(reads.splice(0)).toEqual(rows(9));
		seed(1);
		check();
		expect(reads.splice(0)).toEqual([9, 10]);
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
		check();
		expect(reads).toEqual([10, ...rows(10)]);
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
		unlock();
		check();
		edit(6);
		const next = new AuditChain(key, clock);
		try {
			expect(() => check(next)).toThrow(FAILED);
		} finally {
			next.destroy();
		}
		check();
	});
	it.each([
		["a failed check", () => check()],
		["a failed full read", whole],
		["a failed step of a full read", step],
		["a failed export", () => f.store.read((db) => audit.exportVerifiedJsonl(db))],
	])("reads everything again after %s", (_, fail) => {
		seed(10);
		unlock();
		check();
		clock.mono += 2 * HOUR;
		edit(10);
		expect(fail).toThrow();
		undo(10);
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
	it("finds an old row changed since the last full read", () => {
		seed(10);
		unlock();
		check();
		edit(6);
		clock.mono += AUDIT_STEPS_EVERY_MS;
		check();
		expect(step).toThrow(FAILED);
		expect(() => check()).toThrow(FAILED);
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
	it("gives up when another connection writes, and the next check reads everything", () => {
		seed(long);
		unlock();
		step();
		outside("UPDATE audit_events SET at=at+1 WHERE seq=6");
		expect(step()).toEqual(DONE);
		expect(() => check()).toThrow(FAILED);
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
		audit.destroy();
		expect(step).toThrow("Audit is locked");
	});
});
