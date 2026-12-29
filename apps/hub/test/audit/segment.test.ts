import { createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import { canonicalize } from "@draftyak/protocol/jcs";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUDIT_VERIFY_BATCH_SIZE, AuditChain } from "../../src/audit/chain.ts";
import { auditHeadTag } from "../../src/audit/head.ts";
import { newId } from "../../src/kernel/ids.ts";
import { readStamp } from "../../src/store/read-stamp.ts";
import type { SqlReader, SqlValue } from "../../src/store/store.ts";
import { fixture, nativeBinding } from "../store/helpers.ts";
import {
	type AuditHead,
	appendForgedRow,
	type AuditRow as Row,
	rolledBackAppend,
	watchChainReads,
} from "./segment-fixture.ts";

let f: Awaited<ReturnType<typeof fixture>>;
let key: Buffer;
let audit: AuditChain;
beforeEach(async () => {
	f = await fixture();
	key = f.key.derive("audit");
	audit = new AuditChain(key);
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
function seed(count: number): void {
	f.store.write((tx) => {
		for (let index = 0; index < count; index++) audit.append(tx, event());
	});
}
function raw<T>(work: (db: Database.Database) => T): T {
	const dbKey = f.key.derive("db"),
		db = new Database(f.filename, { nativeBinding });
	try {
		db.pragma("cipher='chacha20'");
		db.key(dbKey);
		return work(db);
	} finally {
		dbKey.fill(0);
		db.close();
	}
}
const unlock = (): void => {
	raw((db) =>
		db.exec("DROP TRIGGER IF EXISTS audit_no_update; DROP TRIGGER IF EXISTS audit_no_delete"),
	);
};
const change = (sql: string, bindings: readonly SqlValue[] = []): void => {
	raw((db) => db.prepare(sql).run(...bindings));
};
const sign = ({ mac: _, ...row }: Row): string =>
	createHmac("sha256", key).update("draftyak/audit/v1\n").update(canonicalize(row)).digest("hex");
/** A keyed writer's rewrite: stores the edited rows and tags the last one as the head. */
function resign(edit: (rows: Row[]) => Row[]): void {
	unlock();
	raw((db) => {
		const rows = edit(db.prepare("SELECT * FROM audit_events ORDER BY seq").all() as Row[]);
		db.exec("DELETE FROM audit_events");
		const insert = db.prepare(
			"INSERT INTO audit_events(seq,id,at,action,actor_kind,actor_id,refs,previous,mac) VALUES(?,?,?,?,?,?,?,?,?)",
		);
		for (const row of rows)
			insert.run(
				row.seq,
				row.id,
				row.at,
				row.action,
				row.actor_kind,
				row.actor_id,
				row.refs,
				row.previous,
				row.mac,
			);
		const last = rows.at(-1) as Row;
		db.prepare("UPDATE audit_meta SET audit_seq=?,audit_head=?,audit_tag=? WHERE singleton=1").run(
			last.seq,
			last.mac,
			auditHeadTag(key, last.seq, last.mac),
		);
	});
}
/** Re-signs every row from `from` on, each linked to the chain row before it. */
const relink = (rows: Row[], from: number): Row[] => {
	let previous = "";
	for (const row of rows) {
		if (row.seq >= from) {
			row.previous = previous;
			row.mac = sign(row);
		}
		if (row.seq > 0) previous = row.mac;
	}
	return rows;
};
const segment = (from: number): void => f.store.read((db) => audit.verifySegment(db, from));
const full = (): void => f.store.read((db) => audit.verifyWhole(db));

describe("audit segment verification", () => {
	it("authenticates rows from a start through the tagged head and refuses impossible starts", () => {
		expect(() => segment(1)).toThrow("Audit chain verification failed");
		seed(10);
		for (const from of [1, 5, 10]) segment(from);
		for (const from of [0, -1, 11, 1.5, Number.NaN])
			expect(() => segment(from)).toThrow("Audit chain verification failed");
		audit.destroy();
		expect(() => segment(1)).toThrow("Audit is locked");
	});
	it.each(["fresh call", "same-scope reuse"] as const)(
		"binds the walked rows to a different tag-valid head on a %s",
		(scope) => {
			seed(9);
			const alternate = rolledBackAppend(f.store, audit, event());
			seed(1);
			f.store.write((tx) => {
				const committed = tx.get<AuditHead>(
					"SELECT audit_seq,audit_head,audit_tag FROM audit_meta WHERE singleton=1",
				);
				if (!committed) throw new Error("missing committed head");
				expect(alternate.head.audit_seq).toBe(committed.audit_seq);
				expect(alternate.head.audit_head).not.toBe(committed.audit_head);
				expect(alternate.head.audit_tag).toBe(
					auditHeadTag(key, alternate.head.audit_seq, alternate.head.audit_head),
				);
				if (scope === "same-scope reuse") audit.verifySegment(tx, 3);
				tx.run("UPDATE audit_meta SET audit_seq=?,audit_head=?,audit_tag=? WHERE singleton=1", [
					alternate.head.audit_seq,
					alternate.head.audit_head,
					alternate.head.audit_tag,
				]);
				expect(() => audit.verifySegment(tx, 4)).toThrow("Audit head verification failed");
				tx.run("UPDATE audit_meta SET audit_seq=?,audit_head=?,audit_tag=? WHERE singleton=1", [
					committed.audit_seq,
					committed.audit_head,
					committed.audit_tag,
				]);
			});
			full();
		},
	);
	it("refuses an authentic rolled-back last row under the committed head", () => {
		seed(9);
		const alternate = rolledBackAppend(f.store, audit, event());
		seed(1);
		const committed = f.store.read((db) =>
			db.get<Row>("SELECT * FROM audit_events WHERE seq=?", [alternate.row.seq]),
		);
		if (!committed) throw new Error("missing committed last row");
		expect(alternate.row.previous).toBe(committed.previous);
		expect(alternate.row.mac).not.toBe(committed.mac);
		expect(sign(alternate.row)).toBe(alternate.row.mac);
		unlock();
		change(
			"UPDATE audit_events SET id=?,at=?,action=?,actor_kind=?,actor_id=?,refs=?,previous=?,mac=? WHERE seq=?",
			[
				alternate.row.id,
				alternate.row.at,
				alternate.row.action,
				alternate.row.actor_kind,
				alternate.row.actor_id,
				alternate.row.refs,
				alternate.row.previous,
				alternate.row.mac,
				alternate.row.seq,
			],
		);
		expect(() => segment(3)).toThrow("Audit head verification failed");
	});
	it.each([0, -1, 11, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
		"refuses start %s before reading audit rows even after successful same-scope verification",
		(from) => {
			seed(10);
			const reads = vi.spyOn(Database.prototype, "prepare");
			f.store.read((db) => {
				audit.verifySegment(db, 1);
				reads.mockClear();
				expect(() => audit.verifySegment(db, from)).toThrow("Audit chain verification failed");
				expect(reads.mock.calls.filter(([sql]) => sql.includes("FROM main.audit_events"))).toEqual(
					[],
				);
			});
		},
	);
	it("detects a rewritten row inside the segment and leaves earlier rows to a full verify", () => {
		seed(10);
		unlock();
		change("UPDATE audit_events SET at=at+1 WHERE seq=6");
		for (const from of [1, 3, 6]) expect(() => segment(from)).toThrow("verification failed");
		segment(7);
		expect(full).toThrow("verification failed");
	});
	it("checks the total count against the head, including rows outside the segment", () => {
		seed(10);
		unlock();
		change("DELETE FROM audit_events WHERE seq=2");
		expect(() => segment(5)).toThrow("Audit head verification failed");
		change(
			"INSERT INTO audit_events(seq,id,at,action,actor_kind,actor_id,refs,previous,mac) SELECT 2,?,at,action,actor_kind,actor_id,refs,previous,mac FROM audit_events WHERE seq=3",
			[newId()],
		);
		segment(5);
		change(
			"INSERT INTO audit_events(seq,id,at,action,actor_kind,actor_id,refs,previous,mac) SELECT 11,?,at,action,actor_kind,actor_id,refs,previous,mac FROM audit_events WHERE seq=10",
			[newId()],
		);
		expect(() => segment(5)).toThrow("Audit head verification failed");
	});
	it("refuses a keyed rewrite that skips a sequence number even when every MAC and link agrees", () => {
		seed(10);
		resign((rows) => {
			const kept = rows.filter((row) => row.seq !== 5);
			kept.unshift({ ...(rows[0] as Row), seq: 0, id: newId() });
			return relink(kept, 6);
		});
		expect(() => segment(3)).toThrow("Audit chain verification failed");
		segment(6);
	});
	it("refuses a keyed rewrite whose previous link is wrong even when its own MAC agrees", () => {
		seed(10);
		resign((rows) => {
			const broken = rows.find((row) => row.seq === 5) as Row;
			broken.previous = "ab".repeat(32);
			broken.mac = sign(broken);
			return relink(rows, 6);
		});
		expect(() => segment(3)).toThrow("Audit chain verification failed");
		segment(5);
		expect(() =>
			f.store.read((db) => {
				audit.verifySegment(db, 5);
				audit.verifySegment(db, 3);
			}),
		).toThrow("Audit chain verification failed");
	});
	it("reuses authenticated rows within one live scope and extends them down and to new appends", () => {
		seed(10);
		f.store.read((db) => {
			audit.verifySegment(db, 8);
			audit.verifySegment(db, 3);
			audit.verifySegment(db, 9);
			audit.verifySegment(db, 1);
		});
		f.store.write((tx) => {
			audit.verifySegment(tx, 5);
			audit.append(tx, event());
			audit.append(tx, event());
			audit.verifySegment(tx, 12);
			audit.verifySegment(tx, 2);
		});
		full();
	});
	it("reads only newly appended rows on same-scope reuse of the real store handle", () => {
		const seeded = AUDIT_VERIFY_BATCH_SIZE * 2 + 10;
		seed(seeded);
		const reads: { after: unknown; through: unknown; rows: number }[] = [],
			prepare = Database.prototype.prepare;
		vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
			this: Database.Database,
			sql,
		) {
			const statement = (prepare<unknown[]>).call(this, sql);
			if (sql.includes("FROM main.audit_events WHERE main.audit_events.seq>?")) {
				const all = statement.all;
				statement.all = (...bindings: unknown[]) => {
					const rows = all.apply(statement, bindings);
					reads.push({ after: bindings[0], through: bindings[1], rows: rows.length });
					return rows;
				};
			}
			return statement;
		});
		f.store.write((tx) => {
			expect(readStamp(tx)).toBeDefined();
			audit.verifySegment(tx, 3);
			expect(reads.reduce((sum, read) => sum + read.rows, 0)).toBe(seeded - 3);
			reads.length = 0;
			audit.append(tx, event());
			audit.append(tx, event());
			audit.verifySegment(tx, 3);
			expect(reads).toEqual([{ after: seeded, through: seeded + 2, rows: 2 }]);
			reads.length = 0;
			audit.verifySegment(tx, seeded + 2);
			expect(reads).toEqual([]);
		});
	});
	it("never reuses rows across scopes, after another connection commits, or for other readers", () => {
		seed(10);
		segment(3);
		unlock();
		change("UPDATE audit_events SET at=at+1 WHERE seq=6");
		expect(() => segment(3)).toThrow("Audit chain verification failed");
		change("UPDATE audit_events SET at=at-1 WHERE seq=6");
		segment(3);
		expect(() =>
			f.store.read((db) => {
				audit.verifySegment(db, 3);
				change("UPDATE audit_events SET at=at+1 WHERE seq=6");
				audit.verifySegment(db, 4);
			}),
		).toThrow("Audit chain verification failed");
		change("UPDATE audit_events SET at=at-1 WHERE seq=6");
		let reads = 0;
		f.store.read((db) => {
			const reader: SqlReader = {
				get: (sql, bindings) => db.get(sql, bindings),
				all: <T>(sql: string, bindings?: readonly SqlValue[]): T[] => {
					reads++;
					return db.all<T>(sql, bindings);
				},
			};
			audit.verifySegment(reader, 3);
			const first = reads;
			audit.verifySegment(reader, 3);
			expect(first).toBeGreaterThan(0);
			expect(reads).toBe(first * 2);
		});
	});
	it("authenticates rows appended inside the live scope before reusing earlier ones", () => {
		seed(10);
		expect(() =>
			f.store.write((tx) => {
				audit.verifySegment(tx, 3);
				appendForgedRow(tx, key);
				audit.verifySegment(tx, 4);
			}),
		).toThrow("Audit chain verification failed");
		full();
	});
});

describe("audit scope verification", () => {
	const scope = (): void => f.store.read((db) => audit.verifyScope(db));
	const rows = (last: number): number[] => Array.from({ length: last }, (_, index) => index + 1);
	const stray = (): void =>
		change(
			"INSERT INTO audit_events(seq,id,at,action,actor_kind,actor_id,refs,previous,mac) VALUES(1,?,1,'hub.seed','hub',NULL,'{}','',?)",
			[newId(), "cd".repeat(32)],
		);

	it("reads each row once per live scope and only the last one again in the next scope", () => {
		const seeded = AUDIT_VERIFY_BATCH_SIZE * 2 + 10;
		seed(seeded);
		const reads = watchChainReads();
		f.store.write((tx) => {
			audit.verifyScope(tx);
			expect(reads.splice(0)).toEqual(rows(seeded));
			audit.verifyScope(tx);
			expect(reads).toEqual([]);
			audit.append(tx, event());
			audit.append(tx, event());
			audit.verifyScope(tx);
			expect(reads.splice(0)).toEqual([seeded + 1, seeded + 2]);
			audit.verifyScope(tx);
			expect(reads).toEqual([]);
		});
		scope();
		expect(reads).toEqual([seeded + 2]);
	});
	it("reads only the earlier rows after a narrower segment in the same scope", () => {
		seed(10);
		const reads = watchChainReads();
		f.store.read((db) => {
			audit.verifySegment(db, 8);
			reads.length = 0;
			audit.verifyScope(db);
			expect(reads.splice(0)).toEqual(rows(7));
			audit.verifyScope(db);
			expect(reads).toEqual([]);
		});
	});
	it("accepts an empty chain and then the first row appended to it", () => {
		const reads = watchChainReads();
		f.store.write((tx) => {
			audit.verifyScope(tx);
			expect(reads).toEqual([]);
			audit.append(tx, event());
			audit.verifyScope(tx);
		});
		expect(reads).toEqual([1]);
	});
	it("refuses a stray row under an empty head", () => {
		stray();
		expect(scope).toThrow("Audit head verification failed");
	});
	it.each([0, 10])(
		"reports a destroyed chain of %s rows as locked, also after a pass in the same scope",
		(count) => {
			seed(count);
			f.store.read((db) => {
				audit.verifyScope(db);
				audit.destroy();
				expect(() => audit.verifyScope(db)).toThrow("Audit is locked");
			});
			expect(scope).toThrow("Audit is locked");
		},
	);
	it("refuses a scope that has ended, even one it has checked", () => {
		seed(10);
		let ended: SqlReader | undefined;
		f.store.read((db) => {
			audit.verifyScope(db);
			ended = db;
		});
		expect(() => audit.verifyScope(ended as SqlReader)).toThrow("Audit chain verification failed");
	});
	it("reads the whole chain on every call for a reader the store did not issue", () => {
		seed(10);
		const reads = watchChainReads();
		f.store.read((db) => {
			const reader: SqlReader = {
				get: (sql, bindings) => db.get(sql, bindings),
				all: (sql, bindings) => db.all(sql, bindings),
			};
			for (let call = 0; call < 2; call++) {
				audit.verifyScope(reader);
				expect(reads.splice(0)).toEqual(rows(10));
			}
		});
	});
	it("reads every row again after another connection commits", () => {
		seed(10);
		unlock();
		expect(() =>
			f.store.read((db) => {
				audit.verifyScope(db);
				change("UPDATE audit_events SET at=at+1 WHERE seq=6");
				audit.verifyScope(db);
			}),
		).toThrow("Audit chain verification failed");
		expect(scope).toThrow("Audit chain verification failed");
		change("UPDATE audit_events SET at=at-1 WHERE seq=6");
		scope();
	});
	it("refuses a forged row appended inside the live scope", () => {
		seed(10);
		expect(() =>
			f.store.write((tx) => {
				audit.verifyScope(tx);
				appendForgedRow(tx, key);
				audit.verifyScope(tx);
			}),
		).toThrow("Audit chain verification failed");
		full();
	});
	it("lets no statement of its own scope change a row it has read", () => {
		seed(10);
		f.store.write((tx) => {
			audit.verifyScope(tx);
			for (const sql of [
				"UPDATE audit_events SET at=at+1 WHERE seq=6",
				"UPDATE OR IGNORE audit_events SET at=at+1 WHERE seq=6",
				"DELETE FROM audit_events WHERE seq=6",
				"INSERT OR REPLACE INTO audit_events SELECT seq,id,at+1,action,actor_kind,actor_id,refs,previous,mac FROM audit_events WHERE seq=6",
				"INSERT INTO audit_events SELECT * FROM audit_events WHERE seq=6 ON CONFLICT(seq) DO UPDATE SET at=at+1",
			])
				expect(() => tx.run(sql), sql).toThrow("Audit is append only");
			for (const sql of ["DROP TRIGGER audit_no_update", "PRAGMA recursive_triggers=OFF"])
				expect(() => tx.run(sql), sql).toThrow("reserved to the store");
			audit.verifyWhole(tx);
		});
	});
	it("leaves a row its own scope changed without the triggers to the next full check", () => {
		seed(10);
		unlock();
		f.store.write((tx) => {
			audit.verifyScope(tx);
			tx.run("UPDATE audit_events SET at=at+1 WHERE seq=6");
		});
		scope();
		expect(() => f.store.read((db) => audit.verifyWhole(db))).toThrow(
			"Audit chain verification failed",
		);
		expect(scope).toThrow("Audit chain verification failed");
	});
	it("reuses nothing after a failed full check in the same scope", () => {
		seed(10);
		unlock();
		f.store.write((tx) => {
			audit.verifyScope(tx);
			tx.run("UPDATE audit_events SET at=at+1 WHERE seq=6");
			expect(() => audit.verifyWhole(tx)).toThrow("Audit chain verification failed");
			expect(() => audit.verifyScope(tx)).toThrow("Audit chain verification failed");
		});
	});
	it("does not depend on the chain's replaceable public checks", () => {
		Object.assign(audit, { verify: vi.fn(), verifySegment: vi.fn() });
		unlock();
		stray();
		expect(scope).toThrow("Audit head verification failed");
		change("DELETE FROM audit_events");
		seed(10);
		scope();
		change("UPDATE audit_events SET at=at+1 WHERE seq=6");
		expect(scope).toThrow("Audit chain verification failed");
	});
});
