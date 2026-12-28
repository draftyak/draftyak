import { randomBytes } from "node:crypto";
import fs, {
	appendFileSync,
	chmodSync,
	copyFileSync,
	existsSync,
	fstatSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AuditEvent } from "@draftyak/protocol/entities/audit";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditChain } from "../../src/audit/chain.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { flushDirectory } from "../../src/store/durable-file.ts";
import { MigrationError } from "../../src/store/migrator.ts";
import { openEncrypted, type SqliteDatabase } from "../../src/store/open.ts";
import { SCHEMA_REFUSED } from "../../src/store/schema.ts";
import {
	SNAPSHOT_RETENTION_MS,
	SnapshotError,
	type SnapshotErrorCode,
	type SnapshotOptions,
} from "../../src/store/snapshots.ts";
import { HubStore } from "../../src/store/store.ts";
import { canaryTail, leaks, needles, newCanary, scanDatabase } from "./fts-fixture.ts";
import { migrations, nativeBinding } from "./helpers.ts";

// Calls through. Windows has no directory flush for an fs.fsyncSync spy to see.
vi.mock("../../src/store/durable-file.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/store/durable-file.ts")>();
	return { ...actual, flushDirectory: vi.fn(actual.flushDirectory) };
});

const T0 = 1_800_000_000_000;
const DAY = 24 * 60 * 60_000;
const SNAPSHOT = /^pre-migration-fixture-(\d+)-[0-9A-HJKMNP-TV-Z]{26}\.db$/;
const EVENT: AuditEvent = {
	id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
	at: 1,
	action: "hub.init",
	actor: { kind: "hub", id: null },
	refs: {},
};

const cleanups: (() => void)[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	vi.mocked(flushDirectory).mockReset();
	const failures: unknown[] = [];
	for (const cleanup of cleanups.splice(0).reverse()) {
		try {
			cleanup();
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length > 0) throw failures[0];
});

function tempDir(): string {
	const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "draftyak-snapshots-")));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
	return dir;
}
const listDir = (dir: string): string[] => readdirSync(dir).toSorted();
const identity = (info: { dev: bigint; ino: bigint }): string => `${info.dev}:${info.ino}`;
const snapshotName = (namespace: string, state: number | string): string =>
	`pre-migration-${namespace}-${state}-${newId(T0)}.db`;
const thrown = (action: () => unknown): unknown => {
	try {
		action();
	} catch (error) {
		return error;
	}
	return undefined;
};

// A refusal carries its fixed code and nothing else: no path, name or SQLite message.
function refused(error: unknown, code: SnapshotErrorCode): void {
	expect(error).toBeInstanceOf(SnapshotError);
	expect(error).toMatchObject({ code, message: `Database snapshot failed: ${code}` });
	expect(Object.keys(error as object)).toEqual(["name", "code"]);
	expect((error as Error).cause).toBeUndefined();
}

interface Prepared {
	readonly dir: string;
	readonly filename: string;
	readonly snapshots: string;
	readonly sql: string;
	readonly bytes: Buffer;
	readonly key: MasterKey;
	readonly chain: AuditChain;
	readonly clock: { now: number; wallMs(): number };
	readonly settings: SnapshotOptions;
	open(
		snapshots: SnapshotOptions | undefined,
		filename?: string,
		create?: boolean,
		added?: Record<string, string>,
	): HubStore;
	connect(): SqliteDatabase;
}

// A closed database with an audit event and the fixture namespace's first file applied.
async function prepared(): Promise<Prepared> {
	const dir = tempDir();
	const filename = path.join(dir, "draftyak.db");
	const snapshots = path.join(dir, "snapshots");
	const sql = path.join(dir, "sql");
	mkdirSync(snapshots, { mode: 0o700 });
	mkdirSync(sql);
	writeFileSync(
		path.join(sql, "0001_rows.sql"),
		"CREATE TABLE test_rows(id TEXT PRIMARY KEY, n INTEGER NOT NULL) STRICT;",
	);
	const bytes = randomBytes(32);
	const key = new MasterKey(bytes);
	const auditKey = key.derive("audit");
	const chain = new AuditChain(auditKey);
	auditKey.fill(0);
	const stores: HubStore[] = [];
	const connections: SqliteDatabase[] = [];
	cleanups.push(() => {
		for (const db of connections) if (db.open) db.close();
		for (const store of stores) store.close();
		chain.destroy();
		key.destroy();
	});
	const clock = {
		now: T0,
		wallMs(): number {
			return this.now;
		},
	};
	const open = (
		options: SnapshotOptions | undefined,
		file = filename,
		create = false,
		added: Record<string, string> = {},
	): HubStore => {
		const store = new HubStore({
			filename: file,
			nativeBinding,
			masterKey: key,
			create,
			migrations: { audit: path.join(migrations, "audit"), fixture: sql, ...added },
			snapshots: options,
		});
		stores.push(store);
		return store;
	};
	const connect = (): SqliteDatabase => {
		const db = openEncrypted({ filename, nativeBinding }, key);
		connections.push(db);
		return db;
	};
	const first = open(undefined, filename, true);
	await first.migrate("audit");
	await first.migrate("fixture");
	first.write((tx) => {
		tx.run("INSERT INTO test_rows VALUES ('committed', 1)");
		chain.append(tx, EVENT);
	});
	first.close();
	const settings = { directory: snapshots, clock };
	return { dir, filename, snapshots, sql, bytes, key, chain, clock, settings, open, connect };
}

const addPending = (f: Prepared, file = "0002_more.sql", table = "more_rows"): void =>
	writeFileSync(path.join(f.sql, file), `CREATE TABLE ${table}(id TEXT PRIMARY KEY) STRICT;`);
const applied = (store: HubStore): string[] =>
	store.read((db) =>
		db
			.all<{ name: string }>("SELECT name FROM _migrations_fixture ORDER BY name")
			.map((row) => row.name),
	);
const hasTable = (store: HubStore, table: string): boolean =>
	store.read(
		(db) => db.get("SELECT 1 AS found FROM sqlite_schema WHERE name = ?", [table]) !== undefined,
	);

/** What each copy's name says of it: `partial`, `unfinished`, or the last look and its age then. */
const states = (f: Prepared): string[] =>
	listDir(f.snapshots).map((name) => name.split("-").slice(3, -1).join("-"));
/** One look on each of the next `days` days; returns how many copies they removed. */
function lookDaily(f: Prepared, store: HubStore, days: number): number {
	let removed = 0;
	for (let day = 0; day < days; day++) {
		f.clock.now += DAY;
		removed += store.expireSnapshots();
	}
	return removed;
}

function onlySnapshot(f: Prepared): string {
	const names = listDir(f.snapshots);
	expect(names).toHaveLength(1);
	return path.join(f.snapshots, names[0] as string);
}

let refusals = 0;
// Nothing applied, no new table, no file left, and the store still reads and writes.
async function refusedMigration(f: Prepared, store: HubStore, code: SnapshotErrorCode) {
	const error = await store.migrate("fixture").then(
		() => undefined,
		(reason: unknown) => reason,
	);
	refused(error, code);
	expect(applied(store)).toEqual(["0001_rows"]);
	expect(hasTable(store, "more_rows")).toBe(false);
	if (existsSync(f.snapshots) && statSync(f.snapshots).isDirectory())
		expect(listDir(f.snapshots)).toEqual([]);
	const id = `after refusal ${++refusals}`;
	store.write((tx) => tx.run("INSERT INTO test_rows VALUES (?, ?)", [id, 3]));
	expect(store.read((db) => db.get("SELECT n FROM test_rows WHERE id = ?", [id]))).toEqual({
		n: 3,
	});
}

describe("pre-migration snapshots", () => {
	it("copies the file, -wal rows included, before a pending file runs on an existing schema", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		const canary = newCanary();
		store.write((tx) => tx.run("INSERT INTO test_rows VALUES (?, ?)", [canary, 2]));
		expect(statSync(`${f.filename}-wal`).size).toBeGreaterThan(0);
		const alone = path.join(f.dir, "alone.db");
		copyFileSync(f.filename, alone);
		const withoutWal = openEncrypted({ filename: alone, nativeBinding }, f.key);
		try {
			expect(
				withoutWal.prepare("SELECT n FROM test_rows WHERE id = ?").get(canary),
			).toBeUndefined();
		} finally {
			withoutWal.close();
		}
		addPending(f);
		expect(await store.migrate("fixture")).toEqual(["0002_more"]);
		expect(hasTable(store, "more_rows")).toBe(true);
		const snapshot = onlySnapshot(f);
		expect(path.basename(snapshot)).toMatch(SNAPSHOT);
		expect(SNAPSHOT.exec(path.basename(snapshot))?.[1]).toBe(String(T0));
		const [dbKey, auditKey] = [f.key.derive("db"), f.key.derive("audit")];
		try {
			const look = needles({
				canary: canaryTail(canary),
				master: f.bytes,
				db: dbKey,
				audit: auditKey,
			});
			expect(leaks(scanDatabase(snapshot, look))).toEqual([]);
		} finally {
			dbKey.fill(0);
			auditKey.fill(0);
		}
		// A byte copy keeps the live file's salt.
		const salt = (file: string): Buffer => readFileSync(file).subarray(0, 16);
		expect(salt(snapshot).equals(salt(f.filename))).toBe(true);
		// SQLite on Windows refuses paths over MAX_PATH, which a deep temporary folder can reach.
		const opened = path.join(f.dir, "snapshot.db");
		copyFileSync(snapshot, opened);
		const wrong = new MasterKey(randomBytes(32));
		const refusal = thrown(() => openEncrypted({ filename: opened, nativeBinding }, wrong));
		wrong.destroy();
		expect(refusal).toMatchObject({ code: "SQLITE_NOTADB" });
		const db = openEncrypted({ filename: opened, nativeBinding }, f.key);
		try {
			expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
			expect(db.prepare("SELECT id, n FROM test_rows ORDER BY n").all()).toEqual([
				{ id: "committed", n: 1 },
				{ id: canary, n: 2 },
			]);
			expect(db.prepare("SELECT name FROM _migrations_fixture").pluck().all()).toEqual([
				"0001_rows",
			]);
			expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'more_rows'").get()).toBe(
				undefined,
			);
		} finally {
			db.close();
		}
		const copy = f.open(undefined, opened);
		copy.read((reader) => f.chain.verify(reader));
		expect(copy.read((reader) => reader.all("SELECT seq FROM audit_events"))).toEqual([{ seq: 1 }]);
	});

	it("takes none for a new file's first namespace or without pending files", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		expect(await store.migrate("audit")).toEqual([]);
		expect(await store.migrate("fixture")).toEqual([]);
		expect(listDir(f.snapshots)).toEqual([]);
		const fresh = f.open(f.settings, path.join(f.dir, "fresh.db"), true);
		expect(await fresh.migrate("audit")).toEqual(["0001_chain"]);
		expect(listDir(f.snapshots)).toEqual([]);
		// Every later namespace with pending files on that schema takes one.
		expect(await fresh.migrate("fixture")).toEqual(["0001_rows"]);
		expect(onlySnapshot(f)).toMatch(/pre-migration-fixture-/);
	});

	it("without the option, migrates as before and refuses the snapshot methods", async () => {
		const f = await prepared();
		const store = f.open(undefined);
		const copies = vi.spyOn(fs, "copyFileSync");
		addPending(f);
		const before = listDir(f.dir);
		expect(await store.migrate("fixture")).toEqual(["0002_more"]);
		expect(listDir(f.dir)).toEqual(before);
		expect(listDir(f.snapshots)).toEqual([]);
		expect(copies).not.toHaveBeenCalled();
		refused(
			thrown(() => store.expireSnapshots()),
			"options",
		);
		refused(
			thrown(() => store.removeSnapshots()),
			"options",
		);
	});

	it("proves the snapshot before it names it, and flushes every new name", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		addPending(f);
		const directory = identity(lstatSync(f.snapshots, { bigint: true }));
		const events: string[] = [];
		const fsync = fs.fsyncSync;
		const flushes = vi.spyOn(fs, "fsyncSync").mockImplementation((descriptor) => {
			const flushed = identity(fstatSync(descriptor, { bigint: true }));
			const files = listDir(f.snapshots).map((name) =>
				identity(lstatSync(path.join(f.snapshots, name), { bigint: true })),
			);
			const kind =
				flushed === directory ? "directory" : files.includes(flushed) ? "snapshot" : "other";
			events.push([kind, ...states(f)].join(" "));
			fsync(descriptor);
		});
		const open = fs.openSync;
		vi.spyOn(fs, "openSync").mockImplementation((file, flags, mode) => {
			if (flags === "r" && file === f.filename) events.push("compare database");
			else if (flags === "r" && path.dirname(String(file)) === f.snapshots)
				events.push(["compare", ...states(f)].join(" "));
			return open(file, flags, mode);
		});
		const directoryFlushes = vi.mocked(flushDirectory).mock;
		const posix = process.platform === "win32" ? [] : ["directory"];
		await store.migrate("fixture");
		expect(events).toEqual([
			"snapshot partial",
			"compare partial",
			"compare database",
			...(process.platform === "win32"
				? ["snapshot unfinished"]
				: ["directory unfinished", `directory ${T0}`]),
		]);
		expect(directoryFlushes.calls).toEqual([[f.snapshots], [f.snapshots]]);
		expect(flushes.mock.invocationCallOrder[0]).toBeLessThan(
			directoryFlushes.invocationCallOrder[0] as number,
		);
		const removals = (remove: () => number, count: number) => {
			events.length = 0;
			vi.mocked(flushDirectory).mockClear();
			expect(remove()).toBe(count);
			expect(events).toEqual(count > 0 ? posix : []);
			expect(directoryFlushes.calls).toEqual(count > 0 ? [[f.snapshots]] : []);
		};
		removals(() => store.expireSnapshots(), 0);
		expect(lookDaily(f, store, 7)).toBe(0);
		f.clock.now += 1;
		removals(() => store.expireSnapshots(), 1);
		addPending(f, "0003_last.sql", "last_rows");
		await store.migrate("fixture");
		removals(() => store.removeSnapshots(), 1);
		expect(listDir(f.snapshots)).toEqual([]);
	});

	it.each(["0600", "0640", "0644", "0755"])(
		"gives the snapshot of a database with mode %s exactly mode 0600",
		{ tags: ["requires:posix"] },
		async (mode) => {
			const f = await prepared();
			chmodSync(f.filename, Number.parseInt(mode, 8));
			const store = f.open(f.settings);
			addPending(f);
			expect(await store.migrate("fixture")).toEqual(["0002_more"]);
			expect(statSync(onlySnapshot(f)).mode & 0o777).toBe(0o600);
		},
	);
});

describe("a snapshot failure stops migrate() before any migration SQL", () => {
	it("refuses a missing or replaced snapshot directory", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		addPending(f);
		const capturedDirectory = identity(statSync(f.snapshots, { bigint: true }));
		// Keep the original inode allocated while replacing its path.
		fs.renameSync(f.snapshots, path.join(f.dir, "captured-snapshot-directory"));
		await refusedMigration(f, store, "directory");
		expect(existsSync(f.snapshots)).toBe(false);
		mkdirSync(f.snapshots, { mode: 0o700 });
		expect(identity(statSync(f.snapshots, { bigint: true }))).not.toBe(capturedDirectory);
		await refusedMigration(f, store, "directory");
		rmdirSync(f.snapshots);
		writeFileSync(f.snapshots, "");
		await refusedMigration(f, store, "directory");
		expect(readFileSync(f.snapshots, "utf8")).toBe("");
		refused(
			thrown(() => store.expireSnapshots()),
			"directory",
		);
		refused(
			thrown(() => store.removeSnapshots()),
			"directory",
		);
	});

	it("refuses while a reader's snapshot holds -wal frames, then takes one after it ends", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		addPending(f);
		store.write((tx) => tx.run("INSERT INTO test_rows VALUES ('held', 2)"));
		const reader = f.connect();
		reader.exec("BEGIN");
		const held = reader.prepare("SELECT n FROM test_rows WHERE id = 'held'").pluck();
		expect(held.get()).toBe(2);
		store.write((tx) => tx.run("INSERT INTO test_rows VALUES ('later', 4)"));
		const started = performance.now();
		await refusedMigration(f, store, "busy");
		// SQLite retries for the whole 5000 ms busy_timeout before it reports the reader.
		expect(performance.now() - started).toBeGreaterThanOrEqual(4_500);
		expect(held.get()).toBe(2);
		reader.exec("COMMIT");
		expect(await store.migrate("fixture")).toEqual(["0002_more"]);
		onlySnapshot(f);
	});

	it("never replaces a file that takes the snapshot's name first", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		addPending(f);
		const copy = fs.copyFileSync;
		let target = "";
		vi.spyOn(fs, "copyFileSync").mockImplementation((source, destination, mode) => {
			target = String(destination);
			writeFileSync(target, "other creator");
			copy(source, destination, mode);
		});
		const error = await store.migrate("fixture").then(
			() => undefined,
			(reason: unknown) => reason,
		);
		refused(error, "copy");
		expect(path.dirname(target)).toBe(f.snapshots);
		expect(listDir(f.snapshots)).toEqual([path.basename(target)]);
		expect(readFileSync(target, "utf8")).toBe("other creator");
		expect(applied(store)).toEqual(["0001_rows"]);
	});

	it("removes its copy when a flush, the comparison or the rename fails", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		addPending(f);
		vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => {
			throw new Error("flush failed");
		});
		await refusedMigration(f, store, "flush");
		vi.mocked(flushDirectory).mockImplementationOnce(() => {
			throw new Error("flush failed");
		});
		await refusedMigration(f, store, "flush");
		vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
			throw new Error("rename failed");
		});
		await refusedMigration(f, store, "copy");
		const copy = fs.copyFileSync;
		const copies = vi.spyOn(fs, "copyFileSync").mockImplementation((source, target, mode) => {
			copy(source, target, mode);
			appendFileSync(target, "x");
		});
		await refusedMigration(f, store, "verify");
		copies.mockRestore();
		const corrupt = vi.spyOn(fs, "copyFileSync").mockImplementation((source, target, mode) => {
			copy(source, target, mode);
			const bytes = readFileSync(target);
			bytes[32] = (bytes[32] as number) ^ 1;
			writeFileSync(target, bytes);
		});
		await refusedMigration(f, store, "verify");
		corrupt.mockRestore();
		expect(await store.migrate("fixture")).toEqual(["0002_more"]);
		onlySnapshot(f);
	});
});

describe("a new snapshot that another program holds open", () => {
	const held = (): never => {
		throw Object.assign(new Error("held open"), { code: "EBUSY" });
	};

	it.each(["partial", "unfinished"])(
		"loses its %s name once a program that only reads it is done",
		{ tags: ["requires:windows"] },
		async (state) => {
			const f = await prepared();
			const store = f.open(f.settings);
			addPending(f);
			const rename = fs.renameSync;
			let refusal: unknown;
			vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
				if (refusal || !String(from).includes(`-${state}-`)) return rename(from, to);
				// SQLite shares the files that it opens for reading and writing, but not for a rename.
				const reader = new Database(String(from), { nativeBinding, readonly: true });
				cleanups.push(() => reader.close());
				setTimeout(() => reader.close(), 50);
				refusal = thrown(() => rename(from, to));
				throw refusal;
			});
			expect(await store.migrate("fixture")).toEqual(["0002_more"]);
			expect(refusal).toMatchObject({ code: "EBUSY" });
			expect(states(f)).toEqual([`${T0}`]);
		},
	);

	it.each(["partial", "unfinished"])(
		"is flushed again under its %s name",
		{ tags: ["requires:windows"] },
		async (state) => {
			const f = await prepared();
			const store = f.open(f.settings);
			addPending(f);
			const open = fs.openSync;
			let refusals = 0;
			vi.spyOn(fs, "openSync").mockImplementation((file, flags, mode) => {
				if (flags === "r+" && String(file).includes(`-${state}-`) && refusals++ < 2) held();
				return open(file, flags, mode);
			});
			expect(await store.migrate("fixture")).toEqual(["0002_more"]);
			expect(refusals).toBe(3);
			expect(states(f)).toEqual([`${T0}`]);
		},
	);

	it("is compared once a program that shares it with nobody is done", {
		tags: ["requires:windows"],
	}, async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		addPending(f);
		const open = fs.openSync;
		// Node does not export libuv's Windows exclusive-sharing flag in fs.constants.
		const exclusiveSharing = 0x10000000;
		let holder: number | undefined;
		const release = (): void => {
			if (holder !== undefined) fs.closeSync(holder);
			holder = undefined;
		};
		cleanups.push(release);
		let refusal: unknown;
		vi.spyOn(fs, "openSync").mockImplementation((file, flags, mode) => {
			if (refusal || flags !== "r" || !String(file).includes("-partial-"))
				return open(file, flags, mode);
			holder = open(file, fs.constants.O_RDONLY | exclusiveSharing);
			setTimeout(release, 50);
			refusal = thrown(() => open(file, flags, mode));
			throw refusal;
		});
		expect(await store.migrate("fixture")).toEqual(["0002_more"]);
		expect(refusal).toMatchObject({ code: "EBUSY" });
		expect(states(f)).toEqual([`${T0}`]);
	});

	it.each<[string, (store: HubStore) => Promise<unknown>]>([
		["migrate()", (store) => store.migrate("fixture")],
		[
			"finishUpgrade()",
			async (store) => {
				await store.upgrade(async (upgraded) => {
					await upgraded.migrate("fixture");
				});
				await store.finishUpgrade();
			},
		],
	])(
		"keeps the store in use until %s could end it",
		{ tags: ["requires:windows"] },
		async (_, end) => {
			const f = await prepared();
			const store = f.open(f.settings);
			addPending(f);
			const rename = fs.renameSync;
			const uses: unknown[] = [];
			vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
				if (String(from).includes("-unfinished-")) {
					uses.push(thrown(() => store.expireSnapshots()));
					if (uses.length < 3) held();
				}
				rename(from, to);
			});
			await end(store);
			const refusal = new Error("Database is unavailable or already in use");
			expect(uses).toEqual([refusal, refusal, refusal]);
			expect(states(f)).toEqual([`${T0}`]);
			expect(store.expireSnapshots()).toBe(0);
		},
	);

	it("is given up after a while, and at once where only Windows would refuse", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		addPending(f);
		const renames = vi.spyOn(fs, "renameSync").mockImplementation(held);
		await refusedMigration(f, store, "copy");
		expect(renames).toHaveBeenCalledTimes(process.platform === "win32" ? 9 : 1);
		renames.mockRestore();
		expect(await store.migrate("fixture")).toEqual(["0002_more"]);
	});
});

/** The pending fixture file commits a table that no plan has, and then fails. */
function strayCommit(f: Prepared): void {
	const exec = Database.prototype.exec;
	vi.spyOn(Database.prototype, "exec").mockImplementation(function (
		this: Database.Database,
		sql: string,
	) {
		if (this.name !== f.filename || !sql.includes("more_rows")) return exec.call(this, sql);
		exec.call(this, "CREATE TABLE stray_rows(id TEXT); COMMIT; BEGIN;");
		throw new Error("failed after a stray commit");
	});
}

describe("a run that applies none of its files", () => {
	it("removes its copy again, so the retries of a failing file leave none", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		writeFileSync(
			path.join(f.sql, "0002_more.sql"),
			"CREATE TABLE more_rows(id TEXT PRIMARY KEY) STRICT; SELECT * FROM missing_rows;",
		);
		const copies = vi.spyOn(fs, "copyFileSync");
		for (const attempt of [1, 2]) {
			await expect(store.migrate("fixture")).rejects.toThrow(MigrationError);
			expect(copies).toHaveBeenCalledTimes(attempt);
			expect(listDir(f.snapshots)).toEqual([]);
			expect(applied(store)).toEqual(["0001_rows"]);
			expect(hasTable(store, "more_rows")).toBe(false);
		}
		addPending(f);
		expect(await store.migrate("fixture")).toEqual(["0002_more"]);
		onlySnapshot(f);
	});

	it("removes its copy when the commit fails", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		addPending(f);
		const copies = vi.spyOn(fs, "copyFileSync");
		const prepare = Database.prototype.prepare;
		const commits = vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
			this: Database.Database,
			sql,
		) {
			if (sql === "commit" && this.name === f.filename) throw new Error("commit failed");
			return prepare.call(this, sql);
		});
		await expect(store.migrate("fixture")).rejects.toThrow(MigrationError);
		commits.mockRestore();
		expect(copies).toHaveBeenCalledTimes(1);
		expect(applied(store)).toEqual(["0001_rows"]);
		expect(listDir(f.snapshots)).toEqual([]);
	});

	it("keeps its copy when the file may have changed", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		addPending(f);
		strayCommit(f);
		await expect(store.migrate("fixture")).rejects.toThrow(SCHEMA_REFUSED);
		onlySnapshot(f);
	});
});

/** Folders of namespaces that a former version doesn't know, each with this one file. */
function addedNamespaces(f: Prepared, files: Record<string, string>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(files).map(([namespace, sql]) => {
			const dir = path.join(f.dir, namespace);
			mkdirSync(dir, { recursive: true });
			writeFileSync(path.join(dir, `0001_${namespace}.sql`), sql);
			return [namespace, dir];
		}),
	);
}
const table = (name: string): string => `CREATE TABLE ${name}(id TEXT PRIMARY KEY) STRICT;`;
const FAULT = "SELECT * FROM missing_rows;";

/** Opens the only snapshot, moved to a new name, as a version without the added namespaces. */
function formerVersion(f: Prepared): HubStore {
	const filename = path.join(f.dir, "former.db");
	copyFileSync(onlySnapshot(f), filename);
	return f.open(undefined, filename);
}

describe("a new namespace whose first file fails", () => {
	it("keeps the first copy, which a version without that namespace still opens", async () => {
		const f = await prepared();
		const added = addedNamespaces(f, { later: `${table("later_rows")} ${FAULT}` });
		const store = f.open(f.settings, f.filename, false, added);
		await expect(store.migrate("later")).rejects.toThrow(MigrationError);
		expect(hasTable(store, "later_rows")).toBe(false);
		expect(states(f)).toEqual(["unfinished"]);
		const kept = onlySnapshot(f);
		for (let retry = 0; retry < 2; retry++) {
			await expect(store.migrate("later")).rejects.toThrow(MigrationError);
			expect(onlySnapshot(f)).toBe(kept);
		}
		store.close();
		// The failed run left the namespace's empty bookkeeping tables in the database.
		expect(() => f.open(undefined)).toThrow(SCHEMA_REFUSED);
		const former = formerVersion(f);
		expect(applied(former)).toEqual(["0001_rows"]);
		expect(former.read((db) => db.get("SELECT n FROM test_rows"))).toEqual({ n: 1 });
	});
});

describe("upgrade()", () => {
	it("takes one snapshot, before the first change of several namespaces", async () => {
		const f = await prepared();
		const added = addedNamespaces(f, { later: table("later_rows"), last: table("last_rows") });
		const store = f.open(f.settings, f.filename, false, added);
		const copies = vi.spyOn(fs, "copyFileSync");
		const results: string[][] = [];
		await store.upgrade(async (upgraded) => {
			expect(upgraded).toBe(store);
			for (const namespace of ["audit", "fixture", "later", "last"])
				results.push(await upgraded.migrate(namespace));
		});
		expect(results).toEqual([[], [], ["0001_later"], ["0001_last"]]);
		expect(copies).toHaveBeenCalledTimes(1);
		expect(path.basename(onlySnapshot(f))).toMatch(/^pre-migration-later-/);
		copies.mockRestore();
		expect(applied(formerVersion(f))).toEqual(["0001_rows"]);
		await store.finishUpgrade();
		// Rows can be written after it, so a later migration has a snapshot of its own.
		addPending(f);
		expect(await store.migrate("fixture")).toEqual(["0002_more"]);
		expect(listDir(f.snapshots)).toHaveLength(2);
	});

	it("keeps that snapshot when a later namespace fails", async () => {
		const f = await prepared();
		const added = addedNamespaces(f, { later: table("later_rows"), last: FAULT });
		const store = f.open(f.settings, f.filename, false, added);
		const upgrade = (): Promise<void> =>
			store.upgrade(async (upgraded) => {
				for (const namespace of ["later", "last"]) await upgraded.migrate(namespace);
			});
		await expect(upgrade()).rejects.toThrow(MigrationError);
		expect(hasTable(store, "later_rows")).toBe(true);
		const kept = onlySnapshot(f);
		await expect(upgrade()).rejects.toThrow(MigrationError);
		expect(onlySnapshot(f)).toBe(kept);
		expect(applied(formerVersion(f))).toEqual(["0001_rows"]);
	});

	it("goes on with the snapshot of a failed attempt, whose seven days begin at the end", async () => {
		const f = await prepared();
		const added = addedNamespaces(f, { later: table("later_rows"), last: FAULT });
		const namespaces = ["later", "last"];
		const attempt = async (): Promise<HubStore> => {
			const store = f.open(f.settings, f.filename, false, added);
			expect(store.expireSnapshots()).toBe(0);
			await store.upgrade(async (upgraded) => {
				for (const namespace of namespaces) await upgraded.migrate(namespace);
			});
			return store;
		};
		await expect(attempt()).rejects.toThrow(MigrationError);
		const kept = onlySnapshot(f);
		const bytes = readFileSync(kept);
		expect(states(f)).toEqual(["unfinished"]);
		// No attempt needs room for a second one, however long the upgrade stays unfinished.
		const copies = vi.spyOn(fs, "copyFileSync");
		f.clock.now = T0 + 30 * DAY;
		await expect(attempt()).rejects.toThrow(MigrationError);
		expect(onlySnapshot(f)).toBe(kept);
		addedNamespaces(f, { last: table("last_rows") });
		// All of it is applied then, but until a hub opens with it the former version may need the copy.
		await attempt();
		f.clock.now += 30 * DAY;
		const store = await attempt();
		expect(onlySnapshot(f)).toBe(kept);
		expect(copies).not.toHaveBeenCalled();
		copies.mockRestore();
		await store.finishUpgrade();
		expect(states(f)).toEqual([`${f.clock.now}`]);
		expect(onlySnapshot(f)).toBe(kept.replace("unfinished", `${f.clock.now}`));
		expect(readFileSync(onlySnapshot(f)).equals(bytes)).toBe(true);
		expect(applied(formerVersion(f))).toEqual(["0001_rows"]);
		expect(lookDaily(f, store, 7)).toBe(0);
		f.clock.now += 1;
		expect(store.expireSnapshots()).toBe(1);
	});

	it("ends the unfinished snapshot of a version that finds nothing left to apply", async () => {
		const f = await prepared();
		const added = addedNamespaces(f, { later: table("later_rows"), last: FAULT });
		const store = f.open(f.settings, f.filename, false, added);
		const upgrade = (namespaces: readonly string[]): Promise<void> =>
			store.upgrade(async (upgraded) => {
				for (const namespace of namespaces) await upgraded.migrate(namespace);
			});
		await expect(upgrade(["later", "last"])).rejects.toThrow(MigrationError);
		expect(states(f)).toEqual(["unfinished"]);
		f.clock.now += DAY;
		await upgrade(["fixture", "later"]);
		await store.finishUpgrade();
		expect(states(f)).toEqual([`${T0 + DAY}`]);
	});

	it("never goes on with a half-written snapshot, and removes it at the next expiry", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		addPending(f);
		const half = snapshotName("fixture", "partial");
		writeFileSync(path.join(f.snapshots, half), readFileSync(f.filename).subarray(0, 4096));
		await store.migrate("fixture");
		expect(states(f).toSorted()).toEqual([`${T0}`, "partial"]);
		expect(store.expireSnapshots()).toBe(1);
		expect(states(f)).toEqual([`${T0}`]);
		expect(applied(formerVersion(f))).toEqual(["0001_rows"]);
	});

	it("goes on only with a file of its own, not with a link or a folder of that name", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		addPending(f);
		const named = (): string => snapshotName("fixture", "unfinished");
		const [linked, folder] = [path.join(f.snapshots, named()), path.join(f.snapshots, named())];
		writeFileSync(path.join(f.dir, "outside.db"), "outside");
		linkSync(path.join(f.dir, "outside.db"), linked);
		mkdirSync(folder);
		await store.migrate("fixture");
		expect(states(f).toSorted()).toEqual([`${T0}`, "unfinished", "unfinished"]);
		expect(store.removeSnapshots()).toBe(1);
		expect(readFileSync(linked, "utf8")).toBe("outside");
		expect(listDir(folder)).toEqual([]);
	});

	it("takes another once the upgrade is through, even if the last one kept its name", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		addPending(f);
		const rename = fs.renameSync;
		const renames = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
			if (path.basename(String(to)).includes(`-${T0}-`)) throw new Error("rename failed");
			rename(from, to);
		});
		expect(await store.migrate("fixture")).toEqual(["0002_more"]);
		expect(states(f)).toEqual(["unfinished"]);
		const first = onlySnapshot(f);
		store.write((tx) => tx.run("INSERT INTO test_rows VALUES ('between', 2)"));
		addPending(f, "0003_last.sql", "last_rows");
		expect(await store.migrate("fixture")).toEqual(["0003_last"]);
		expect(states(f)).toEqual(["unfinished", "unfinished"]);
		expect(thrown(() => store.expireSnapshots())).toMatchObject({ code: "remove" });
		renames.mockRestore();
		// The next expiry starts their seven days.
		f.clock.now += DAY;
		expect(store.expireSnapshots()).toBe(0);
		expect(states(f)).toEqual([`${T0 + DAY}`, `${T0 + DAY}`]);
		rmSync(first.replace("unfinished", `${T0 + DAY}`));
		const former = formerVersion(f);
		expect(applied(former)).toEqual(["0001_rows", "0002_more"]);
		expect(former.read((db) => db.get("SELECT n FROM test_rows WHERE id = 'between'"))).toEqual({
			n: 2,
		});
	});

	it.each<[string, typeof MigrationError | typeof SnapshotError, (f: Prepared) => void]>([
		[
			"changed nothing",
			MigrationError,
			(f) => writeFileSync(path.join(f.sql, "0002_more.sql"), FAULT),
		],
		[
			"couldn't flush its name",
			SnapshotError,
			(f) => {
				addPending(f);
				vi.mocked(flushDirectory).mockImplementationOnce(() => {
					throw new Error("flush failed");
				});
			},
		],
	])("takes another after a run that %s and couldn't remove its own", async (_, error, fail) => {
		const f = await prepared();
		const store = f.open(f.settings);
		fail(f);
		vi.spyOn(fs, "unlinkSync").mockImplementationOnce(() => {
			throw new Error("unlink failed");
		});
		await expect(store.migrate("fixture")).rejects.toThrow(error);
		expect(states(f)).toEqual(["unfinished"]);
		const left = onlySnapshot(f);
		store.write((tx) => tx.run("INSERT INTO test_rows VALUES ('between', 2)"));
		addPending(f);
		await store.migrate("fixture");
		expect(states(f)).toEqual([`${T0}`, `${T0}`]);
		rmSync(left.replace("unfinished", `${T0}`));
		expect(
			formerVersion(f).read((db) => db.get("SELECT n FROM test_rows WHERE id = 'between'")),
		).toEqual({ n: 2 });
	});

	it("removes its snapshot when nothing changed, and takes none without pending files", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		const copies = vi.spyOn(fs, "copyFileSync");
		const upgrade = (): Promise<void> =>
			store.upgrade(async (upgraded) => {
				await upgraded.migrate("audit");
				await upgraded.migrate("fixture");
			});
		await upgrade();
		expect(copies).not.toHaveBeenCalled();
		writeFileSync(path.join(f.sql, "0002_more.sql"), FAULT);
		await expect(upgrade()).rejects.toThrow(MigrationError);
		expect(copies).toHaveBeenCalledTimes(1);
		expect(listDir(f.snapshots)).toEqual([]);
	});

	it("keeps its snapshot when the file may have changed", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		addPending(f);
		strayCommit(f);
		await expect(
			store.upgrade(async (upgraded) => {
				await upgraded.migrate("fixture");
			}),
		).rejects.toThrow(SCHEMA_REFUSED);
		onlySnapshot(f);
	});

	it("changes nothing when its snapshot can't be taken", async () => {
		const f = await prepared();
		const added = addedNamespaces(f, { later: table("later_rows"), last: table("last_rows") });
		const store = f.open(f.settings, f.filename, false, added);
		const upgrade = (): Promise<void> =>
			store.upgrade(async (upgraded) => {
				for (const namespace of ["later", "last"]) await upgraded.migrate(namespace);
			});
		const full = vi.spyOn(fs, "copyFileSync").mockImplementation(() => {
			throw Object.assign(new Error("no space"), { code: "ENOSPC" });
		});
		refused(await upgrade().catch((error: unknown) => error), "space");
		expect(listDir(f.snapshots)).toEqual([]);
		// A version without the two namespaces accepts the file: it has no bookkeeping of them.
		store.close();
		f.open(undefined).close();
		full.mockRestore();
		const next = f.open(f.settings, f.filename, false, added);
		await next.upgrade(async (upgraded) => {
			for (const namespace of ["later", "last"]) await upgraded.migrate(namespace);
		});
		onlySnapshot(f);
	});

	it("gives up the snapshots of earlier upgrades once, and only when the disk is full", async () => {
		const f = await prepared();
		const store = f.open(f.settings, f.filename, false, addedNamespaces(f, { later: FAULT }));
		addPending(f);
		await store.migrate("fixture");
		const earlier = path.basename(onlySnapshot(f));
		const other = snapshotName("audit", T0);
		writeFileSync(path.join(f.snapshots, other), "other");
		let runs = 0;
		const upgrade = (): Promise<void> =>
			store.upgrade(async (upgraded) => {
				runs++;
				await upgraded.migrate("later");
			});
		const copy = vi.spyOn(fs, "copyFileSync").mockImplementation((_source, target) => {
			writeFileSync(target, "not a copy");
		});
		refused(await upgrade().catch((error: unknown) => error), "verify");
		expect([runs, listDir(f.snapshots)]).toEqual([1, [other, earlier]]);
		copy.mockImplementation(() => {
			throw Object.assign(new Error("no space"), { code: "ENOSPC" });
		});
		// One that can't be removed doesn't stop the second run: the other made room.
		vi.spyOn(fs, "unlinkSync").mockImplementationOnce(() => {
			throw new Error("unlink failed");
		});
		refused(await upgrade().catch((error: unknown) => error), "space");
		expect([runs, listDir(f.snapshots)]).toEqual([3, [other]]);
		refused(await upgrade().catch((error: unknown) => error), "space");
		expect([runs, listDir(f.snapshots)]).toEqual([5, []]);
		refused(await upgrade().catch((error: unknown) => error), "space");
		expect(runs).toBe(6);
		copy.mockRestore();
		await expect(upgrade()).rejects.toThrow(MigrationError);
		expect(runs).toBe(7);
		expect(applied(formerVersion(f))).toEqual(["0001_rows", "0002_more"]);
	});

	it.each(["ENOSPC", "EDQUOT", "SQLITE_FULL"])(
		"tells a full disk (%s) apart in each step before the copy is whole",
		async (code) => {
			const f = await prepared();
			addPending(f);
			const full = (): never => {
				throw Object.assign(new Error("no space"), { code });
			};
			const attempt = async (directory: string, spy: { mockRestore(): void }): Promise<void> => {
				const store = f.open({ ...f.settings, directory, create: true });
				refused(await store.migrate("fixture").catch((error: unknown) => error), "space");
				expect(applied(store)).toEqual(["0001_rows"]);
				spy.mockRestore();
				store.close();
			};
			const pragma = Database.prototype.pragma;
			await attempt(
				f.snapshots,
				vi.spyOn(Database.prototype, "pragma").mockImplementation(function (
					this: Database.Database,
					source,
					options,
				) {
					return source === "wal_checkpoint(TRUNCATE)"
						? full()
						: pragma.call(this, source, options);
				}),
			);
			await attempt(path.join(f.dir, "none"), vi.spyOn(fs, "mkdirSync").mockImplementation(full));
			await attempt(f.snapshots, vi.spyOn(fs, "copyFileSync").mockImplementation(full));
			await attempt(f.snapshots, vi.spyOn(fs, "fsyncSync").mockImplementation(full));
			expect(listDir(f.snapshots)).toEqual([]);
		},
	);

	it("refuses writes, snapshot removals and another upgrade until it ends", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		addPending(f);
		const unavailable = "Database is unavailable or already in use";
		const row = (id: string): void => {
			store.write((tx) => tx.run("INSERT INTO test_rows VALUES (?, 2)", [id]));
		};
		await store.upgrade(async (upgraded) => {
			await upgraded.migrate("fixture");
			expect(() => row("between")).toThrow(unavailable);
			expect(() => store.expireSnapshots()).toThrow(unavailable);
			expect(() => store.removeSnapshots()).toThrow(unavailable);
			expect(() => store.enableSnapshots(f.settings)).toThrow(unavailable);
			await expect(store.upgrade(async () => {})).rejects.toThrow(unavailable);
			await expect(store.finishUpgrade()).rejects.toThrow(unavailable);
			expect(applied(store)).toEqual(["0001_rows", "0002_more"]);
		});
		row("after");
		const finishing = store.finishUpgrade();
		expect(() => row("meanwhile")).toThrow(unavailable);
		await expect(store.migrate("fixture")).rejects.toThrow(unavailable);
		await finishing;
		row("at last");
		expect(store.removeSnapshots()).toBe(1);
		store.close();
		await expect(store.upgrade(async () => {})).rejects.toThrow(unavailable);
		await expect(store.finishUpgrade()).rejects.toThrow(unavailable);
	});

	it("needs no snapshots to end", async () => {
		const f = await prepared();
		const store = f.open(undefined);
		await store.upgrade(async (upgraded) => {
			await upgraded.migrate("fixture");
		});
		await store.finishUpgrade();
		expect(listDir(f.snapshots)).toEqual([]);
	});
});

describe("a snapshot directory that may be missing", () => {
	async function withoutDirectory(): Promise<Prepared> {
		const f = await prepared();
		rmdirSync(f.snapshots);
		return { ...f, settings: { ...f.settings, create: true } };
	}

	it("is made, and flushed in its parent, only for the first snapshot", async () => {
		const f = await withoutDirectory();
		const store = f.open(f.settings);
		expect(await store.migrate("fixture")).toEqual([]);
		expect(store.expireSnapshots()).toBe(0);
		expect(store.removeSnapshots()).toBe(0);
		expect(existsSync(f.snapshots)).toBe(false);
		const flushes = vi.mocked(flushDirectory).mock;
		expect(flushes.calls).toEqual([]);
		addPending(f);
		expect(await store.migrate("fixture")).toEqual(["0002_more"]);
		onlySnapshot(f);
		// The copy's own name, then the one it gets at the end of its upgrade.
		expect(flushes.calls).toEqual([[f.dir], [f.snapshots], [f.snapshots]]);
		addPending(f, "0003_last.sql", "last_rows");
		expect(await store.migrate("fixture")).toEqual(["0003_last"]);
		expect(listDir(f.snapshots)).toHaveLength(2);
		expect(flushes.calls).toEqual([[f.dir], ...Array(4).fill([f.snapshots])]);
		expect(store.removeSnapshots()).toBe(2);
		expect(listDir(f.snapshots)).toEqual([]);
	});

	it("is made with exactly mode 0700", { tags: ["requires:posix"] }, async () => {
		const f = await withoutDirectory();
		const store = f.open(f.settings);
		addPending(f);
		await store.migrate("fixture");
		expect(statSync(f.snapshots).mode & 0o777).toBe(0o700);
		expect(statSync(onlySnapshot(f)).mode & 0o777).toBe(0o600);
	});

	it("refuses whatever takes its name before the first snapshot", async () => {
		const f = await withoutDirectory();
		const outside = path.join(f.dir, "outside");
		mkdirSync(outside, { mode: 0o700 });
		const store = f.open(f.settings);
		addPending(f);
		for (const [take, give] of [
			[() => mkdirSync(f.snapshots, { mode: 0o700 }), () => rmdirSync(f.snapshots)],
			[() => writeFileSync(f.snapshots, ""), () => unlinkSync(f.snapshots)],
			[() => symlinkSync(outside, f.snapshots, "junction"), () => unlinkSync(f.snapshots)],
		] as const) {
			take();
			await refusedMigration(f, store, "directory");
			refused(
				thrown(() => store.expireSnapshots()),
				"directory",
			);
			refused(
				thrown(() => store.removeSnapshots()),
				"directory",
			);
			give();
		}
		expect(listDir(outside)).toEqual([]);
		expect(await store.migrate("fixture")).toEqual(["0002_more"]);
		onlySnapshot(f);
	});

	it("is refused by each use, not by the open, when it exists and can't be used", async () => {
		const f = await withoutDirectory();
		const outside = path.join(f.dir, "outside");
		mkdirSync(outside, { mode: 0o700 });
		for (const take of [
			() => writeFileSync(f.snapshots, ""),
			() => symlinkSync(outside, f.snapshots, "junction"),
		]) {
			take();
			const store = f.open(f.settings);
			expect(await store.migrate("fixture")).toEqual([]);
			addPending(f);
			await refusedMigration(f, store, "directory");
			refused(
				thrown(() => store.expireSnapshots()),
				"directory",
			);
			refused(
				thrown(() => store.removeSnapshots()),
				"directory",
			);
			store.close();
			unlinkSync(f.snapshots);
			unlinkSync(path.join(f.sql, "0002_more.sql"));
		}
		expect(listDir(outside)).toEqual([]);
	});

	it("refuses a directory made between the check and its own", async () => {
		const f = await withoutDirectory();
		// migrate() reads the clock between the two.
		const clock = {
			wallMs: () => {
				mkdirSync(f.snapshots, { mode: 0o700 });
				return T0;
			},
		};
		const store = f.open({ ...f.settings, clock });
		addPending(f);
		await refusedMigration(f, store, "directory");
	});

	it("is refused until the next open when its parent can't be flushed", async () => {
		const f = await withoutDirectory();
		const store = f.open(f.settings);
		addPending(f);
		vi.mocked(flushDirectory).mockImplementationOnce(() => {
			throw new Error("flush failed");
		});
		await refusedMigration(f, store, "directory");
		await refusedMigration(f, store, "directory");
		store.close();
		expect(await f.open(f.settings).migrate("fixture")).toEqual(["0002_more"]);
		onlySnapshot(f);
	});
});

describe("enableSnapshots", () => {
	it("sets the option once on an open store", async () => {
		const f = await prepared();
		const store = f.open(undefined);
		refused(
			thrown(() =>
				store.enableSnapshots({ ...f.settings, directory: path.join(f.dir, "missing") }),
			),
			"options",
		);
		store.enableSnapshots(f.settings);
		refused(
			thrown(() => store.enableSnapshots(f.settings)),
			"options",
		);
		addPending(f);
		expect(await store.migrate("fixture")).toEqual(["0002_more"]);
		onlySnapshot(f);
		expect(store.removeSnapshots()).toBe(1);
		store.close();
		refused(
			thrown(() => f.open(f.settings).enableSnapshots(f.settings)),
			"options",
		);
	});

	it("refuses while the store is busy or closed", async () => {
		const f = await prepared();
		const store = f.open(undefined);
		const unavailable = "Database is unavailable or already in use";
		store.read(() => {
			expect(() => store.enableSnapshots(f.settings)).toThrow(unavailable);
		});
		// An upgrade that began without the option takes no snapshot halfway.
		addPending(f);
		await store.upgrade(async (upgraded) => {
			expect(() => store.enableSnapshots(f.settings)).toThrow(unavailable);
			await upgraded.migrate("fixture");
		});
		expect(listDir(f.snapshots)).toEqual([]);
		store.enableSnapshots(f.settings);
		store.close();
		expect(() => store.enableSnapshots(f.settings)).toThrow(unavailable);
	});
});

describe("expireSnapshots and removeSnapshots", () => {
	it("keeps a snapshot for exactly the retention period and removes it 1 ms later", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		addPending(f);
		await store.migrate("fixture");
		for (let day = 1; day <= 7; day++) {
			f.clock.now = T0 + day * DAY;
			expect(store.expireSnapshots()).toBe(0);
			expect(states(f)).toEqual([`${f.clock.now}-${day * DAY}`]);
		}
		expect(applied(formerVersion(f))).toEqual(["0001_rows"]);
		f.clock.now += 1;
		expect(store.expireSnapshots()).toBe(1);
		expect(listDir(f.snapshots)).toEqual([]);
		expect(SNAPSHOT_RETENTION_MS).toBe(7 * DAY);
	});

	it.each([
		["right", 0, 8],
		["400 days ahead", 400 * DAY, 9],
		["400 days behind", -400 * DAY, 8],
	])("removes the copy of an upgrade that ended while the clock was %s", async (_, wrong, last) => {
		const f = await prepared();
		const store = f.open(f.settings);
		addPending(f);
		f.clock.now = T0 + wrong;
		await store.migrate("fixture");
		f.clock.now = T0;
		expect(lookDaily(f, store, last - 1)).toBe(0);
		expect(lookDaily(f, store, 1)).toBe(1);
	});

	it.each([
		["ahead", 400 * DAY],
		["behind", -400 * DAY],
	])(
		"takes at most a day from a copy's seven when the clock was %s in between",
		async (_, wrong) => {
			const f = await prepared();
			const store = f.open(f.settings);
			addPending(f);
			await store.migrate("fixture");
			for (const look of [T0 + 1, T0 + wrong, T0 + wrong + 1, T0 + 2]) {
				f.clock.now = look;
				expect(store.expireSnapshots()).toBe(0);
			}
			expect(lookDaily(f, store, 5)).toBe(0);
			expect(lookDaily(f, store, 2)).toBe(1);
		},
	);

	it("counts a longer break between two looks as one day", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		addPending(f);
		await store.migrate("fixture");
		f.clock.now = T0 + 60 * DAY;
		expect(store.expireSnapshots()).toBe(0);
		expect(states(f)).toEqual([`${T0 + 60 * DAY}-${DAY}`]);
	});

	it("never touches other names, directories, links or files with a second name", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		// Seven days old at the last look, a day ago.
		const old = `${T0 - DAY}-${SNAPSHOT_RETENTION_MS}`;
		const id = newId(T0 - DAY);
		const others = [
			`pre-migration-fixture-${old}-${id}.db-wal`,
			`pre-migration-fixture-${old}-${id}.db.tmp`,
			`pre-migration-fixture-${old}-${id}.DB`,
			`pre-migration-fixture-${old}-${id.toLowerCase()}.db`,
			`pre-migration-fixture-${old}-${id}0.db`,
			`pre-migration-fixture-${old}-8${id.slice(1)}.db`,
			`pre-migration-fixture-${old}-${id.slice(0, -1)}U.db`,
			`pre-migration-fixture-0${old}-${id}.db`,
			`pre-migration-fixture-${T0 - DAY}-0${SNAPSHOT_RETENTION_MS}-${id}.db`,
			`pre-migration-fixture-${old}-1-${id}.db`,
			`pre-migration-fixture-${2 ** 48}-${id}.db`,
			`pre-migration-fixture-${2 ** 48}-${SNAPSHOT_RETENTION_MS}-${id}.db`,
			`pre-migration-Fixture-${old}-${id}.db`,
			`pre-migration--${old}-${id}.db`,
			`pre-migration-fixture-${old}.db`,
			`xpre-migration-fixture-${old}-${id}.db`,
			"draftyak.db",
			"notes.txt",
		];
		for (const name of others) writeFileSync(path.join(f.snapshots, name), "kept");
		const directory = snapshotName("fixture", old);
		mkdirSync(path.join(f.snapshots, directory));
		const outside = path.join(f.dir, "outside");
		mkdirSync(outside);
		writeFileSync(path.join(outside, "kept.txt"), "kept");
		const junction = snapshotName("fixture", old);
		symlinkSync(outside, path.join(f.snapshots, junction), "junction");
		const linked = snapshotName("fixture", old);
		writeFileSync(path.join(f.snapshots, linked), "kept");
		linkSync(path.join(f.snapshots, linked), path.join(f.dir, "second-name.db"));
		const expired = snapshotName("audit", old);
		writeFileSync(path.join(f.snapshots, expired), "expired");
		const before = listDir(f.snapshots);
		expect(store.expireSnapshots()).toBe(1);
		const kept = before.filter((name) => name !== expired);
		expect(listDir(f.snapshots)).toEqual(kept);
		expect(store.removeSnapshots()).toBe(0);
		expect(listDir(f.snapshots)).toEqual(kept);
		for (const name of [...others, linked])
			expect(readFileSync(path.join(f.snapshots, name), "utf8")).toBe("kept");
		expect(listDir(path.join(f.snapshots, junction))).toEqual(["kept.txt"]);
	});

	it("leaves symlinks and their targets", { tags: ["requires:symlink-privilege"] }, async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		const old = T0 - 30 * DAY;
		const target = path.join(f.dir, "outside.db");
		writeFileSync(target, "kept");
		const link = snapshotName("fixture", old);
		symlinkSync(target, path.join(f.snapshots, link), "file");
		const outside = path.join(f.dir, "outside");
		mkdirSync(outside);
		const directoryLink = snapshotName("fixture", old);
		symlinkSync(outside, path.join(f.snapshots, directoryLink), "dir");
		expect(store.expireSnapshots()).toBe(0);
		expect(store.removeSnapshots()).toBe(0);
		expect(listDir(f.snapshots)).toEqual([directoryLink, link].toSorted());
		expect(readFileSync(target, "utf8")).toBe("kept");
	});

	it("removeSnapshots removes every snapshot, future-dated too, and returns the count", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		addPending(f);
		await store.migrate("fixture");
		f.clock.now = T0 + 1;
		addPending(f, "0003_last.sql", "last_rows");
		await store.migrate("fixture");
		writeFileSync(path.join(f.snapshots, snapshotName("audit", T0 + 365 * DAY)), "future");
		writeFileSync(path.join(f.snapshots, "notes.txt"), "kept");
		expect(listDir(f.snapshots)).toHaveLength(4);
		expect(store.removeSnapshots()).toBe(3);
		expect(listDir(f.snapshots)).toEqual(["notes.txt"]);
		expect(store.removeSnapshots()).toBe(0);
	});

	it("refuses while the store is busy or closed", async () => {
		const f = await prepared();
		const store = f.open(f.settings);
		addPending(f);
		await store.migrate("fixture");
		const snapshot = onlySnapshot(f);
		f.clock.now = T0 + 30 * DAY;
		const unavailable = "Database is unavailable or already in use";
		for (const method of ["expireSnapshots", "removeSnapshots"] as const) {
			store.read(() => {
				expect(() => store[method]()).toThrow(unavailable);
			});
			store.write(() => {
				expect(() => store[method]()).toThrow(unavailable);
			});
		}
		expect(existsSync(snapshot)).toBe(true);
		store.close();
		expect(() => store.expireSnapshots()).toThrow(unavailable);
		expect(() => store.removeSnapshots()).toThrow(unavailable);
		expect(existsSync(snapshot)).toBe(true);
	});
});

describe("snapshot options", () => {
	it("refuses unusable directories and clocks before the database is opened", () => {
		const dir = tempDir();
		const directory = path.join(dir, "snapshots");
		mkdirSync(directory, { mode: 0o700 });
		mkdirSync(path.join(directory, "inner"), { mode: 0o700 });
		const file = path.join(dir, "file");
		writeFileSync(file, "");
		const link = path.join(dir, "link");
		symlinkSync(directory, link, "junction");
		const filename = path.join(dir, "new.db");
		const key = new MasterKey(randomBytes(32));
		cleanups.push(() => key.destroy());
		const clock = { wallMs: () => T0 };
		const open = (snapshots: unknown) =>
			new HubStore({
				filename,
				nativeBinding,
				masterKey: key,
				create: true,
				snapshots: snapshots as SnapshotOptions,
			});
		const cases: unknown[] = [
			null,
			directory,
			new Proxy({ directory, clock }, {}),
			{ directory: "snapshots", clock },
			{ directory: `.${path.sep}snapshots`, clock },
			{ directory: `${directory}${path.sep}`, clock },
			{ directory: `${dir}${path.sep}.${path.sep}snapshots`, clock },
			{ directory: `${directory}${path.sep}..${path.sep}snapshots`, clock },
			{ directory: path.join(dir, "missing"), clock },
			{ directory: file, clock },
			{ directory: link, clock },
			{ directory: path.join(link, "inner"), clock },
			{ directory: path.join(dir, "missing"), create: "true", clock },
			{ directory: `${path.join(dir, "missing")}${path.sep}`, create: true, clock },
			{ directory: `${dir}${path.sep}.${path.sep}missing`, create: true, clock },
			{ directory: path.join(dir, "missing", "snapshots"), create: true, clock },
			{ directory: path.join(file, "missing"), create: true, clock },
			{ directory: path.join(link, "missing"), create: true, clock },
			{ directory: path.join(link, "inner"), create: true, clock },
			{ directory: 7, clock },
			{ directory, clock: new Proxy(clock, {}) },
			{ directory, clock: { wallMs: new Proxy(() => T0, {}) } },
			{ directory, clock: {} },
			{ directory, clock: () => T0 },
			{ directory, clock: null },
		];
		if (process.platform === "win32")
			cases.push(
				{ directory: directory.toUpperCase(), clock },
				{ directory: path.join(dir.toUpperCase(), "missing"), create: true, clock },
			);
		for (const snapshots of cases) {
			refused(
				thrown(() => open(snapshots)),
				"options",
			);
			expect(existsSync(filename)).toBe(false);
		}
		expect(existsSync(path.join(dir, "missing"))).toBe(false);
		open({ directory, clock }).close();
		expect(existsSync(filename)).toBe(true);
	});

	it("reads the options once and keeps the clock it was given", async () => {
		const f = await prepared();
		const reads: string[] = [];
		const clock = {
			get wallMs() {
				reads.push("wallMs");
				return () => T0 + 5;
			},
		};
		const options = {
			get directory() {
				reads.push("directory");
				return f.snapshots;
			},
			get clock() {
				reads.push("clock");
				return clock;
			},
		};
		const store = f.open(options);
		expect(reads.toSorted()).toEqual(["clock", "directory", "wallMs"]);
		addPending(f);
		await store.migrate("fixture");
		expect(reads).toHaveLength(3);
		expect(SNAPSHOT.exec(path.basename(onlySnapshot(f)))?.[1]).toBe(String(T0 + 5));
	});

	it("refuses a directory with group or other bits", { tags: ["requires:posix"] }, async () => {
		const f = await prepared();
		for (const mode of [0o750, 0o705, 0o710, 0o701, 0o770, 0o707]) {
			chmodSync(f.snapshots, mode);
			refused(
				thrown(() => f.open(f.settings)),
				"options",
			);
		}
		chmodSync(f.snapshots, 0o700);
		const store = f.open(f.settings);
		addPending(f);
		chmodSync(f.snapshots, 0o770);
		await refusedMigration(f, store, "directory");
	});

	it("refuses another user's directory", { tags: ["requires:posix"] }, async () => {
		const f = await prepared();
		const other = (process.geteuid?.() ?? 0) + 1;
		vi.spyOn(process, "geteuid").mockReturnValue(other);
		refused(
			thrown(() => f.open(f.settings)),
			"options",
		);
	});
});
