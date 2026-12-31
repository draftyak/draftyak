import { readFileSync, rmSync, statSync } from "node:fs";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StoreSchema } from "../../src/store/schema.ts";
import {
	afterCommit,
	dropPages,
	dropStalePages,
	HubStore,
	isStoreReader,
	type SqlReader,
	type StoreProof,
	storeProof,
} from "../../src/store/store.ts";
import { fixture, nativeBinding, overwrite } from "./helpers.ts";

/** Whether the store can look at its files, and which of them another one has the name of. */
const files = vi.hoisted(() => ({ hidden: false, moved: "" }));
vi.mock("node:fs", async (load) => {
	const actual = await load<typeof import("node:fs")>();
	const statSync = (...args: Parameters<typeof actual.statSync>): unknown => {
		if (files.hidden) throw new Error("DYTEST hidden");
		const stat = actual.statSync(...args);
		return args[0] === files.moved ? { ...stat, ino: 1n } : stat;
	};
	return { ...actual, statSync };
});

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
	f = await fixture();
});
afterEach(() => {
	vi.restoreAllMocks();
	files.hidden = false;
	files.moved = "";
	f.store.close();
	f.key.destroy();
	rmSync(f.dir, { recursive: true, force: true });
});
const prove = (): StoreProof => f.store.read((db) => storeProof(db)) as StoreProof;
let rows = 0;
const insert = (count: number, size = 1): void =>
	f.store.write((tx) => {
		for (let row = 0; row < count; row++)
			tx.run("INSERT INTO test_rows VALUES(?,1)", [`${"x".repeat(size)}${rows++}`]);
	});
function outside(work: (db: Database.Database) => void): void {
	const dbKey = f.key.derive("db"),
		db = new Database(f.filename, { nativeBinding });
	try {
		db.pragma("cipher='chacha20'");
		db.key(dbKey);
		work(db);
	} finally {
		dbKey.fill(0);
		db.close();
	}
}
/** Writes the bytes that are there already, so only the file's times change. */
const touch = (file: string): void => overwrite(file, readFileSync(file).subarray(0, 1));

describe("proof of an unchanged file", () => {
	it("comes from a live scope only", () => {
		let ended: SqlReader | undefined;
		f.store.read((db) => {
			ended = db;
			expect(isStoreReader(db)).toBe(true);
			expect(storeProof(db)).toMatchObject({ foreign: expect.any(Number) });
			const copy: SqlReader = { ...db };
			expect(isStoreReader(copy)).toBe(false);
			expect(storeProof(copy)).toBeUndefined();
			touch(f.filename);
			storeProof(db);
			expect(dropStalePages(copy)).toBe(false);
			expect(storeProof(new Proxy(db, {}))).toBeUndefined();
		});
		expect(isStoreReader(ended as SqlReader)).toBe(false);
		expect(storeProof(ended as SqlReader)).toBeUndefined();
	});
	it("stays through the store's own writes, undone writes and reads", () => {
		insert(1);
		const { foreign } = prove(),
			sizes = new Set<number>();
		for (let round = 0; round < 12; round++) {
			// Enough pages for SQLite to move them from the log to the file by itself now and then.
			insert(200, 2000);
			expect(() =>
				f.store.write((tx) => {
					tx.run("INSERT INTO test_rows VALUES('undone',1)");
					expect(storeProof(tx)?.foreign).toBe(foreign);
					throw new Error("undone");
				}),
			).toThrow("undone");
			expect(prove().foreign).toBe(foreign);
			sizes.add(statSync(f.filename).size);
		}
		expect(sizes.size).toBeGreaterThan(1);
	});
	it.each([
		["releaseFreePages", () => f.store.releaseFreePages(5)],
		["reclaim", () => f.store.reclaim(5).reclaimed],
	])("stays when %s gives unused pages back, which hides no earlier change", (_, giveBack) => {
		insert(50, 2000);
		f.store.write((tx) => tx.run("DELETE FROM test_rows"));
		const { foreign } = prove();
		expect(giveBack()).toBe(5);
		expect(prove().foreign).toBe(foreign);
		touch(f.filename);
		expect(giveBack()).toBe(5);
		expect(prove().foreign).toBe(foreign + 1);
	});
	it("stays when another connection only reads", () => {
		insert(1);
		const before = prove();
		outside((db) => db.prepare("SELECT COUNT(*) FROM test_rows").get());
		expect(prove()).toEqual(before);
	});
	it.each([
		["database", ""],
		["log", "-wal"],
	])("ends when something else writes into the %s file", (_, suffix) => {
		insert(1);
		const { foreign } = prove();
		f.store.read((db) => {
			expect(storeProof(db)?.foreign).toBe(foreign);
			touch(`${f.filename}${suffix}`);
			expect(storeProof(db)?.foreign).toBe(foreign + 1);
			expect(storeProof(db)?.foreign).toBe(foreign + 1);
		});
		touch(`${f.filename}${suffix}`);
		insert(1);
		expect(prove().foreign).toBe(foreign + 2);
		// While the store writes, only a change before its commit can be told from its own.
		f.store.write((tx) => {
			tx.run("INSERT INTO test_rows VALUES('own',1)");
			touch(`${f.filename}${suffix}`);
		});
		expect(prove().foreign).toBe(foreign + 3);
		expect(() =>
			f.store.write(() => {
				touch(`${f.filename}${suffix}`);
				throw new Error("undone");
			}),
		).toThrow("undone");
		expect(prove().foreign).toBe(foreign + 4);
	});
	it("ends even if a write that can't begin comes in between", () => {
		insert(1);
		const { foreign } = prove();
		touch(f.filename);
		vi.spyOn(Database.prototype, "transaction").mockImplementationOnce(() => {
			throw new Error("busy");
		});
		expect(() => insert(1)).toThrow("busy");
		expect(prove().foreign).toBe(foreign + 1);
	});
	it("ends with every look at files that can't be seen", () => {
		insert(1);
		const { foreign } = prove();
		files.hidden = true;
		expect(prove().foreign).toBe(foreign + 1);
		expect(prove().foreign).toBe(foreign + 2);
		insert(1);
		expect(prove().foreign).toBeGreaterThan(foreign + 2);
		files.hidden = false;
		const seen = prove();
		expect(prove()).toEqual(seen);
	});
	it.each([
		["database", ""],
		["log", "-wal"],
	])("ends with every look while the %s file isn't the one that the store opened", (_, suffix) => {
		insert(1);
		const { foreign } = prove();
		files.moved = `${f.filename}${suffix}`;
		expect(prove().foreign).toBe(foreign + 1);
		expect(prove().foreign).toBe(foreign + 2);
		files.moved = "";
		const seen = prove();
		expect(prove()).toEqual(seen);
	});
	it("begins before the store has read any row", () => {
		const reopen = (): number => {
			f.store.close();
			f.store = new HubStore({
				filename: f.filename,
				nativeBinding,
				masterKey: f.key,
				migrations: f.migrations,
			});
			return prove().foreign;
		};
		expect(reopen()).toBe(0);
		const { accept } = StoreSchema;
		vi.spyOn(StoreSchema, "accept").mockImplementationOnce((...args) => {
			const schema = accept(...args);
			touch(f.filename);
			return schema;
		});
		expect(reopen()).toBe(1);
	});
	it("ends with another connection's commit", () => {
		insert(1);
		const before = prove();
		outside((db) => db.exec("INSERT INTO test_rows VALUES('other',1)"));
		const after = prove();
		expect(after.dataVersion).not.toBe(before.dataVersion);
		expect(after.foreign).toBeGreaterThan(before.foreign);
	});
	it("lets SQLite read the disk again, once for each change by something else", () => {
		insert(1);
		f.store.checkpoint();
		const ids = (db: SqlReader): unknown[] => db.all("SELECT id FROM test_rows"),
			before = readFileSync(f.filename);
		f.store.read((db) => {
			storeProof(db);
			dropStalePages(db);
			storeProof(db);
			expect(dropStalePages(db)).toBe(false);
		});
		insert(1);
		f.store.checkpoint();
		f.store.read((db) => {
			storeProof(db);
			dropStalePages(db);
			expect(ids(db)).toHaveLength(2);
			overwrite(f.filename, before);
			storeProof(db);
			expect(ids(db)).toHaveLength(2);
			expect(dropStalePages(db)).toBe(true);
			expect(ids(db)).toHaveLength(1);
			storeProof(db);
			expect(dropStalePages(db)).toBe(false);
		});
	});
	it("lets SQLite read the disk again at any time, and then not once more for that", () => {
		insert(1);
		f.store.checkpoint();
		const count = (db: SqlReader): unknown => db.get("SELECT COUNT(*) AS n FROM test_rows"),
			before = readFileSync(f.filename);
		insert(1);
		f.store.checkpoint();
		f.store.read((db) => {
			expect(count(db)).toEqual({ n: 2 });
			overwrite(f.filename, before);
			storeProof(db);
			expect(count(db)).toEqual({ n: 2 });
			dropPages(db);
			expect(count(db)).toEqual({ n: 1 });
			expect(dropStalePages(db)).toBe(false);
		});
	});
	it("keeps what a write has changed when SQLite reads the disk again", () => {
		insert(50);
		f.store.write((tx) => {
			tx.run("UPDATE test_rows SET created_at=2");
			touch(f.filename);
			storeProof(tx);
			expect(dropStalePages(tx)).toBe(true);
			tx.run("INSERT INTO test_rows VALUES('later',2)");
		});
		expect(
			f.store.read((db) =>
				db.all("SELECT created_at AS at,COUNT(*) AS n FROM test_rows GROUP BY 1"),
			),
		).toEqual([{ at: 2, n: 51 }]);
	});
});

describe("work after a commit", () => {
	it("runs in order once the scope has ended, and may use the store", () => {
		const order: string[] = [];
		f.store.write((tx) => {
			afterCommit(tx, () => order.push(`first ${isStoreReader(tx)}`));
			afterCommit(tx, () => order.push(`second ${typeof prove().foreign}`));
			order.push("write");
		});
		expect(order).toEqual(["write", "first false", "second number"]);
		f.store.read((db) => afterCommit(db, () => order.push("read")));
		expect(order.at(-1)).toBe("read");
	});
	it("doesn't run when the write is undone, by an error or by a statement", () => {
		const ran: string[] = [];
		expect(() =>
			f.store.write((tx) => {
				afterCommit(tx, () => ran.push("error"));
				throw new Error("undone");
			}),
		).toThrow("undone");
		insert(1);
		expect(() =>
			f.store.write((tx) => {
				afterCommit(tx, () => ran.push("statement"));
				try {
					tx.run("INSERT OR ROLLBACK INTO test_rows SELECT id,1 FROM test_rows LIMIT 1");
				} catch {
					/* The statement has undone the transaction. */
				}
			}),
		).toThrow("no transaction is active");
		expect(ran).toEqual([]);
	});
	it("is ignored for a reader that no live scope has", () => {
		const ran: string[] = [];
		let ended: SqlReader | undefined;
		f.store.read((db) => {
			ended = db;
			afterCommit({ ...db }, () => ran.push("copy"));
		});
		afterCommit(ended as SqlReader, () => ran.push("ended"));
		insert(1);
		expect(ran).toEqual([]);
	});
});
