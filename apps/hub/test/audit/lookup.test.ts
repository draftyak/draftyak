import { rmSync } from "node:fs";
import { canonicalize } from "@draftyak/protocol/jcs";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUDIT_LOOKUP_MAX_PLACES, AUDIT_STEP_ROWS, AuditChain } from "../../src/audit/chain.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { SqlReader, SqlTransaction } from "../../src/store/store.ts";
import { fixture, nativeBinding } from "../store/helpers.ts";
import { type AuditHead, watchChainReads } from "./segment-fixture.ts";

let f: Awaited<ReturnType<typeof fixture>>;
let audit: AuditChain;
beforeEach(async () => {
	f = await fixture();
	const key = f.key.derive("audit");
	audit = new AuditChain(key);
	key.fill(0);
});
afterEach(() => {
	vi.restoreAllMocks();
	f.store.close();
	audit.destroy();
	f.key.destroy();
	rmSync(f.dir, { recursive: true, force: true });
});
type Refs = Record<string, string>;
const append = (tx: SqlTransaction, refs: Refs, action = "item.changed"): void =>
	audit.append(tx, { id: newId(), at: 1, action, actor: { kind: "hub", id: null }, refs });
const log = (...rows: Refs[]): void =>
	f.store.write((tx) => {
		for (const refs of rows) append(tx, refs);
	});
const check = (): void => f.store.read((db) => audit.verify(db));
const other = (): Refs => ({ device: newId() });
const LATEST =
	"SELECT seq FROM main.audit_events NOT INDEXED WHERE refs=? AND action IN ('item.changed','item.ended') ORDER BY seq DESC LIMIT 1";
/** The forms in which the hub asks the log about an id. */
const queries: ((id: string, pair: string) => [string, string[]])[] = [
	(id) => [LATEST, [canonicalize({ item: id })]],
	(id, pair) => [LATEST.replace(" NOT INDEXED", ""), [canonicalize({ item: id, list: pair })]],
	(id) => [
		"SELECT 1 FROM main.audit_events WHERE action LIKE 'item.%' AND json_extract(refs,'$.item')=? LIMIT 1",
		[id],
	],
	(id) => [
		"SELECT seq,refs,action=? AS fits FROM main.audit_events WHERE json_extract(refs,'$.list')=? OR json_extract(refs,'$.item')=? ORDER BY seq",
		["item.ended", id, id],
	],
];
/** Every query gives through the look-up what it gives on the whole log. */
function same(db: SqlReader, ids: readonly string[]): void {
	for (const id of ids)
		for (const query of queries) {
			const [sql, bindings] = query(id, ids[0] as string),
				rows = audit.lookup(db, id);
			expect(rows.all(sql, bindings), sql).toEqual(db.all(sql, bindings));
			expect(rows.get(sql, bindings), sql).toEqual(db.get(sql, bindings));
		}
}
/** The queries with this text that run until the mocks are restored. */
function queriesWith(part: string): string[] {
	const seen: string[] = [],
		prepare = Database.prototype.prepare;
	vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
		this: Database.Database,
		sql,
	) {
		if (sql.includes(part)) seen.push(sql);
		return (prepare<unknown[]>).call(this, sql);
	});
	return seen;
}
/** The plans of the queries on the log that run until the mocks are restored. */
function plans(): string[] {
	const seen: string[] = [],
		prepare = Database.prototype.prepare;
	vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
		this: Database.Database,
		sql,
	) {
		if (sql.includes("json_extract") || sql.includes("refs=?"))
			for (const { detail } of (prepare<unknown[]>)
				.call(this, `EXPLAIN QUERY PLAN ${sql}`)
				.all(...Array.from({ length: sql.split("?").length - 1 }, () => "")) as {
				detail: string;
			}[])
				seen.push(detail);
		return (prepare<unknown[]>).call(this, sql);
	});
	return seen;
}

describe("look-ups of one id in the audit log", () => {
	it("give what the whole log gives, whatever is checked and written before", () => {
		const list = newId(),
			ids = [list, ...Array.from({ length: 6 }, () => newId())],
			some = (index: number): Refs =>
				index % 5 === 0
					? { item: ids[index % 7] as string }
					: index % 5 === 1
						? { item: ids[index % 7] as string, list }
						: index % 5 === 2
							? { list: ids[index % 7] as string, twin: ids[index % 7] as string }
							: other();
		log(...Array.from({ length: 60 }, (_, index) => some(index)));
		const unknown = [...ids, newId()];
		f.store.read((db) => {
			same(db, unknown);
			audit.verify(db);
			same(db, unknown);
		});
		f.store.write((tx) => {
			same(tx, unknown);
			append(tx, some(1), "item.ended");
			same(tx, unknown);
			audit.verify(tx);
			append(tx, some(5));
			same(tx, unknown);
		});
		expect(() =>
			f.store.write((tx) => {
				for (let index = 0; index < 20; index++) append(tx, some(index * 3));
				audit.verify(tx);
				same(tx, unknown);
				throw new Error("undone");
			}),
		).toThrow("undone");
		f.store.read((db) => same(db, unknown));
		log(...Array.from({ length: 20 }, (_, index) => some(index * 4)));
		f.store.read((db) => {
			same(db, unknown);
			audit.verify(db);
			same(db, unknown);
		});
	});
	it("read only the rows that name the id, without any index", () => {
		const db = new Database(f.filename, { nativeBinding }),
			dbKey = f.key.derive("db");
		db.pragma("cipher='chacha20'");
		db.key(dbKey);
		dbKey.fill(0);
		db.exec("CREATE INDEX by_refs ON audit_events(refs)");
		db.exec("CREATE INDEX by_item ON audit_events(json_extract(refs,'$.item'))");
		db.close();
		const id = newId();
		log(other(), { item: id }, other(), { item: id }, other());
		check();
		const seen = plans();
		f.store.read((reader) => {
			const rows = audit.lookup(reader, id);
			expect(rows.get(LATEST, [canonicalize({ item: id })])).toEqual({ seq: 4 });
			for (const query of queries) rows.all(...query(id, id));
			audit.lookup(reader, newId()).all(...(queries[0] as (typeof queries)[0])(id, id));
		});
		expect(new Set(seen)).toEqual(
			new Set(["SEARCH main.audit_events USING INTEGER PRIMARY KEY (rowid=?)"]),
		);
	});
	it("go by the rows that a full read in steps has read", () => {
		const id = newId();
		f.store.write((tx) => {
			for (let index = 0; index < AUDIT_STEP_ROWS + 10; index++)
				append(tx, [5, AUDIT_STEP_ROWS + 5].includes(index) ? { item: id } : other());
		});
		const steps = [1, 2].map(() => f.store.read((db) => audit.verifyStep(db)));
		expect(steps.map(({ more }) => more)).toEqual([true, false]);
		f.store.read((db) => same(db, [id, newId()]));
		const seen = plans();
		f.store.read((db) => audit.lookup(db, id).get(LATEST, [canonicalize({ item: id })]));
		expect(seen).toEqual(["SEARCH main.audit_events USING INTEGER PRIMARY KEY (rowid=?)"]);
	});
	it("read the whole log before a check, and after another connection's commit", () => {
		const id = newId();
		log({ item: id }, other());
		const seen = plans();
		f.store.read((db) => audit.lookup(db, id).get(LATEST, [canonicalize({ item: id })]));
		expect(seen.splice(0)).toEqual(["SCAN main.audit_events"]);
		check();
		f.store.read((db) => audit.lookup(db, id).get(LATEST, [canonicalize({ item: id })]));
		expect(seen.splice(0)).not.toContain("SCAN main.audit_events");
		const db = new Database(f.filename, { nativeBinding }),
			dbKey = f.key.derive("db");
		db.pragma("cipher='chacha20'");
		db.key(dbKey);
		dbKey.fill(0);
		db.exec("INSERT INTO test_rows VALUES('other',1)");
		db.close();
		seen.length = 0;
		f.store.read((reader) => audit.lookup(reader, id).get(LATEST, [canonicalize({ item: id })]));
		expect(seen).toEqual(["SCAN main.audit_events"]);
	});
	it("read the whole log while no trigger keeps the rows from being changed", () => {
		const id = newId(),
			db = new Database(f.filename, { nativeBinding }),
			dbKey = f.key.derive("db");
		db.pragma("cipher='chacha20'");
		db.key(dbKey);
		dbKey.fill(0);
		db.exec("DROP TRIGGER audit_no_update");
		db.close();
		log(other(), other());
		check();
		expect(() =>
			f.store.write((tx) => {
				audit.verify(tx);
				tx.run("UPDATE audit_events SET refs=? WHERE seq=1", [canonicalize({ item: id })]);
				expect(audit.lookup(tx, id).get(LATEST, [canonicalize({ item: id })])).toEqual({ seq: 1 });
				throw new Error("undone");
			}),
		).toThrow("undone");
	});
	it("read no place because of a row that was undone", () => {
		const id = newId();
		log({ item: id });
		check();
		expect(() =>
			f.store.write((tx) => {
				append(tx, { item: id });
				audit.verify(tx);
				throw new Error("undone");
			}),
		).toThrow("undone");
		log(other());
		check();
		const texts = queriesWith("refs=?");
		f.store.read((db) => audit.lookup(db, id).get(LATEST, [canonicalize({ item: id })]));
		expect(texts).toEqual([expect.stringContaining("WHERE seq IN (1))")]);
	});
	it("read no checked row with another action once they are told which ones count", () => {
		const id = newId(),
			bindings = [canonicalize({ item: id })];
		f.store.write((tx) => {
			for (const action of ["ended", "renewed", "renewed", "changed", "renewed"])
				append(tx, { item: id }, `item.${action}`);
		});
		check();
		const texts = queriesWith("seq IN (");
		f.store.write((tx) => {
			const rows = audit.lookup(tx, id, ["item.changed", "item.ended"]);
			expect(rows.get(LATEST, bindings)).toEqual({ seq: 4 });
			expect(audit.lookup(tx, id, ["item.ended"]).get(LATEST, bindings)).toEqual({ seq: 1 });
			// Nobody has checked yet what this one says.
			append(tx, { item: id }, "item.renewed");
			expect(rows.get(LATEST, bindings)).toEqual({ seq: 4 });
		});
		const places = texts.map((sql) => /seq IN \(([\d,]+)\)/.exec(sql)?.[1]);
		expect(places).toEqual(["1,4", "1,4", "1", "1", "1,4", "1,4,6"]);
	});
	it("read the whole log while only its last part is checked, and miss no row of it later", () => {
		const ids = Array.from({ length: 6 }, () => newId()),
			latest = (db: SqlReader, id: string) =>
				audit.lookup(db, id).get(LATEST, [canonicalize({ item: id })]);
		log(...ids.map((item) => ({ item })));
		const seen = plans();
		f.store.read((db) => {
			audit.verifySegment(db, 3);
			for (const [index, id] of ids.entries()) expect(latest(db, id)).toEqual({ seq: index + 1 });
			expect(new Set(seen.splice(0))).toEqual(new Set(["SCAN main.audit_events"]));
			audit.verify(db);
			for (const [index, id] of ids.entries()) expect(latest(db, id)).toEqual({ seq: index + 1 });
			expect(seen).not.toContain("SCAN main.audit_events");
		});
	});
	it("go by the rows of an id that most of the log names, however many there are", () => {
		const id = newId(),
			many = AUDIT_LOOKUP_MAX_PLACES + 1;
		log(...Array.from({ length: many }, () => ({ item: id })), other());
		check();
		f.store.read((db) => same(db, [id, newId()]));
		const seen = plans();
		f.store.read((db) => {
			expect(audit.lookup(db, id).get(LATEST, [canonicalize({ item: id })])).toEqual({ seq: many });
		});
		expect(seen).toEqual(["SEARCH main.audit_events USING INTEGER PRIMARY KEY (rowid=?)"]);
	});
	it("read the whole log while too many rows are unread, and for a reader of the caller's own", () => {
		const id = newId(),
			bindings = [canonicalize({ item: id })],
			scan = ["SCAN main.audit_events"];
		log({ item: id });
		check();
		const seen = plans();
		f.store.write((tx) => {
			for (let row = 0; row < AUDIT_LOOKUP_MAX_PLACES; row++) append(tx, other());
			expect(audit.lookup(tx, id).get(LATEST, bindings)).toEqual({ seq: 1 });
			expect(seen.splice(0)).not.toEqual(scan);
			append(tx, { item: id });
			expect(audit.lookup(tx, id).get(LATEST, bindings)).toEqual({
				seq: AUDIT_LOOKUP_MAX_PLACES + 2,
			});
			expect(seen.splice(0)).toEqual(scan);
		});
		f.store.read((db) => {
			const own: SqlReader = {
				get: (sql, values) => db.get(sql, values),
				all: (sql, values) => db.all(sql, values),
			};
			audit.lookup(own, newId()).get(LATEST, bindings);
			expect(seen).toEqual(scan);
		});
	});
	it("still find a row that was written past the log, wherever it is", () => {
		const id = newId();
		log({ item: id }, other());
		check();
		expect(() =>
			f.store.write((tx) => {
				audit.verify(tx);
				for (const seq of [0, -7, 9]) {
					tx.run("INSERT INTO audit_events VALUES(?,?,1,'item.changed','hub',NULL,?,'',?)", [
						seq,
						newId(),
						canonicalize({ item: id }),
						"ab".repeat(32),
					]);
					same(tx, [id, newId()]);
				}
				throw new Error("undone");
			}),
		).toThrow("undone");
	});
	it("leave other queries as they are", () => {
		log(other());
		check();
		f.store.read((db) => {
			const rows = audit.lookup(db, newId());
			expect(rows.get<AuditHead>("SELECT audit_seq FROM main.audit_meta")).toEqual({
				audit_seq: 1,
			});
			expect(rows.get("SELECT COUNT(*) AS n FROM main.audit_events")).toEqual({ n: 1 });
			expect(rows.all("SELECT id FROM main.test_rows WHERE id=?", ["none"])).toEqual([]);
		});
	});
	it("make the next check read every row when one of them fails", () => {
		log(other(), other());
		check();
		const reads = watchChainReads();
		f.store.read((db) => {
			expect(() =>
				audit.lookup(db, newId()).get("SELECT absent FROM main.audit_events WHERE refs=?", [""]),
			).toThrow("no such column");
			audit.verify(db);
		});
		expect(reads).toEqual([1, 2]);
	});
});
