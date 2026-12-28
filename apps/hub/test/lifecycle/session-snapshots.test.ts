import { createHash } from "node:crypto";
import fs, {
	chmodSync,
	copyFileSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuditChain } from "../../src/audit/chain.ts";
import type { ExtensionLogEntry } from "../../src/extensions/registry.ts";
import { HubIdentity } from "../../src/identity/hub-key.ts";
import { systemClock } from "../../src/kernel/clock.ts";
import { newId } from "../../src/kernel/ids.ts";
import { CONTENT_NAMESPACES, HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
import type { HubSessionErrorCode } from "../../src/lifecycle/session.ts";
import { SNAPSHOT_RETENTION_MS, SnapshotError } from "../../src/store/snapshots.ts";
import { HubStore, type SqlReader } from "../../src/store/store.ts";
import {
	digest,
	expectErased,
	listing,
	nativeBinding,
	refusal,
	type SessionFixture,
	sessionFixture,
} from "./session-helpers.ts";

const FOLDERS = { ...HUB_NAMESPACES, ...CONTENT_NAMESPACES };
type Namespace = keyof typeof FOLDERS;
const NAMESPACES = Object.keys(FOLDERS) as Namespace[];
// An earlier hub stops before the outbox; opening it now has to apply the rest.
const EARLIER = NAMESPACES.slice(0, NAMESPACES.indexOf("outbox"));
const PENDING = NAMESPACES.slice(EARLIER.length);
const FIRST = PENDING[0] as Namespace;
const LAST = NAMESPACES.at(-1) as Namespace;
const T0 = 1_800_000_000_000;
const DAY = 24 * 60 * 60_000;
const COPY = /^pre-migration-([a-z]+)-([a-z0-9-]+)-[0-9A-HJKMNP-TV-Z]{26}\.db$/;
const migrateStore = HubStore.prototype.migrate;

let f: SessionFixture;
let now: number;
const clock = { ...systemClock, wallMs: () => now };
beforeEach(() => {
	f = sessionFixture("draftyak-session-snapshots-");
	now = T0;
});
afterEach(async () => {
	vi.restoreAllMocks();
	await f.remove();
});

const folder = (): string => path.join(f.folder, "snapshots");
const copies = (): string[] => listing(folder());
const namespaces = (names: readonly string[]): (string | undefined)[] =>
	names.map((name) => COPY.exec(name)?.[1]).toSorted();
/** What each copy's name says of it: `partial`, `unfinished` or when its upgrade ended. */
const states = (): (string | undefined)[] => copies().map((name) => COPY.exec(name)?.[2]);

function ledgers(db: SqlReader): Record<string, string[]> {
	const names = (sql: string): string[] => db.all<{ name: string }>(sql).map((row) => row.name);
	return Object.fromEntries(
		names(
			"SELECT name FROM main.sqlite_schema WHERE type='table' AND name GLOB '_migrations_*' AND name NOT GLOB '*_lock' ORDER BY name",
		).map((table) => [
			table.slice("_migrations_".length),
			names(`SELECT name FROM main.${table} ORDER BY name`),
		]),
	);
}

/** A hub that finished its first run and holds an audit event, without the pending schemas. */
async function earlierHub(): Promise<string> {
	const key = f.key();
	const store = new HubStore({
		filename: f.database,
		nativeBinding,
		masterKey: key,
		create: true,
		migrations: HUB_NAMESPACES,
	});
	const auditKey = key.derive("audit");
	const chain = new AuditChain(auditKey);
	auditKey.fill(0);
	try {
		for (const namespace of EARLIER) await store.migrate(namespace);
		const identity = await HubIdentity.loadOrCreate(store, key);
		identity.lock();
		const event = {
			id: newId(1),
			at: 1,
			action: "hub.init",
			actor: { kind: "hub" as const, id: null },
			refs: {},
		};
		store.write((tx) => chain.append(tx, event));
		return identity.hubId;
	} finally {
		chain.destroy();
		store.close();
	}
}

/** What the file holds, and its bytes after the first page, which every open encrypts again. */
function contents() {
	const pages = createHash("sha256").update(readFileSync(f.database).subarray(4096)).digest("hex");
	const store = new HubStore({ filename: f.database, nativeBinding, masterKey: f.key() });
	try {
		return store.read((db) => ({
			pages,
			schema: db.all("SELECT type, name, sql FROM main.sqlite_schema ORDER BY type, name"),
			ledgers: ledgers(db),
			hub: db.all("SELECT * FROM main.hub_meta"),
			audit: db.all("SELECT * FROM main.audit_meta"),
		}));
	} finally {
		store.close();
	}
}

const NO_ROOM =
	"Not enough disk space to create, open or upgrade the database. Free some, then start the hub again; an upgrade needs about as much as the database takes.";
/** The upgrade stops before any migration, says nothing else and gives the key and folder back. */
async function refusedUpgrade(message = "STORE_UNAVAILABLE"): Promise<void> {
	const before = contents();
	const key = f.key();
	const error = await refusal(f.open({ clock, masterKey: key }));
	expect([error.code, error.message, error.cause]).toEqual([
		"STORE_UNAVAILABLE",
		message,
		undefined,
	]);
	expectErased(key);
	expect(contents()).toEqual(before);
}

async function openAndClose(): Promise<void> {
	await (await f.open({ clock })).close();
}

/** One start on each of the next `days` days. */
async function openDaily(days: number): Promise<void> {
	for (let day = 0; day < days; day++) {
		now += DAY;
		await openAndClose();
	}
}

const diskFull = (): never => {
	throw Object.assign(new Error(`DYTEST-PRIVATE ${f.folder}`), { code: "ENOSPC" });
};

/** Leaves room for one copy of the database beside it. */
function roomForOneCopy() {
	const copy = fs.copyFileSync;
	return vi.spyOn(fs, "copyFileSync").mockImplementation((source, target, mode) => {
		if (copies().length > 0) diskFull();
		copy(source, target, mode);
	});
}

/**
 * A start that ends where `arm` lets something call `kill`, with the files as they are then: what
 * the ending start still does to them is undone.
 */
async function killedStart(arm: (kill: () => never) => void): Promise<void> {
	const saved = f.scratch();
	const copyAll = (from: string, to: string): void => {
		rmSync(path.join(to, "snapshots"), { recursive: true, force: true });
		mkdirSync(path.join(to, "snapshots"), { mode: 0o700 });
		const kept = listing(path.join(from, "snapshots")).map((name) => path.join("snapshots", name));
		for (const name of ["draftyak.db", "draftyak.db-wal", ...kept])
			copyFileSync(path.join(from, name), path.join(to, name));
	};
	let kills = 0;
	arm(() => {
		if (kills++ === 0) copyAll(f.folder, saved);
		throw new Error("DYTEST killed");
	});
	await f.open({ clock }).then(
		(session) => session.close(),
		() => undefined,
	);
	expect(kills).toBeGreaterThan(0);
	vi.restoreAllMocks();
	copyAll(saved, f.folder);
}

/** Runs `step` in place of the first file of this namespace until it is restored. */
function insteadOf(
	namespace: Namespace,
	step: (run: (sql?: string) => void, db: Database.Database) => void,
) {
	const [file] = readdirSync(FOLDERS[namespace]).toSorted();
	const first = readFileSync(path.join(FOLDERS[namespace], file as string), "utf8");
	const exec = Database.prototype.exec;
	return vi.spyOn(Database.prototype, "exec").mockImplementation(function (
		this: Database.Database,
		sql: string,
	) {
		if (this.name !== f.database || sql !== first) return exec.call(this, sql);
		step((statement = first) => exec.call(this, statement), this);
		return this;
	});
}

/** Stops every upgrade at the first file of this namespace until it is restored. */
const failingAt = (
	namespace: Namespace,
	stop = (): never => {
		throw new Error("DYTEST-PRIVATE migration fault");
	},
) => insteadOf(namespace, stop);

/** SQLite's own refusal from here on: the file may not grow beyond the size that it has. */
const full = (db: Database.Database): void => {
	db.pragma("max_page_count = 1");
};

/** Opens a session whose last schema is still pending, as if a later version had brought it. */
async function openWithoutLast(options: Parameters<SessionFixture["open"]>[0] = {}) {
	const spy = vi.spyOn(HubStore.prototype, "migrate").mockImplementation(function (
		this: HubStore,
		namespace: string,
	) {
		return namespace === LAST ? Promise.resolve([]) : migrateStore.call(this, namespace);
	});
	try {
		return await f.open({ clock, ...options });
	} finally {
		spy.mockRestore();
	}
}

/** The hub and the ledgers in a copy, opened elsewhere: an open puts its -wal file beside it. */
async function inCopy(name: string): Promise<{ hubId: string; namespaces: string[] }> {
	const filename = path.join(f.scratch(), "copy.db");
	copyFileSync(path.join(folder(), name), filename);
	const key = f.key();
	const copy = new HubStore({ filename, nativeBinding, masterKey: key });
	try {
		const identity = await HubIdentity.loadExisting(copy, key);
		identity.lock();
		return { hubId: identity.hubId, namespaces: Object.keys(copy.read(ledgers)) };
	} finally {
		copy.close();
	}
}

const EXPIRY_FAILED: ExtensionLogEntry = {
	module: "hub",
	level: "warn",
	action: "snapshots.expiry_failed",
	refs: {},
};

/** The namespaces with a copy after a start whose upgrade failed. */
async function failedStart(): Promise<(string | undefined)[]> {
	expect((await refusal(f.open({ clock }))).code).toBe("STORE_UNAVAILABLE");
	return namespaces(copies());
}

describe("an upgrade", () => {
	it("of several namespaces keeps one verified copy, taken before the first change", async () => {
		expect(PENDING.length).toBeGreaterThan(2);
		const hubId = await earlierHub();
		const session = await f.open({ clock });
		expect(session.hubId).toBe(hubId);
		session.store.read((db) => session.audit.verify(db));
		expect(Object.keys(session.store.read(ledgers))).toEqual(NAMESPACES.toSorted());
		await session.close();
		expect(listing(f.folder)).toEqual(["draftyak.db", "run", "snapshots"]);
		const names = copies();
		expect(namespaces(names)).toEqual([FIRST]);
		const [name] = names as [string];
		expect(COPY.exec(name)?.[2]).toBe(String(T0));
		expect(await inCopy(name)).toEqual({ hubId, namespaces: EARLIER.toSorted() });
		await openAndClose();
		expect(copies()).toEqual(names);
	});

	it("needs room for one copy only", async () => {
		await earlierHub();
		roomForOneCopy();
		await openAndClose();
		expect(namespaces(copies())).toEqual([FIRST]);
	});

	it.each<[string, () => unknown]>([
		["copy", () => roomForOneCopy()],
		[
			"changes",
			() =>
				insteadOf(LAST, (run, db) => {
					db.pragma(`max_page_count = ${copies().length > 1 ? 1 : 1_000_000}`);
					run();
				}),
		],
	])("that lacks room for its %s gives up the copy of the one before", async (_what, limit) => {
		await earlierHub();
		await (await openWithoutLast()).close();
		expect(namespaces(copies())).toEqual([FIRST]);
		now += DAY;
		limit();
		await openAndClose();
		const [kept, ...more] = copies() as [string];
		expect(more).toEqual([]);
		expect(states()).toEqual([String(T0 + DAY)]);
		expect((await inCopy(kept)).namespaces).toEqual(
			NAMESPACES.filter((name) => name !== LAST).toSorted(),
		);
	});

	it("keeps its copies to the owner, even of a database others can read", {
		tags: ["requires:posix"],
	}, async () => {
		await earlierHub();
		chmodSync(f.database, 0o644);
		await openAndClose();
		expect(lstatSync(folder()).mode & 0o777).toBe(0o700);
		expect(namespaces(copies())).toEqual([FIRST]);
		for (const name of copies())
			expect(lstatSync(path.join(folder(), name)).mode & 0o777).toBe(0o600);
	});

	it.each([...PENDING.slice(0, 3), "content", "chatcontent"] as const)(
		"that fails at %s keeps the copy from before all of it, however often the hub starts",
		async (stopped) => {
			const hubId = await earlierHub();
			const fault = failingAt(stopped);
			expect(await failedStart()).toEqual([FIRST]);
			const names = copies();
			const [kept] = names as [string];
			expect(COPY.exec(kept)?.[2]).toBe("unfinished");
			const bytes = digest(path.join(folder(), kept));
			roomForOneCopy();
			for (let start = 0; start < 2; start++) {
				await failedStart();
				expect(copies()).toEqual(names);
			}
			expect(await inCopy(kept)).toEqual({ hubId, namespaces: EARLIER.toSorted() });
			fault.mockRestore();
			now += DAY;
			await openAndClose();
			// The attempt that got through goes on with it, and its seven days begin.
			const done = kept.replace("unfinished", String(T0 + DAY));
			expect(copies()).toEqual([done]);
			expect(digest(path.join(folder(), done))).toBe(bytes);
		},
	);

	it.each<[HubSessionErrorCode, () => () => void]>([
		[
			"IDENTITY_UNAVAILABLE",
			() => {
				const load = vi
					.spyOn(HubIdentity, "loadOrCreate")
					.mockRejectedValue(new Error("DYTEST-PRIVATE identity fault"));
				return () => load.mockRestore();
			},
		],
		[
			"EXTENSIONS_UNAVAILABLE",
			() => {
				const config = path.join(f.folder, "config.json");
				writeFileSync(config, "{ not json");
				return () => rmSync(config);
			},
		],
	])("whose version never opens (%s) leaves its copy to the next version", async (code, fail) => {
		const hubId = await earlierHub();
		const repair = fail();
		for (let start = 0; start < 9; start++) {
			expect((await refusal(openWithoutLast())).code).toBe(code);
			expect(states()).toEqual(["unfinished"]);
			now += DAY;
		}
		const [kept] = copies() as [string];
		repair();
		// One schema more, and no room for a copy of its own.
		const attempts = roomForOneCopy();
		await openAndClose();
		expect(attempts).not.toHaveBeenCalled();
		const done = kept.replace("unfinished", String(now));
		expect(copies()).toEqual([done]);
		expect(await inCopy(done)).toEqual({ hubId, namespaces: EARLIER.toSorted() });
		expect(Object.keys(contents().ledgers)).toEqual(NAMESPACES.toSorted());
	});

	it("ends its copy when the hub opens, even with nothing left to upgrade", async () => {
		await earlierHub();
		vi.spyOn(HubIdentity, "loadOrCreate").mockRejectedValueOnce(new Error("DYTEST fault"));
		expect((await refusal(openWithoutLast())).code).toBe("IDENTITY_UNAVAILABLE");
		now += DAY;
		const session = await openWithoutLast();
		expect(states()).toEqual([String(T0 + DAY)]);
		// The session can have written since, so a later migration has a copy of its own.
		await session.store.migrate(LAST);
		expect(namespaces(copies())).toEqual([FIRST, LAST].toSorted());
	});

	const shortages: [string, Parameters<typeof insteadOf>[1]][] = [
		[
			"in a statement that is undone alone",
			(run, db) => {
				full(db);
				run();
			},
		],
		[
			"in a statement that undoes the whole transaction",
			(run, db) => {
				run("CREATE TABLE full_rows(b BLOB);");
				full(db);
				run("INSERT INTO full_rows VALUES (zeroblob(100000));");
			},
		],
		[
			"at the commit",
			(run, db) => {
				run();
				// FTS5 writes the words of a transaction only when it commits.
				run(
					"INSERT INTO content_parsed_fts(rowid,scope_token,cleaned_body) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<4000) SELECT i,'scope','word' || i FROM n;",
				);
				full(db);
			},
		],
	];
	it.each(shortages)(
		"that runs out of disk space %s says so, and goes on once there is some",
		async (_when, shortage) => {
			await earlierHub();
			const short = insteadOf("chatcontent", shortage);
			const error = await refusal(f.open({ clock }));
			expect([error.code, error.message, error.cause]).toEqual([
				"STORE_UNAVAILABLE",
				NO_ROOM,
				undefined,
			]);
			expect(states()).toEqual(["unfinished"]);
			short.mockRestore();
			await openAndClose();
			expect(states()).toEqual([String(T0)]);
		},
	);

	const kills: [string, string[], (kill: () => never) => void][] = [
		[
			"while it writes the copy",
			["partial"],
			(kill) => {
				vi.spyOn(fs, "copyFileSync").mockImplementation((source, target) => {
					writeFileSync(target, readFileSync(source).subarray(0, 8192));
					kill();
				});
			},
		],
		["before its first change", ["unfinished"], (kill) => failingAt(FIRST, kill)],
		["between two schemas", ["unfinished"], (kill) => failingAt("chatcontent", kill)],
		[
			"after its last change",
			["unfinished"],
			(kill) => vi.spyOn(HubIdentity, "loadOrCreate").mockImplementation(kill),
		],
		[
			"while its copy gets a time",
			["unfinished"],
			(kill) => {
				const rename = fs.renameSync;
				vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
					if (path.basename(String(to)).includes(`-${T0}-`)) kill();
					rename(from, to);
				});
			},
		],
	];
	it.each(kills)("killed %s goes on with room for one copy", async (_when, left, arm) => {
		const hubId = await earlierHub();
		await killedStart(arm);
		expect(states()).toEqual(left);
		const [interrupted] = copies() as [string];
		roomForOneCopy();
		now += DAY;
		await openAndClose();
		const [kept, ...more] = copies() as [string];
		expect(more).toEqual([]);
		expect(states()).toEqual([String(T0 + DAY)]);
		if (left[0] === "unfinished")
			expect(kept).toBe(interrupted.replace("unfinished", String(T0 + DAY)));
		expect(await inCopy(kept)).toEqual({ hubId, namespaces: EARLIER.toSorted() });
		expect(Object.keys(contents().ledgers)).toEqual(NAMESPACES.toSorted());
	});
});

describe("without an upgrade", () => {
	it.each(["core", "devices"])(
		"makes neither a copy nor the folder on a first run stopped at %s, its retry or a reopen",
		async (stopped) => {
			const spy = vi.spyOn(HubStore.prototype, "migrate").mockImplementation(function (
				this: HubStore,
				namespace: string,
			) {
				return namespace === stopped
					? Promise.reject(new Error("DYTEST first run fault"))
					: migrateStore.call(this, namespace);
			});
			expect((await refusal(f.open())).code).toBe("STORE_UNAVAILABLE");
			spy.mockRestore();
			for (let open = 0; open < 3; open++) {
				await openAndClose();
				expect(listing(f.folder)).toEqual(["draftyak.db", "run"]);
			}
		},
	);

	it("copies before a later migration of the session, and removes that copy on request", async () => {
		const session = await openWithoutLast();
		expect(session.store.removeSnapshots()).toBe(0);
		expect(await session.store.migrate(LAST)).toEqual(["0001_chat", "0002_message_tokens"]);
		expect(namespaces(copies())).toEqual([LAST]);
		expect(session.store.removeSnapshots()).toBe(1);
		expect(copies()).toEqual([]);
	});

	it.each([
		["SQLITE_FULL", NO_ROOM],
		["SQLITE_IOERR_SHMSIZE", NO_ROOM],
		// Windows answers with this one when the -shm file finds no room, but for other reasons too.
		["SQLITE_IOERR_TRUNCATE", "STORE_UNAVAILABLE"],
	])(
		"names a full disk when SQLite can't open the database, but only for a code that means it (%s)",
		async (code, message) => {
			await earlierHub();
			const pragma = Database.prototype.pragma;
			vi.spyOn(Database.prototype, "pragma").mockImplementation(function (
				this: Database.Database,
				source,
				options,
			) {
				if (this.name === f.database && source === "auto_vacuum = INCREMENTAL")
					throw Object.assign(new Error(`DYTEST-PRIVATE ${f.folder}`), { code });
				return pragma.call(this, source, options);
			});
			const key = f.key();
			const error = await refusal(f.open({ clock, masterKey: key }));
			expect([error.code, error.message, error.cause]).toEqual([
				"STORE_UNAVAILABLE",
				message,
				undefined,
			]);
			expectErased(key);
			vi.restoreAllMocks();
			await openAndClose();
		},
	);

	it("writes nothing for a wrong key", async () => {
		await earlierHub();
		const before = digest(f.database);
		const wrong = f.otherKey();
		expect((await refusal(f.open({ clock, masterKey: wrong }))).code).toBe("UNLOCK_REFUSED");
		expectErased(wrong);
		expect(digest(f.database)).toBe(before);
		expect(listing(f.folder)).toEqual(["draftyak.db", "run"]);
	});

	it("takes copies without their database for a lost hub", async () => {
		await earlierHub();
		await openAndClose();
		const names = copies();
		rmSync(f.database);
		const key = f.key();
		expect((await refusal(f.open({ clock, masterKey: key }))).code).toBe("HUB_STATE_INCOMPLETE");
		expectErased(key);
		expect(listing(f.folder)).toEqual(["run", "snapshots"]);
		expect(copies()).toEqual(names);
	});
});

describe("a copy that can't be made", () => {
	const faults: [string, () => void, string?][] = [
		["the disk is full", () => vi.spyOn(fs, "copyFileSync").mockImplementation(diskFull), NO_ROOM],
		[
			"the copy can't be flushed",
			() =>
				vi.spyOn(fs, "fsyncSync").mockImplementation(() => {
					throw new Error(`DYTEST-PRIVATE ${f.folder}`);
				}),
		],
		[
			"the copy differs",
			() => {
				const copy = fs.copyFileSync;
				vi.spyOn(fs, "copyFileSync").mockImplementation((source, target, mode) => {
					copy(source, target, mode);
					fs.appendFileSync(target, "x");
				});
			},
		],
	];
	it.each(faults)(
		"stops the upgrade when %s, and the next open repeats it",
		async (_name, fault, message) => {
			await earlierHub();
			fault();
			await refusedUpgrade(message);
			await refusedUpgrade(message);
			vi.restoreAllMocks();
			expect(copies()).toEqual([]);
			await openAndClose();
			expect(namespaces(copies())).toEqual([FIRST]);
		},
	);

	it.each(["link", "file"])("refuses a %s in place of its folder", async (kind) => {
		await earlierHub();
		const target = f.scratch();
		if (kind === "link") symlinkSync(target, folder(), "junction");
		else writeFileSync(folder(), "");
		await refusedUpgrade();
		expect(listing(target)).toEqual([]);
		unlinkSync(folder());
		await openAndClose();
		expect(namespaces(copies())).toEqual([FIRST]);
	});

	it("refuses a folder replaced after the open admitted it", async () => {
		await earlierHub();
		mkdirSync(folder(), { mode: 0o700 });
		let replaced = 0;
		vi.spyOn(HubStore.prototype, "migrate").mockImplementation(function (
			this: HubStore,
			namespace: string,
		) {
			if (namespace === FIRST) {
				// Moved, not removed: the new folder can't get the old one's identity.
				renameSync(folder(), path.join(f.scratch(), "admitted"));
				mkdirSync(folder(), { mode: 0o700 });
				replaced++;
			}
			return migrateStore.call(this, namespace);
		});
		await refusedUpgrade();
		expect(replaced).toBe(1);
		expect(copies()).toEqual([]);
	});

	it("refuses a folder that others can enter", { tags: ["requires:posix"] }, async () => {
		await earlierHub();
		mkdirSync(folder());
		for (const mode of [0o750, 0o705]) {
			chmodSync(folder(), mode);
			await refusedUpgrade();
		}
		chmodSync(folder(), 0o700);
		await openAndClose();
		expect(namespaces(copies())).toEqual([FIRST]);
	});
});

describe("a folder that can't be used", () => {
	/** A start with nothing to upgrade logs the folder and opens; a removal request still refuses. */
	async function opensBesideIt(): Promise<void> {
		const logged: ExtensionLogEntry[] = [];
		const session = await openWithoutLast({ log: (entry) => logged.push(entry) });
		expect(logged).toEqual([EXPIRY_FAILED]);
		expect(() => session.store.removeSnapshots()).toThrow(new SnapshotError("directory"));
		await expect(session.store.migrate(LAST)).rejects.toThrow(new SnapshotError("directory"));
		await session.close();
	}

	it.each(["link", "file"])("stops no start that needs no copy: a %s", async (kind) => {
		await (await openWithoutLast()).close();
		const target = f.scratch();
		if (kind === "link") symlinkSync(target, folder(), "junction");
		else writeFileSync(folder(), "");
		await opensBesideIt();
		expect(listing(target)).toEqual([]);
	});

	it("stops no start that needs no copy: one that others can enter", {
		tags: ["requires:posix"],
	}, async () => {
		await (await openWithoutLast()).close();
		mkdirSync(folder());
		chmodSync(folder(), 0o755);
		await opensBesideIt();
		expect(copies()).toEqual([]);
	});
});

describe("expiry", () => {
	it("removes copies at the first open more than seven days later", async () => {
		await earlierHub();
		await openAndClose();
		await openDaily(7);
		expect(namespaces(copies())).toEqual([FIRST]);
		now += 1;
		await openAndClose();
		expect(copies()).toEqual([]);
		expect(SNAPSHOT_RETENTION_MS).toBe(7 * DAY);
	});

	it("keeps the copy of an unfinished upgrade until seven days after its end", async () => {
		await earlierHub();
		const fault = failingAt("challenges");
		expect(await failedStart()).toEqual([FIRST]);
		const names = copies();
		for (let start = 0; start < 9; start++) {
			now += DAY;
			await failedStart();
		}
		expect(copies()).toEqual(names);
		fault.mockRestore();
		await openAndClose();
		await openDaily(7);
		expect(namespaces(copies())).toEqual([FIRST]);
		now += 1;
		await openAndClose();
		expect(copies()).toEqual([]);
	});

	it("removes an expired copy before an upgrade needs its room", async () => {
		await earlierHub();
		await (await openWithoutLast()).close();
		expect(namespaces(copies())).toEqual([FIRST]);
		for (let day = 0; day < 7; day++) {
			now += DAY;
			await (await openWithoutLast()).close();
		}
		now += 1;
		const attempts = roomForOneCopy();
		await openAndClose();
		expect(attempts).toHaveBeenCalledTimes(1);
		expect(namespaces(copies())).toEqual([LAST]);
	});

	it("logs a failure without content and still upgrades and opens the hub", async () => {
		const hubId = await earlierHub();
		await (await openWithoutLast()).close();
		for (let day = 0; day < 7; day++) {
			now += DAY;
			await (await openWithoutLast()).close();
		}
		const [expired] = copies();
		now += 1;
		const fault = vi.spyOn(fs, "unlinkSync").mockImplementation(() => {
			throw new Error(`DYTEST-PRIVATE ${f.folder}`);
		});
		const logged: ExtensionLogEntry[] = [];
		const log = (entry: ExtensionLogEntry): void => {
			logged.push(entry);
			throw new Error("DYTEST failing sink");
		};
		const session = await f.open({ clock, log });
		expect(session.hubId).toBe(hubId);
		await session.close();
		expect(logged).toEqual([EXPIRY_FAILED]);
		const names = copies();
		expect(names).toContain(expired);
		expect(namespaces(names)).toEqual([FIRST, LAST].toSorted());
		fault.mockRestore();
		await openAndClose();
		expect(copies()).toEqual(names.filter((name) => name !== expired));
	});
});
