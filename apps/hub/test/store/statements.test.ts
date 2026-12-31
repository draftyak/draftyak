import { randomBytes } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { canonicalize } from "@draftyak/protocol/jcs";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuditChain } from "../../src/audit/chain.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { rotateDatabaseFile } from "../../src/store/rotation.ts";
import { MAX_KEPT_STATEMENTS } from "../../src/store/statements.ts";
import {
	HubStore,
	type SqlReader,
	type SqlTransaction,
	type SqlValue,
	storeProof,
	unkept,
} from "../../src/store/store.ts";
import { fixture, nativeBinding } from "./helpers.ts";

const library = await vi.hoisted(async () =>
	(await import("./library-statements.ts")).watchLibrary(),
);

const INSERT = "INSERT INTO main.test_rows(id,created_at) VALUES(?,?)";
const ROW = "SELECT created_at FROM main.test_rows WHERE id=?";
const ROWS = "SELECT * FROM main.test_rows ORDER BY id";

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
	f = await fixture();
	library.made.length = 0;
	library.pragmas.length = 0;
});
afterEach(() => {
	vi.restoreAllMocks();
	f.store.close();
	f.key.destroy();
	rmSync(f.dir, { recursive: true, force: true });
});
const made = (sql: string) => library.made.filter((entry) => entry.sql === sql);
const insert = (id: string, at: number, store = f.store): unknown =>
	store.write((tx) => tx.run(INSERT, [id, at]));
const ids = (store = f.store): string[] =>
	store.read((db) => db.all<{ id: string }>(ROWS).map(({ id }) => id));
const open = (masterKey: MasterKey): HubStore =>
	new HubStore({ filename: f.filename, nativeBinding, masterKey, migrations: f.migrations });
function outside(sql: string): void {
	const key = f.key.derive("db"),
		db = new Database(f.filename, { nativeBinding });
	try {
		db.pragma("cipher='chacha20'");
		db.key(key);
		db.exec(sql);
	} finally {
		key.fill(0);
		db.close();
	}
}

describe("the statements that the store keeps", () => {
	it("are prepared once for each text, however many reads and writes use it", () => {
		for (let n = 0; n < 50; n++) {
			insert(`row-${n}`, n);
			expect(() =>
				f.store.write((tx) => {
					tx.run(INSERT, ["undone", n]);
					throw new Error("undone");
				}),
			).toThrow("undone");
			f.store.read((db) => {
				expect(storeProof(db)?.totalChanges).toBeGreaterThan(n);
				expect(db.get(ROW, [`row-${n}`])).toEqual({ created_at: n });
				expect(db.get(ROW, ["undone"])).toBeUndefined();
				expect(db.all(ROWS)).toHaveLength(n + 1);
			});
		}
		const texts = library.made.map(({ sql }) => sql);
		expect(texts).toEqual([...new Set(texts)]);
		expect(made(ROW)[0]?.uses).toBe(100);
		expect(library.pragmas).toEqual([]);
	});

	it("are used only after every check, in the order that a new text goes through", () => {
		const REFUSED = "PRAGMA query_only=OFF";
		insert("kept", 1);
		expect(ids()).toEqual(["kept"]);
		const kept = [...library.made],
			before = kept.map(({ uses }) => uses),
			ended: SqlTransaction[] = [];
		f.store.write((tx) => ended.push(tx));
		f.store.read((db) => ended.push(db as SqlTransaction));
		for (const handle of ended)
			for (const sql of [INSERT, ROWS, REFUSED])
				for (const how of ["get", "all", "run"] as const)
					expect(() => handle[how](sql, ["late", 1])).toThrow("Database callback has ended");
		const refuse = (db: SqlReader): void => {
			for (const reader of [db, unkept(db)])
				for (const how of ["get", "all"] as const) {
					for (const sql of [REFUSED, `${ROWS};${INSERT}`])
						expect(() => reader[how](sql)).toThrow("Transaction control is reserved");
					expect(() => reader[how](INSERT, ["late", 1])).toThrow(
						"Read operation cannot change the database",
					);
				}
		};
		f.store.write(refuse);
		f.store.read((db) => {
			refuse(db);
			for (const sql of [INSERT, ROWS, REFUSED])
				expect(() => (db as SqlTransaction).run(sql, ["late", 1])).toThrow(
					"Write requires the current transaction",
				);
		});
		expect(kept.map(({ uses }) => uses)).toEqual(before);
		expect(made(REFUSED)).toEqual([]);
		expect(ids()).toEqual(["kept"]);
	});

	it("can't write in a read, however often they have written before", () => {
		insert("first", 1);
		const [first] = made(INSERT),
			statement = first?.statement.deref(),
			readOnly = () => first?.db.pragma("query_only", { simple: true });
		for (let n = 0; n < 5; n++) {
			f.store.read((db) => {
				expect(db.get(ROW, ["first"])).toEqual({ created_at: 1 });
				expect(readOnly()).toBe(1);
				expect(() => statement?.run("read", 1)).toThrow(
					expect.objectContaining({ code: "SQLITE_READONLY" }),
				);
			});
			expect(readOnly()).toBe(0);
			insert(`write-${n}`, 1);
		}
		expect(made(INSERT)).toHaveLength(1);
		expect(ids()).toEqual(["first", ...Array.from({ length: 5 }, (_, n) => `write-${n}`)]);
	});

	it("give right answers when the same text is used in the middle of a use", () => {
		const sql = "SELECT @one AS one, @two AS two";
		// The library asks for a value just before it runs the statement.
		const values = (one: number, two: () => number): SqlValue[] => {
			const named = {
				one,
				get two() {
					return two();
				},
			};
			return [named as unknown as SqlValue];
		};
		f.store.read((db) => {
			const inner = (one: number, two: number): number => {
				expect(
					db.get(
						sql,
						values(one, () => two),
					),
				).toEqual({ one, two });
				return two;
			};
			expect(
				db.get(
					sql,
					values(1, () => inner(3, 2)),
				),
			).toEqual({ one: 1, two: 2 });
			expect(
				db.all(
					sql,
					values(4, () => inner(inner(8, 7), 5)),
				),
			).toEqual([{ one: 4, two: 5 }]);
			const fault = (): number => {
				inner(9, 9);
				throw new Error("no value");
			};
			expect(() => db.get(sql, values(6, fault))).toThrow("no value");
			const before = made(sql).length;
			expect(
				db.get(
					sql,
					values(7, () => 8),
				),
			).toEqual({ one: 7, two: 8 });
			expect(made(sql)).toHaveLength(before);
		});
	});

	it("keep no setting that somebody gave to a statement of the same text", () => {
		const plain = [{ id: "row", created_at: 5 }],
			rows = () => f.store.read((db) => db.all(ROWS));
		insert("row", 5);
		expect(rows()).toEqual(plain);
		const { prepare } = Database.prototype;
		vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
			this: Database.Database,
			sql,
		) {
			return (prepare<unknown[]>).call(this, sql).raw().safeIntegers();
		});
		for (let n = 1; n <= 3; n++) {
			expect(rows()).toEqual([["row", 5n]]);
			// Whoever replaces prepare() sees every use.
			expect(Database.prototype.prepare).toHaveBeenCalledTimes(n);
		}
		vi.restoreAllMocks();
		for (let n = 0; n < 2; n++)
			f.store.read((db) => {
				const total = storeProof(db)?.totalChanges;
				expect(db.get("SELECT total_changes() AS n")).toEqual({ n: total });
				expect(db.all(ROWS)).toEqual(plain);
			});
	});

	it("show what another connection has changed since", () => {
		insert("row", 1);
		const look = () => f.store.read((db) => ({ ...storeProof(db), rows: db.all(ROWS) }));
		const before = look();
		outside("UPDATE test_rows SET created_at=2");
		const updated = look();
		expect(updated.rows).toEqual([{ id: "row", created_at: 2 }]);
		expect(updated.dataVersion).not.toBe(before.dataVersion);
		outside("ALTER TABLE test_rows ADD COLUMN note TEXT NOT NULL DEFAULT 'none'");
		const altered = look();
		expect(altered.rows).toEqual([{ id: "row", created_at: 2, note: "none" }]);
		expect(altered.schemaVersion).not.toBe(before.schemaVersion);
		expect(made(ROWS)).toHaveLength(1);
	});
});

describe("a statement that failed", () => {
	const PAIR = "SELECT ? AS a, ? AS b",
		SIZE = "SELECT abs(?) AS size";
	it.each<[string, string, () => SqlValue[], unknown[], string]>([
		["a row that is there already", INSERT, () => [newId(), 1], ["row", 1], "UNIQUE constraint"],
		["a value of another type", INSERT, () => [newId(), 1], ["new", "text"], "cannot store TEXT"],
		["a missing value", PAIR, () => [1, 2], ["left"], "Too few parameter values"],
		["a value that SQLite has no type for", PAIR, () => [1, 2], ["left", true], "can only bind"],
		["a result that is too large", SIZE, () => [-5], [-(2n ** 63n)], "integer overflow"],
	])("because of %s isn't used again, and the next use is clean", (_, sql, good, bad, message) => {
		insert("row", 1);
		f.store.write((tx) => {
			const use = (values: unknown[]): unknown =>
				sql === INSERT
					? tx.run(sql, values as SqlValue[]).changes
					: tx.get(sql, values as SqlValue[]);
			const answer = use(good()),
				before = made(sql).length,
				kept = made(sql).at(-1);
			expect(() => use(bad)).toThrow(message);
			const uses = kept?.uses;
			for (let n = 0; n < 2; n++) expect(use(good())).toEqual(answer);
			expect(kept?.uses).toBe(uses);
			expect(made(sql)).toHaveLength(before + 1);
		});
		expect(ids()).not.toContain("new");
	});
	it.each(["SQLITE_BUSY", "SQLITE_INTERRUPT", "SQLITE_IOERR_READ"])(
		"with %s isn't either",
		(code) => {
			insert("row", 1);
			expect(ids()).toEqual(["row"]);
			Object.assign(made(ROWS)[0]?.statement.deref() ?? {}, {
				all: () => {
					throw new Database.SqliteError("DYTEST", code);
				},
			});
			expect(() => ids()).toThrow("DYTEST");
			expect(ids()).toEqual(["row"]);
			expect(made(ROWS)).toHaveLength(2);
		},
	);
});

describe("the number of kept statements", () => {
	const text = (n: number): string => `SELECT ${n} AS n`;
	const use = (n: number): void => expect(f.store.read((db) => db.get(text(n)))).toEqual({ n });
	const upTo = (end: number): number[] => Array.from({ length: end }, (_, n) => n);

	it("has a limit, at which the one that was used longest ago falls out", () => {
		for (const n of upTo(MAX_KEPT_STATEMENTS)) use(n);
		use(0);
		use(MAX_KEPT_STATEMENTS);
		expect(library.made).toHaveLength(MAX_KEPT_STATEMENTS + 1);
		for (const n of upTo(MAX_KEPT_STATEMENTS + 1)) if (n !== 1) use(n);
		expect(library.made).toHaveLength(MAX_KEPT_STATEMENTS + 1);
		use(1);
		expect(library.made).toHaveLength(MAX_KEPT_STATEMENTS + 2);
	});

	it("is the number of all that are left when Node has cleaned up", async () => {
		setFlagsFromString("--expose-gc");
		const collect = runInNewContext("gc") as () => void;
		const left = async (): Promise<string[]> => {
			for (let n = 0; n < 3; n++) {
				await turn();
				collect();
			}
			return library.made.filter(({ statement }) => statement.deref()).map(({ sql }) => sql);
		};
		const texts = upTo(MAX_KEPT_STATEMENTS + 100);
		for (const n of texts) use(n);
		f.store.read((db) => {
			for (const n of texts) unkept(db).get(text(n));
		});
		expect(await left()).toEqual(texts.slice(100).map(text));
		await f.store.migrate("fixture");
		expect(await left()).toEqual([]);
		use(0);
		expect(await left()).toEqual([text(0)]);
		f.store.close();
		expect(await left()).toEqual([]);
	});
});

describe("a text with a value inside", () => {
	it("is never prepared if the value is a key", () => {
		const KEY = "DYTEST-KEY";
		for (const sql of [
			`PRAGMA key='${KEY}'`,
			`PRAGMA main.rekey='${KEY}'`,
			`/* comment */ PRAGMA hexkey='${KEY}'`,
			`;PRAGMA hexrekey='${KEY}'`,
			`ATTACH 'other.db' AS other KEY '${KEY}'`,
			`EXPLAIN PRAGMA key='${KEY}'`,
			`SELECT * FROM pragma_key('${KEY}')`,
		])
			for (let n = 0; n < 2; n++)
				f.store.write((tx) => {
					for (const reader of [tx, unkept(tx)])
						for (const how of ["get", "all"] as const)
							expect(() => reader[how](sql), sql).toThrow("reserved");
					expect(() => tx.run(sql), sql).toThrow("reserved");
				});
		expect(library.made.filter(({ sql }) => sql.includes(KEY))).toEqual([]);
	});

	it("is used once and not kept if it is a look-up in the audit log", () => {
		const key = f.key.derive("audit"),
			audit = new AuditChain(key),
			LATEST =
				"SELECT seq FROM main.audit_events NOT INDEXED WHERE refs=? AND action='item.changed' ORDER BY seq DESC LIMIT 1";
		key.fill(0);
		const work = (): void => {
			const items = [newId(), newId()];
			f.store.write((tx) => {
				for (const item of [...items, ...items])
					audit.append(tx, {
						id: newId(),
						at: 1,
						action: "item.changed",
						actor: { kind: "hub", id: null },
						refs: { item },
					});
				audit.verifyScope(tx);
			});
			f.store.read((db) => {
				audit.verifySegment(db, 2);
				audit.exportVerifiedJsonl(db, { limit: 2 });
				for (const item of [...items, ...items]) {
					const bindings = [canonicalize({ item })];
					expect(audit.lookup(db, item).get(LATEST, bindings)).toEqual(db.get(LATEST, bindings));
				}
			});
		};
		// A look-up names the rows by their numbers.
		const lookUps = () => library.made.filter(({ sql }) => sql.includes(" WHERE seq IN (")),
			others = () => library.made.length - lookUps().length;
		try {
			work();
			const before = { lookUps: lookUps().length, others: others() };
			expect(before.lookUps).toBeGreaterThanOrEqual(4);
			for (let n = 0; n < 3; n++) work();
			expect(lookUps()).toHaveLength(4 * before.lookUps);
			expect(lookUps().every(({ uses }) => uses === 1)).toBe(true);
			expect(others()).toBe(before.others);
		} finally {
			audit.destroy();
		}
	});

	it("isn't kept if its caller says so, while the scope lasts", () => {
		let ended: SqlReader | undefined;
		insert("row", 1);
		f.store.read((db) => {
			ended = unkept(db);
			for (let n = 1; n <= 3; n++) {
				expect(ended.get(ROW, ["row"])).toEqual({ created_at: 1 });
				expect(ended.all(ROW, ["row"])).toEqual([{ created_at: 1 }]);
				expect(made(ROW)).toHaveLength(2 * n);
			}
			expect(storeProof(ended)).toBeUndefined();
			const own: SqlReader = { ...db };
			expect(unkept(own)).toBe(own);
		});
		expect(() => ended?.get(ROW, ["row"])).toThrow("Database callback has ended");
	});
});

describe("the kept statements end", () => {
	/** Runs the work and says whether any statement from before was used again after it. */
	async function reused(work: () => unknown, use: () => unknown): Promise<boolean> {
		use();
		const before = [...library.made];
		await work();
		const uses = before.map((entry) => entry.uses);
		use();
		return before.some((entry, index) => entry.uses !== uses[index]);
	}

	it("with a migration, whether it changes something, nothing or fails", async () => {
		const file = (name: string, sql: string): void =>
			writeFileSync(path.join(f.dir, "rows", name), sql);
		const use = (): void => {
			insert(newId(), 1);
			ids();
		};
		const migrate = () => f.store.migrate("fixture");
		expect(await reused(() => {}, use)).toBe(true);
		expect(await reused(async () => expect(await migrate()).toEqual([]), use)).toBe(false);
		file("0002_note.sql", "ALTER TABLE test_rows ADD COLUMN note TEXT NOT NULL DEFAULT 'none';");
		expect(await reused(async () => expect(await migrate()).toEqual(["0002_note"]), use)).toBe(
			false,
		);
		expect(f.store.read((db) => db.get(ROWS))).toMatchObject({ note: "none" });
		file("0003_fault.sql", "SELECT * FROM missing;");
		expect(await reused(() => expect(migrate()).rejects.toThrow(), use)).toBe(false);
	});

	it("with the store, also when another file with another key takes its place", () => {
		insert("row", 1);
		expect(ids()).toEqual(["row"]);
		const statements = library.made.map(({ statement }) => statement.deref());
		f.store.close();
		for (const statement of statements)
			expect(() => (statement?.reader ? statement.all() : statement?.run())).toThrow(
				"The database connection is not open",
			);
		expect(() => ids()).toThrow("Database is unavailable");
		const key = new MasterKey(randomBytes(32)),
			target = path.join(f.dir, "rotated.db"),
			before = library.made.length;
		try {
			rotateDatabaseFile({ source: f.filename, target, nativeBinding, from: f.key, to: key });
			renameSync(target, f.filename);
			library.made.splice(before);
			expect(() => open(f.key)).toThrow();
			const store = open(key);
			try {
				insert("rotated", 2, store);
				expect(ids(store)).toEqual(["rotated", "row"]);
				expect(made(INSERT)).toHaveLength(2);
				expect(made(ROWS)).toHaveLength(2);
			} finally {
				store.close();
			}
		} finally {
			key.destroy();
		}
	});
});

it("reads as fast after thousands of reads as a store that was just opened", async () => {
	const other = await fixture();
	try {
		const stores = [f.store, other.store];
		for (const store of stores) for (let n = 0; n < 100; n++) insert(`row-${n}`, n, store);
		const read = (store: HubStore, n: number): void =>
			store.read((db) => {
				storeProof(db);
				db.get(ROW, [`row-${n % 100}`]);
				db.all("SELECT id FROM main.test_rows WHERE created_at>? ORDER BY created_at LIMIT 5", [n]);
				db.get("SELECT audit_seq,audit_head,audit_tag FROM main.audit_meta WHERE singleton=1");
			});
		for (let n = 0; n < 3000; n++) read(f.store, n);
		// They take turns, so whatever else the computer does slows down both. Each turn is far
		// shorter than the time a process gets at once, so few of them are interrupted.
		const times = stores.map((): number[] => []);
		for (let turn = 0; turn < 100; turn++)
			for (const [at, store] of stores.entries()) {
				const start = performance.now();
				for (let n = 0; n < 10; n++) read(store, n);
				times[at]?.push(performance.now() - start);
			}
		const quarter = (all?: number[]): number =>
			all?.toSorted((a, b) => a - b)[all.length / 4] ?? Number.NaN;
		expect(quarter(times[0]) / quarter(times[1])).toBeLessThan(2);
	} finally {
		other.store.close();
		other.key.destroy();
		rmSync(other.dir, { recursive: true, force: true });
	}
}, 120_000);
