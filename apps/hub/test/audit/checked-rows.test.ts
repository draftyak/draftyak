import { copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUDIT_FULL_READ_MS, AUDIT_VERIFY_BATCH_SIZE, AuditChain } from "../../src/audit/chain.ts";
import { newId } from "../../src/kernel/ids.ts";
import { bindReadStamp, type ReadStamp, readStamp } from "../../src/store/read-stamp.ts";
import {
	dropStalePages,
	HubStore,
	type SqlReader,
	type SqlTransaction,
	type StoreProof,
	storeProof,
} from "../../src/store/store.ts";
import { fixture, nativeBinding, overwrite } from "../store/helpers.ts";
import {
	type AuditHead,
	type AuditRow,
	appendForgedRow,
	rolledBackAppend,
	settle,
	watchChainReads,
} from "./segment-fixture.ts";

/** What the store sees of its files once this is set: always the first answer. */
const times = vi.hoisted(() => ({ fixed: undefined as Map<unknown, unknown> | undefined }));
vi.mock("node:fs", async (load) => {
	const actual = await load<typeof import("node:fs")>();
	const statSync = (...args: Parameters<typeof actual.statSync>): unknown => {
		if (!times.fixed?.has(args[0])) times.fixed?.set(args[0], actual.statSync(...args));
		return times.fixed ? times.fixed.get(args[0]) : actual.statSync(...args);
	};
	return { ...actual, statSync };
});

const FAILED = "Audit chain verification failed",
	HEAD_FAILED = "Audit head verification failed",
	HOUR = 60 * 60_000;
let f: Awaited<ReturnType<typeof fixture>>;
let key: Buffer;
let audit: AuditChain;
let clock: { mono: number; monotonicMs(): number };
let other: Database.Database | undefined;
beforeEach(async () => {
	f = await fixture();
	settle(f.store);
	key = f.key.derive("audit");
	clock = { mono: 5, monotonicMs: () => clock.mono };
	audit = new AuditChain(key, clock);
});
afterEach(() => {
	vi.restoreAllMocks();
	times.fixed = undefined;
	other?.close();
	other = undefined;
	f.store.close();
	audit.destroy();
	key.fill(0);
	f.key.destroy();
	rmSync(f.dir, { recursive: true, force: true });
});
type Run = (sql: string, bindings?: readonly (string | number | null)[]) => unknown;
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
const check = (): void => f.store.read((db) => audit.verify(db));
const rows = (last: number, first = 1): number[] =>
	Array.from({ length: last - first + 1 }, (_, index) => first + index);
/** After a change by something else: as SQLite has the rows in its memory, and from the disk. */
const twice = (seqs: number[]): number[] => [...seqs, ...seqs];
const undone = new Error("undone");
function undo(work: (tx: SqlTransaction) => void): void {
	expect(() =>
		f.store.write((tx) => {
			work(tx);
			throw undone;
		}),
	).toThrow(undone);
}
function open(file: string): Database.Database {
	const dbKey = f.key.derive("db"),
		db = new Database(file, { nativeBinding });
	db.pragma("cipher='chacha20'");
	db.key(dbKey);
	dbKey.fill(0);
	return db;
}
const storeOf = (filename: string): HubStore =>
	new HubStore({ filename, nativeBinding, masterKey: f.key, migrations: f.migrations });
/** The connection of another program that has the database key. */
function outside(): Database.Database {
	other ??= open(f.filename);
	return other;
}
const TRIGGERS = ["audit_no_update", "audit_no_delete"];
/** Lifts the triggers for one change of another program, and puts them back as they were. */
function edited(work: (run: Run) => void, db = outside()): void {
	const triggers = db.prepare("SELECT sql FROM main.sqlite_schema WHERE type='trigger'").all() as {
		sql: string;
	}[];
	db.transaction(() => {
		for (const name of TRIGGERS) db.exec(`DROP TRIGGER ${name}`);
		work((sql, bindings = []) => db.prepare(sql).run(...bindings));
		for (const { sql } of triggers) db.exec(sql);
	})();
}
function unlock(): void {
	for (const name of TRIGGERS) outside().exec(`DROP TRIGGER ${name}`);
}
/** The file as it would be after the change, with the same schema version. */
function changedFile(change: (run: Run) => void): Buffer {
	f.store.checkpoint();
	const copy = path.join(f.dir, "copy.db");
	copyFileSync(f.filename, copy);
	const db = open(copy),
		schema = db.pragma("schema_version", { simple: true });
	edited(change, db);
	// Lifting the triggers has changed it. SQLite sets it only in this mode.
	db.unsafeMode().pragma(`schema_version = ${schema}`);
	db.close();
	return readFileSync(copy);
}
const COPY =
	"INSERT INTO audit_events SELECT ?,?,at,action,actor_kind,actor_id,refs,previous,mac FROM audit_events WHERE seq=?";
const head = (): AuditHead =>
	f.store.read((db) =>
		db.get<AuditHead>("SELECT audit_seq,audit_head,audit_tag FROM audit_meta"),
	) as AuditHead;
const place = (run: Run, to: AuditHead): unknown =>
	run("UPDATE audit_meta SET audit_seq=?,audit_head=?,audit_tag=?", [
		to.audit_seq,
		to.audit_head,
		to.audit_tag,
	]);
const put = (run: Run, row: AuditRow): unknown =>
	run("INSERT INTO audit_events VALUES(?,?,?,?,?,?,?,?,?)", [
		row.seq,
		row.id,
		row.at,
		row.action,
		row.actor_kind,
		row.actor_id,
		row.refs,
		row.previous,
		row.mac,
	]);
const checks: [string, (db: SqlReader) => void][] = [
	["verify", (db) => audit.verify(db)],
	["verifyScope", (db) => audit.verifyScope(db)],
	["verifySegment", (db) => audit.verifySegment(db, 3)],
	["verifyWhole", (db) => audit.verifyWhole(db)],
];

/** One change each to a log of 12 rows whose first 10 are checked: at row 4, and after row 10. */
const changes: [string, string, (run: Run) => void][] = [
	["a changed row", FAILED, (run) => run("UPDATE audit_events SET at=at+1 WHERE seq=4")],
	["a changed new row", FAILED, (run) => run("UPDATE audit_events SET at=at+1 WHERE seq=11")],
	["a removed row", HEAD_FAILED, (run) => run("DELETE FROM audit_events WHERE seq=4")],
	["a removed new row", HEAD_FAILED, (run) => run("DELETE FROM audit_events WHERE seq=12")],
	["a row before the first", HEAD_FAILED, (run) => run(COPY, [0, newId(), 1])],
	["a row after the last", HEAD_FAILED, (run) => run(COPY, [13, newId(), 12])],
	...([4, 11] as const).map((seq): [string, string, (run: Run) => void] => [
		`rows ${seq} and ${seq + 1} in each other's place`,
		FAILED,
		(run) => {
			run("UPDATE audit_events SET seq=99 WHERE seq=?", [seq]);
			run("UPDATE audit_events SET seq=? WHERE seq=?", [seq, seq + 1]);
			run("UPDATE audit_events SET seq=? WHERE seq=99", [seq + 1]);
		},
	]),
	["a made-up head", HEAD_FAILED, (run) => run("UPDATE audit_meta SET audit_seq=11")],
	["no head", HEAD_FAILED, (run) => run("DELETE FROM audit_meta")],
];

describe("rows of the audit log that a check has read", () => {
	it("are left out of later checks, except the last one", () => {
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
	it("are all read by the first check of a session, a full check and an export", () => {
		seed(10);
		check();
		const reads = watchChainReads(),
			next = new AuditChain(key, clock);
		try {
			f.store.read((db) => next.verify(db));
			expect(reads.splice(0)).toEqual(rows(10));
		} finally {
			next.destroy();
		}
		f.store.read((db) => audit.verifyWhole(db));
		expect(reads.splice(0)).toEqual(rows(10));
		f.store.read((db) => audit.exportVerifiedJsonl(db));
		expect(reads).toEqual(rows(10));
	});
	it.each(checks)("have to follow the row before them: a segment, then %s", (_, call) => {
		seed(4);
		const { row } = rolledBackAppend(f.store, audit, event());
		seed(6);
		edited((run) => {
			run("DELETE FROM audit_events WHERE seq=5");
			put(run, row);
		});
		f.store.read((db) => {
			// Row 5 is authentic, but row 6 follows another one. A segment leaves that to a later check.
			audit.verifySegment(db, 6);
			expect(() => call(db)).toThrow(FAILED);
		});
	});

	describe.each(changes)("find %s", (_, error, change) => {
		beforeEach(() => {
			seed(10);
			check();
			seed(2);
		});
		it("that another program made between two transactions", () => {
			edited(change);
			expect(check).toThrow(error);
			expect(check).toThrow(error);
		});
		it("that another program made between two checks of one read", () => {
			f.store.read((db) => {
				audit.verify(db);
				edited(change);
				expect(() => audit.verify(db)).toThrow(error);
				expect(() => audit.verifyScope(db)).toThrow(error);
			});
		});
		it("that the store's own connection made in the same transaction, without the triggers", () => {
			unlock();
			undo((tx) => {
				audit.verify(tx);
				change((sql, bindings) => tx.run(sql, bindings));
				expect(() => audit.verify(tx)).toThrow(error);
			});
			check();
		});
		it("that the store's own connection made in an earlier transaction, without the triggers", () => {
			unlock();
			check();
			f.store.write((tx) => change((sql, bindings) => tx.run(sql, bindings)));
			expect(check).toThrow(error);
		});
		it("that something wrote into the file past SQLite", () => {
			const bytes = changedFile(change);
			f.store.read((reader) => {
				audit.verify(reader);
				const { owner, dataVersion, schemaVersion } = storeProof(reader) as StoreProof;
				overwrite(f.filename, bytes);
				// Only the times of the file show that it is another.
				expect(storeProof(reader)).toMatchObject({ owner, dataVersion, schemaVersion });
				expect(() => audit.verify(reader)).toThrow(error);
			});
			expect(check).toThrow(error);
		});
	});
});

describe("rows that the store's own connection writes past the log", () => {
	beforeEach(() => {
		seed(10);
		check();
	});
	it.each([
		["a made-up last row", FAILED, (tx: SqlTransaction) => appendForgedRow(tx, key)],
		["a row before the first", HEAD_FAILED, (tx: SqlTransaction) => tx.run(COPY, [0, newId(), 1])],
		["a row after the last", HEAD_FAILED, (tx: SqlTransaction) => tx.run(COPY, [11, newId(), 9])],
		[
			"a made-up head",
			HEAD_FAILED,
			(tx: SqlTransaction) => tx.run("UPDATE audit_meta SET audit_seq=9"),
		],
	] as const)("are found at once: %s", (_, error, write) => {
		undo((tx) => {
			audit.verify(tx);
			write(tx);
			expect(() => audit.verify(tx)).toThrow(error);
		});
		check();
		f.store.write((tx) => void write(tx));
		expect(check).toThrow(error);
	});
	it("can't take the head back to an earlier authentic one", () => {
		const ten = head();
		seed(2);
		check();
		undo((tx) => {
			place((sql, bindings) => tx.run(sql, bindings), ten);
			expect(() => audit.verify(tx)).toThrow(HEAD_FAILED);
		});
		check();
	});
	it("can't put an authentic row of an undone transaction in place of the last one", () => {
		const { row, head: other } = rolledBackAppend(f.store, audit, event());
		seed(1);
		check();
		undo((tx) => {
			place((sql, bindings) => tx.run(sql, bindings), other);
			expect(() => audit.verify(tx)).toThrow(HEAD_FAILED);
		});
		edited((run) => {
			run("DELETE FROM audit_events WHERE seq=11");
			put(run, row);
		});
		expect(check).toThrow(HEAD_FAILED);
	});
});

describe("what a check needs before it leaves rows out", () => {
	it("is a file that no other connection has written to", () => {
		seed(10);
		check();
		const reads = watchChainReads();
		outside().prepare("SELECT COUNT(*) FROM audit_events").get();
		check();
		expect(reads.splice(0)).toEqual([10]);
		outside().exec("INSERT INTO test_rows VALUES('other',1)");
		check();
		expect(reads.splice(0)).toEqual(twice(rows(10)));
		check();
		expect(reads).toEqual([10]);
	});
	it("is a file that stays the same during the check", () => {
		seed(AUDIT_VERIFY_BATCH_SIZE * 2);
		const prepare = Database.prototype.prepare;
		let batches = 0;
		vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
			this: Database.Database,
			sql,
		) {
			if (sql.includes("main.audit_events.seq>?") && ++batches === 2)
				outside().exec("INSERT INTO test_rows VALUES('other',1)");
			return (prepare<unknown[]>).call(this, sql);
		});
		expect(check).toThrow(FAILED);
		expect(batches).toBe(2);
		check();
		expect(batches).toBe(6);
		check();
		expect(batches).toBe(6);
	});
	it("is the schema that it was", () => {
		seed(10);
		check();
		const reads = watchChainReads();
		outside().exec("CREATE INDEX other ON audit_events(action)");
		check();
		expect(reads.splice(0)).toEqual(twice(rows(10)));
	});
	it.each([
		["no trigger against removals", "DROP TRIGGER audit_no_delete"],
		["no trigger against changes", "DROP TRIGGER audit_no_update"],
		[
			"a trigger that does nothing",
			"DROP TRIGGER audit_no_update; CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_events BEGIN SELECT 1; END",
		],
		[
			"a trigger for some rows only",
			"DROP TRIGGER audit_no_update; CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_events WHEN OLD.seq>5 BEGIN\n  SELECT RAISE(ABORT, 'Audit is append only');\nEND",
		],
	])("is the table's own triggers: %s", (_, sql) => {
		seed(10);
		const before = outside()
			.prepare("SELECT name,sql FROM main.sqlite_schema WHERE type='trigger'")
			.all() as { name: string; sql: string }[];
		outside().exec(sql);
		const segment = (): void => f.store.read((db) => audit.verifySegment(db, 8));
		segment();
		const reads = watchChainReads();
		segment();
		expect(reads.splice(0)).toEqual(rows(10, 8));
		f.store.read((db) => {
			audit.verify(db);
			audit.verify(db);
		});
		check();
		expect(reads.splice(0)).toEqual([...rows(10), ...rows(10), ...rows(10)]);
		for (const { name, sql: text } of before)
			outside().exec(`DROP TRIGGER IF EXISTS ${name}; ${text}`);
		check();
		check();
		expect(reads).toEqual([...twice(rows(10)), 10]);
	});
	it("is a file that only the store has written to, even if its bytes are the same", () => {
		seed(10);
		check();
		const reads = watchChainReads();
		overwrite(f.filename, readFileSync(f.filename).subarray(0, 1));
		check();
		expect(reads.splice(0)).toEqual(twice(rows(10)));
		check();
		expect(reads).toEqual([10]);
	});
	it("is a file that nothing else had changed before the store's last write", () => {
		seed(40);
		const bytes = changedFile((run) => run("UPDATE audit_events SET at=at+1 WHERE seq=4"));
		check();
		overwrite(f.filename, bytes);
		seed(1);
		expect(check).toThrow(FAILED);
	});
	it("is a file that only the store's writes have changed: a migration ends that too", async () => {
		seed(10);
		check();
		const reads = watchChainReads();
		writeFileSync(path.join(f.dir, "sql", "0001_more.sql"), "CREATE TABLE more(id TEXT) STRICT;");
		await f.store.migrate("demo");
		check();
		expect(reads.splice(0)).toEqual(twice(rows(10)));
		// This time there is nothing to do.
		await f.store.migrate("demo");
		check();
		expect(reads).toEqual([10]);
	});
	it("is a log file that has only changed through the store", () => {
		f.store.checkpoint();
		seed(10);
		check();
		const wal = readFileSync(`${f.filename}-wal`);
		f.store.read((db) => {
			audit.verify(db);
			// Every page in it, so also those of the rows.
			for (let at = 32 + 24 + 100; at < wal.length; at += 24 + 4096)
				overwrite(`${f.filename}-wal`, Buffer.from([(wal[at] as number) ^ 1]), at);
			expect(() => audit.verify(db)).toThrow("Audit chain verification failed");
		});
	});
	it("is a store of its own: another one of the same log is read as a whole", () => {
		seed(10);
		f.store.checkpoint();
		const stores = ["first", "second"].map((name) => {
			const filename = path.join(f.dir, `${name}.db`);
			copyFileSync(f.filename, filename);
			return storeOf(filename);
		});
		try {
			const reads = watchChainReads(),
				numbers = stores.map((store) => {
					store.read((db) => audit.verify(db));
					expect(reads.splice(0)).toEqual(rows(10));
					store.read((db) => audit.verify(db));
					expect(reads.splice(0)).toEqual([10]);
					const { dataVersion, schemaVersion, foreign } = store.read(storeProof) as StoreProof;
					return { dataVersion, schemaVersion, foreign };
				});
			// Nothing but their owner tells these two apart.
			expect(numbers[0]).toEqual(numbers[1]);
			stores[0]?.read((db) => audit.verify(db));
			expect(reads).toEqual(rows(10));
		} finally {
			for (const store of stores) store.close();
		}
	});
	it("is what SQLite tells too, where the times of the files are too coarse to show a change", async () => {
		seed(10);
		times.fixed = new Map();
		const reads = watchChainReads();
		check();
		check();
		expect(reads.splice(0)).toEqual([...rows(10), 10]);
		outside().exec("INSERT INTO test_rows VALUES('other',1)");
		check();
		check();
		expect(reads.splice(0)).toEqual([...rows(10), 10]);
		writeFileSync(path.join(f.dir, "sql", "0001_more.sql"), "CREATE TABLE more(id TEXT) STRICT;");
		await f.store.migrate("demo");
		check();
		expect(reads).toEqual(rows(10));
	});
	it("is a stamp from the store and not one that a caller made up", () => {
		seed(10);
		check();
		f.store.read((db) => {
			const forged: SqlReader = {
				get: (sql, bindings) => db.get(sql, bindings),
				all: <T>(
					sql: string,
					bindings?: readonly (string | number | bigint | Uint8Array | null)[],
				) =>
					db
						.all<T & { seq?: number; at?: number }>(sql, bindings)
						.map((row) => (row.seq === 4 ? { ...row, at: 1 } : row)),
			};
			const stamp = readStamp(db) as ReadStamp;
			bindReadStamp(forged, () => stamp);
			for (let call = 0; call < 2; call++)
				for (const verify of [audit.verify, audit.verifyScope])
					expect(() => verify.call(audit, forged)).toThrow(FAILED);
			expect(() => audit.verifySegment(forged, 3)).toThrow(FAILED);
		});
	});
	it("doesn't believe a made-up stamp on the store's own reader either", () => {
		seed(10);
		f.store.read((db) => {
			const stamp = readStamp(db) as ReadStamp;
			bindReadStamp(db, () => stamp);
			audit.verify(db);
			edited((run) => run("UPDATE audit_events SET at=at+1 WHERE seq=4"));
			expect(() => audit.verify(db)).toThrow(FAILED);
		});
	});
	it("is a full read less than a day ago, by a clock that nobody can set back", () => {
		seed(10);
		check();
		const reads = watchChainReads();
		for (let hour = 1; hour < 24; hour++) {
			clock.mono += HOUR;
			check();
		}
		expect(reads.splice(0)).toEqual(Array.from({ length: 23 }, () => 10));
		clock.mono += HOUR - 1;
		check();
		expect(reads.splice(0)).toEqual([10]);
		clock.mono += 1;
		check();
		expect(reads.splice(0)).toEqual(rows(10));
		clock.mono += AUDIT_FULL_READ_MS - 1;
		check();
		expect(reads.splice(0)).toEqual([10]);
		for (const mono of [Number.NaN, 4, Number.POSITIVE_INFINITY]) {
			clock.mono = mono;
			check();
			expect(reads.splice(0), String(mono)).toEqual(rows(10));
			clock.mono = AUDIT_FULL_READ_MS * 9;
			check();
			reads.length = 0;
		}
	});
});

describe.each(checks)("a log that doesn't go on from the checked rows, before %s", (_, call) => {
	/** The first check refuses it. Then it counts as it is: every row and the head are authentic. */
	const refused = (db: SqlReader): void => {
		expect(() => call(db)).toThrow(HEAD_FAILED);
		call(db);
	};
	/** The file with one row more than now, and not the one that the store's log gets next. */
	function twinFile(): Buffer {
		f.store.checkpoint();
		const filename = path.join(f.dir, "twin.db");
		copyFileSync(f.filename, filename);
		const twin = storeOf(filename);
		try {
			twin.write((tx) => append(tx, 1));
			twin.checkpoint();
		} finally {
			twin.close();
		}
		return readFileSync(filename);
	}
	it.each(["one transaction", "two transactions"])(
		"is found in %s when the whole file is set back or swapped",
		(where) => {
			seed(10);
			const twin = twinFile(),
				older = readFileSync(f.filename);
			for (const bytes of [twin, older]) {
				seed(1);
				f.store.checkpoint();
				check();
				f.store.read((db) => {
					if (where === "one transaction") audit.verify(db);
					overwrite(f.filename, bytes);
					refused(db);
				});
				check();
			}
		},
	);
	it("is found when the file is swapped between its opening and the first check", () => {
		seed(10);
		const twin = twinFile();
		seed(1);
		f.store.checkpoint();
		f.store.close();
		f.store = storeOf(f.filename);
		overwrite(f.filename, twin);
		f.store.read(refused);
		check();
	});
	it("is found when the file is swapped before a check has read what another connection committed", () => {
		seed(10);
		const twin = twinFile();
		outside().exec("INSERT INTO test_rows VALUES('other',1)");
		seed(1);
		f.store.checkpoint();
		overwrite(f.filename, twin);
		f.store.read(refused);
		check();
	});
	it("is refused for as long as SQLite has parts of two files in its memory", () => {
		seed(10);
		const twin = twinFile();
		seed(1);
		f.store.checkpoint();
		f.store.read((db) => {
			storeProof(db);
			dropStalePages(db);
			db.get("SELECT mac FROM audit_events WHERE seq=11");
			overwrite(f.filename, twin);
			for (let time = 0; time < 3; time++) expect(() => call(db)).toThrow(HEAD_FAILED);
		});
	});
	it("is found when a statement has undone the transaction that the rows were in", () => {
		seed(10);
		expect(() =>
			f.store.write((tx) => {
				append(tx, 2);
				call(tx);
				expect(() =>
					tx.run("INSERT OR ROLLBACK INTO audit_events SELECT * FROM audit_events WHERE seq=1"),
				).toThrow("UNIQUE");
				refused(tx);
			}),
		).toThrow("no transaction is active");
		check();
	});
	it("is found when the store's own connection puts an authentic other row in the last place", () => {
		seed(10);
		const { row, head: other } = rolledBackAppend(f.store, audit, event());
		seed(1);
		unlock();
		undo((tx) => {
			call(tx);
			tx.run("DELETE FROM audit_events WHERE seq=11");
			put((sql, bindings) => tx.run(sql, bindings), row);
			place((sql, bindings) => tx.run(sql, bindings), other);
			refused(tx);
		});
		check();
	});
	it("counts as it is when another connection has committed it", () => {
		seed(10);
		const { row, head: other } = rolledBackAppend(f.store, audit, event());
		seed(1);
		check();
		edited((run) => {
			run("DELETE FROM audit_events WHERE seq=11");
			put(run, row);
			place(run, other);
		});
		f.store.read(call);
		check();
	});
});

describe("checks around a transaction that is undone", () => {
	it("keep the rows that were checked and committed before it", () => {
		seed(10);
		check();
		const reads = watchChainReads();
		undo((tx) => {
			append(tx, 3);
			audit.verify(tx);
		});
		expect(reads.splice(0)).toEqual([10, 11, 12, 13]);
		seed(3);
		check();
		expect(reads.splice(0)).toEqual([10, 11, 12, 13]);
		check();
		expect(reads).toEqual([13]);
	});
	it("keep nothing of a first check in it", () => {
		seed(10);
		const reads = watchChainReads();
		undo((tx) => audit.verify(tx));
		reads.length = 0;
		check();
		expect(reads).toEqual(rows(10));
	});
});

describe("after a failure", () => {
	it.each([
		["check", () => check()],
		["segment check", () => f.store.read((db) => audit.verifySegment(db, 3))],
		["full check", () => f.store.read((db) => audit.verifyWhole(db))],
		["export", () => f.store.read((db) => audit.exportVerifiedJsonl(db))],
	])("of a %s, the next check reads every row", (_, fail) => {
		seed(10);
		check();
		const ten = head();
		f.store.write((tx) => void tx.run("UPDATE audit_meta SET audit_seq=9"));
		expect(fail).toThrow();
		f.store.write((tx) => void place((sql, bindings) => tx.run(sql, bindings), ten));
		const reads = watchChainReads();
		check();
		expect(reads.splice(0)).toEqual(rows(10));
		check();
		expect(reads).toEqual([10]);
	});
	it("isn't caused by a reader that the store did not issue", () => {
		seed(10);
		check();
		const stop = (): never => {
			throw new Error("stop");
		};
		expect(() => audit.verify({ get: stop, all: stop })).toThrow(FAILED);
		const reads = watchChainReads();
		check();
		expect(reads).toEqual([10]);
	});
	it("a destroyed key locks every check, whatever is checked already", () => {
		seed(10);
		const locked = (db: SqlReader): void => {
			for (const verify of [
				() => audit.verify(db),
				() => audit.verifyScope(db),
				() => audit.verifySegment(db, 3),
				() => audit.verifyWhole(db),
			])
				expect(verify).toThrow("Audit is locked");
		};
		f.store.read((db) => {
			audit.verify(db);
			audit.destroy();
			locked(db);
		});
		f.store.read(locked);
	});
});
