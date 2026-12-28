import { createHmac, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import type { AuditEvent } from "@draftyak/protocol/entities/audit";
import { canonicalize } from "@draftyak/protocol/jcs";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuditChain, type AuditPage } from "../../src/audit/chain.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { SqlReader, SqlValue } from "../../src/store/store.ts";
import { fixture, nativeBinding } from "../store/helpers.ts";
import { type AuditRow, rolledBackAppend } from "./segment-fixture.ts";

const REFUSED = /^Audit (?:chain|head) verification failed$/;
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

const event = (at = 1): AuditEvent => ({
	id: newId(),
	at,
	action: "device.claimed",
	actor: at % 2 === 0 ? { kind: "hub", id: null } : { kind: "device", id: newId() },
	refs: { device: newId() },
});
/** Appends events and returns them as pages show them, newest first. */
function seed(count: number): AuditEvent[] {
	const events = Array.from({ length: count }, (_, index) => event(index + 1));
	f.store.write((tx) => {
		for (const one of events) audit.append(tx, one);
	});
	return events.reverse();
}
const page = (beforeId: string | null = null): AuditPage | undefined =>
	f.store.read((db) => audit.page(db, beforeId));
/** The id of the event at a place in the chain, counted from 1. */
function idAt(events: readonly AuditEvent[], seq: number): string {
	const found = events.at(-seq);
	if (!found) throw new Error("DYTEST missing event");
	return found.id;
}

/** Another connection to the same database file. */
function connection<T>(work: (db: Database.Database) => T): T {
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
/** Changes one stored row past the triggers that keep the log append-only. */
function change(sql: string, ...bindings: SqlValue[]): void {
	connection((db) => {
		db.exec("DROP TRIGGER IF EXISTS audit_no_update; DROP TRIGGER IF EXISTS audit_no_delete");
		expect(db.prepare(sql).run(...bindings).changes).toBe(1);
	});
}
const store = (row: AuditRow): void =>
	change(
		"INSERT INTO audit_events VALUES(?,?,?,?,?,?,?,?,?)",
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
/** Trades the log's id index for one with the entries that a query names. */
function damageIndex(entries: string): void {
	connection((db) => {
		db.unsafeMode(true);
		db.exec(
			`CREATE TABLE copy(seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE) STRICT; INSERT INTO copy(seq,id) ${entries}`,
		);
		const rootOf = db
			.prepare("SELECT rootpage FROM sqlite_schema WHERE type='index' AND tbl_name=?")
			.pluck();
		const [log, copy] = [rootOf.get("audit_events"), rootOf.get("copy")];
		db.pragma("writable_schema=ON");
		const move = db.prepare(
			"UPDATE sqlite_schema SET rootpage=? WHERE type='index' AND tbl_name=?",
		);
		expect(move.run(copy, "audit_events").changes).toBe(1);
		expect(move.run(log, "copy").changes).toBe(1);
	});
}

describe("audit pages", () => {
	it.each<[number, number[]]>([
		[0, [0]],
		[1, [1]],
		[50, [50]],
		[51, [50, 1]],
		[100, [50, 50]],
		[1000, Array(20).fill(50)],
	])("show %i events once each, newest first", (count, sizes) => {
		const events = seed(count);
		const shown: AuditPage[] = [];
		for (let next: string | null | undefined = null; next !== undefined; ) {
			const one = page(next);
			if (!one) throw new Error("DYTEST page refused its own position");
			shown.push(one);
			next = one.nextId ?? undefined;
		}
		expect(shown.map((one) => one.events.length)).toEqual(sizes);
		expect(shown.flatMap((one) => one.events)).toEqual(events);
		for (const one of shown.slice(0, -1)) expect(one.nextId).toBe(one.events.at(-1)?.id);
	});

	it("continue at the same event while the log grows", () => {
		const events = seed(60);
		const first = page();
		seed(70);
		expect(first?.nextId).toBe(idAt(events, 11));
		expect(page(first?.nextId)).toEqual({ events: events.slice(50), nextId: null });
		expect(page(idAt(events, 1))).toEqual({ events: [], nextId: null });
	});

	it("have no position for an id that is not an event's", () => {
		const [newest] = seed(2);
		if (!newest) throw new Error("DYTEST missing event");
		for (const id of [newId(), newest.refs.device ?? "", newest.id.toLowerCase(), ""])
			expect(page(id), id).toBeUndefined();
	});

	it("read only the rows they show and one on each side", () => {
		const events = seed(400);
		const seen: unknown[] = [];
		const counted = f.store.read((db) => {
			const reader: SqlReader = {
				get<T>(sql: string, bindings?: readonly SqlValue[]) {
					const row = db.get<T & { mac?: string; seq?: number }>(sql, bindings);
					if (row?.mac !== undefined) seen.push(row.seq);
					return row;
				},
				all<T>(sql: string, bindings?: readonly SqlValue[]) {
					const rows = db.all<T & { seq?: number }>(sql, bindings);
					seen.push(...rows.map(({ seq }) => seq));
					return rows;
				},
			};
			return audit.page(reader, idAt(events, 201));
		});
		expect(counted?.events).toEqual(events.slice(200, 250));
		expect(new Set(seen)).toEqual(new Set(Array.from({ length: 52 }, (_, index) => 150 + index)));
		expect(seen).toHaveLength(52);
	});

	it("count the whole log once while the store can tell that nothing was written", () => {
		seed(60);
		const prepared = vi.spyOn(Database.prototype, "prepare");
		expect(page()?.events).toHaveLength(50);
		expect(prepared.mock.calls.filter(([sql]) => sql.includes("COUNT(*)"))).toHaveLength(1);
	});
});

describe("audit pages of a changed log", () => {
	it.each([
		["time", "at=at+1"],
		["action", "action='device.revoked'"],
		["actor kind", "actor_kind='cli'"],
		["actor", "actor_id=NULL"],
		["references", "refs='{}'"],
		["reference text", "refs=refs||' '"],
		["id", "id='01ARZ3NDEKTSV4RRFFQ69G5FAV'"],
		["link", `previous='${"ab".repeat(32)}'`],
		["code", `mac='${"ab".repeat(32)}'`],
	])("refuse a row with a rewritten %s", (_name, assignment) => {
		const events = seed(110);
		change(`UPDATE audit_events SET ${assignment} WHERE seq=81`);
		expect(() => page()).toThrow(REFUSED);
		// A page without that row still answers; verify covers the whole log.
		expect(page(idAt(events, 61))?.events).toEqual(events.slice(50, 100));
		expect(() => f.store.read((db) => audit.verify(db))).toThrow(REFUSED);
	});

	it.each([
		["newest event", 110],
		["oldest event", 61],
		["event below", 60],
	])("refuse a rewritten row at the %s", (_name, seq) => {
		seed(110);
		change("UPDATE audit_events SET at=at+1 WHERE seq=?", seq);
		expect(() => page()).toThrow(REFUSED);
	});

	it("refuse a rewritten row at their position", () => {
		const events = seed(110);
		change("UPDATE audit_events SET at=at+1 WHERE seq=61");
		expect(() => page(idAt(events, 61))).toThrow(REFUSED);
	});

	it("refuse a position that a damaged index puts at another event", () => {
		const events = seed(110);
		damageIndex(
			"SELECT CASE seq WHEN 61 THEN 90 WHEN 90 THEN 61 ELSE seq END,id FROM audit_events",
		);
		for (const seq of [61, 90]) expect(() => page(idAt(events, seq))).toThrow(REFUSED);
		expect(page(idAt(events, 91))?.events).toEqual(events.slice(20, 70));
	});

	it("refuse a missing row, wherever it was, instead of showing fewer", () => {
		const events = seed(110);
		change("DELETE FROM audit_events WHERE seq=5");
		for (const beforeId of [null, idAt(events, 61), idAt(events, 5)])
			expect(() => page(beforeId)).toThrow(REFUSED);
	});

	it("leave a missing row to its own page and to verify when the index still has it", () => {
		const events = seed(110),
			gone = idAt(events, 5);
		change("DELETE FROM audit_events WHERE seq=5");
		damageIndex(`SELECT seq,id FROM audit_events UNION ALL SELECT 5,'${gone}'`);
		expect(page()?.events).toEqual(events.slice(0, 50));
		for (const beforeId of [idAt(events, 11), gone]) expect(() => page(beforeId)).toThrow(REFUSED);
		expect(() => f.store.read((db) => audit.verify(db))).toThrow(REFUSED);
	});

	it.each([
		["past the head", (row: AuditRow) => row],
		["before the first", (row: AuditRow) => ({ ...row, seq: 0 })],
	])("refuse a missing row when a surplus one %s makes up the number", (_name, place) => {
		const events = seed(110);
		const { row } = rolledBackAppend(f.store, audit, event());
		change("DELETE FROM audit_events WHERE seq=5");
		store(place(row));
		for (const beforeId of [null, idAt(events, 61), row.id])
			expect(() => page(beforeId)).toThrow(REFUSED);
	});

	it("refuse a copied row in the place of a missing one", () => {
		seed(110);
		change("DELETE FROM audit_events WHERE seq=81");
		change(
			"INSERT INTO audit_events SELECT 81,?,at,action,actor_kind,actor_id,refs,previous,mac FROM audit_events WHERE seq=80",
			newId(),
		);
		expect(() => page()).toThrow(REFUSED);
	});

	it.each([
		["newest event", 0],
		["oldest event", 49],
		["event below", 50],
	])("refuse the row of an append that was rolled back as the %s", (_name, later) => {
		seed(60);
		const { row } = rolledBackAppend(f.store, audit, event());
		seed(1 + later);
		change("DELETE FROM audit_events WHERE seq=?", row.seq);
		store(row);
		expect(() => page()).toThrow(REFUSED);
	});

	it("refuse rows that the event after them does not follow", () => {
		const events = seed(110);
		const before = f.store.read((db) =>
			db.get<AuditRow>("SELECT * FROM audit_events WHERE seq=60"),
		);
		if (!before) throw new Error("DYTEST missing row");
		const { mac: _, ...row } = { ...before, at: before.at + 1 };
		const signed = createHmac("sha256", key)
			.update("draftyak/audit/v1\n")
			.update(canonicalize(row))
			.digest("hex");
		change("UPDATE audit_events SET at=?,mac=? WHERE seq=60", row.at, signed);
		expect(() => page(idAt(events, 61))).toThrow(REFUSED);
	});

	it("refuse a head that was moved and another hub's key", () => {
		seed(3);
		const other = new AuditChain(randomBytes(32));
		expect(() => f.store.read((db) => other.page(db, null))).toThrow(REFUSED);
		other.destroy();
		change("UPDATE audit_meta SET audit_seq=2");
		expect(() => page()).toThrow(REFUSED);
	});

	it("refuse a log that another connection changes while they read it", () => {
		const events = seed(3);
		const prepare = Database.prototype.prepare;
		let commits = 0;
		vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
			this: Database.Database,
			sql,
		) {
			if (commits === 0 && sql.includes("main.audit_events.seq>?")) {
				commits++;
				connection((db) => db.exec("INSERT INTO test_rows(id,created_at) VALUES('DYTEST',1)"));
			}
			return (prepare<unknown[]>).call(this, sql);
		});
		expect(() => page()).toThrow(REFUSED);
		expect(commits).toBe(1);
		expect(page()).toEqual({ events, nextId: null });
	});

	it.each([
		["head", "UPDATE audit_meta SET audit_seq=59"],
		["number of rows", "DELETE FROM audit_events WHERE seq=1"],
	])("refuse a %s that changes once their rows are read", (_name, sql) => {
		seed(60);
		let reads = 0;
		const pageOfChangingLog = () =>
			f.store.read((db) => {
				const reader: SqlReader = {
					get: db.get.bind(db),
					all<T>(query: string, bindings?: readonly SqlValue[]) {
						const rows = db.all<T>(query, bindings);
						if (reads++ === 0) change(sql);
						return rows;
					},
				};
				return audit.page(reader, null);
			});
		expect(pageOfChangingLog).toThrow(REFUSED);
		expect(reads).toBe(1);
	});

	it("end the reuse of what their scope had checked", () => {
		seed(10);
		connection((db) => db.exec("DROP TRIGGER audit_no_update"));
		f.store.write((tx) => {
			audit.verifyScope(tx);
			tx.run("UPDATE audit_events SET at=at+1 WHERE seq=6");
			expect(() => audit.page(tx, null)).toThrow(REFUSED);
			expect(() => audit.verifyScope(tx)).toThrow(REFUSED);
		});
	});

	it("end with the hub's key", () => {
		seed(1);
		audit.destroy();
		expect(() => page()).toThrow("Audit is locked");
	});
});
