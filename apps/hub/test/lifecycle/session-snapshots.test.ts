import { createHash } from "node:crypto";
import fs, {
	chmodSync,
	copyFileSync,
	linkSync,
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
const COPY = /^pre-migration-([a-z]+)-([0-9]+)-[0-9A-HJKMNP-TV-Z]{26}\.db$/;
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

/** The upgrade stops before any migration, says nothing else and gives the key and folder back. */
async function refusedUpgrade(): Promise<void> {
	const before = contents();
	const key = f.key();
	const error = await refusal(f.open({ clock, masterKey: key }));
	expect([error.code, error.message, error.cause]).toEqual([
		"STORE_UNAVAILABLE",
		"STORE_UNAVAILABLE",
		undefined,
	]);
	expectErased(key);
	expect(contents()).toEqual(before);
}

async function openAndClose(): Promise<void> {
	await (await f.open({ clock })).close();
}

const diskFull = (): never => {
	throw Object.assign(new Error(`DYTEST-PRIVATE ${f.folder}`), { code: "ENOSPC" });
};

/** Stops every upgrade at the first file of this namespace until it is restored. */
function failingAt(namespace: Namespace) {
	const [file] = readdirSync(FOLDERS[namespace]).toSorted();
	const faulty = readFileSync(path.join(FOLDERS[namespace], file as string), "utf8");
	const exec = Database.prototype.exec;
	return vi.spyOn(Database.prototype, "exec").mockImplementation(function (
		this: Database.Database,
		sql: string,
	) {
		if (this.name === f.database && sql === faulty)
			throw new Error("DYTEST-PRIVATE migration fault");
		return exec.call(this, sql);
	});
}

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
		const copy = fs.copyFileSync;
		vi.spyOn(fs, "copyFileSync").mockImplementation((source, target, mode) => {
			if (copies().length > 0) diskFull();
			copy(source, target, mode);
		});
		await openAndClose();
		expect(namespaces(copies())).toEqual([FIRST]);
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
			for (let start = 0; start < 2; start++) {
				await failedStart();
				expect(copies()).toEqual(names);
			}
			expect(await inCopy(names[0] as string)).toEqual({ hubId, namespaces: EARLIER.toSorted() });
			fault.mockRestore();
			await openAndClose();
			// The finished upgrade began at the namespace that failed.
			expect(namespaces(copies())).toEqual([FIRST, stopped].toSorted());
			expect(copies()).toEqual(expect.arrayContaining(names));
		},
	);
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
		expect(await session.store.migrate(LAST)).toEqual([
			"0001_sync_state",
			"0002_rescans",
			"0003_bodies",
			"0004_prefetch",
		]);
		expect(namespaces(copies())).toEqual([LAST]);
		expect(session.store.removeSnapshots()).toBe(1);
		expect(copies()).toEqual([]);
	});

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
	const faults: [string, () => void][] = [
		["the disk is full", () => vi.spyOn(fs, "copyFileSync").mockImplementation(diskFull)],
		["the copy can't be flushed", () => vi.spyOn(fs, "fsyncSync").mockImplementation(diskFull)],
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
		async (_name, fault) => {
			await earlierHub();
			fault();
			await refusedUpgrade();
			await refusedUpgrade();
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
		const names = copies();
		expect(names).toHaveLength(1);
		now = T0 + SNAPSHOT_RETENTION_MS;
		await openAndClose();
		expect(copies()).toEqual(names);
		now += 1;
		await openAndClose();
		expect(copies()).toEqual([]);
		expect(SNAPSHOT_RETENTION_MS).toBe(7 * 24 * 60 * 60_000);
	});

	it("removes the copy of an upgrade that is still refused seven days later", async () => {
		await earlierHub();
		failingAt("challenges");
		expect(await failedStart()).toEqual([FIRST]);
		now = T0 + SNAPSHOT_RETENTION_MS;
		expect(await failedStart()).toEqual([FIRST]);
		now += 1;
		expect(await failedStart()).toEqual([]);
	});

	it("removes an expired copy before an upgrade that needs its room", async () => {
		await earlierHub();
		const fault = failingAt("challenges");
		expect(await failedStart()).toEqual([FIRST]);
		fault.mockRestore();
		const copy = fs.copyFileSync;
		vi.spyOn(fs, "copyFileSync").mockImplementation((source, target, mode) => {
			if (copies().length > 0) diskFull();
			copy(source, target, mode);
		});
		now = T0 + SNAPSHOT_RETENTION_MS;
		expect(await failedStart()).toEqual([FIRST]);
		now += 1;
		await openAndClose();
		expect(namespaces(copies())).toEqual(["challenges"]);
	});

	it("logs a failure without content and still upgrades and opens the hub", async () => {
		const hubId = await earlierHub();
		const stopped = failingAt("challenges");
		expect(await failedStart()).toEqual([FIRST]);
		stopped.mockRestore();
		const [expired] = copies();
		now = T0 + SNAPSHOT_RETENTION_MS + 1;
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
		expect(namespaces(names)).toEqual([FIRST, "challenges"].toSorted());
		fault.mockRestore();
		await openAndClose();
		expect(copies()).toEqual(names.filter((name) => name !== expired));
	});
});

describe("a copy that an interrupted backup left", () => {
	const NAME = ".backup-image-a1B2c3";
	const leave = (): string => {
		const copy = path.join(f.folder, NAME, "image.db");
		mkdirSync(path.dirname(copy), { mode: 0o700 });
		writeFileSync(copy, "DYTEST-PRIVATE", { mode: 0o600 });
		return copy;
	};

	it("is removed before an upgrade that needs its room", async () => {
		await earlierHub();
		leave();
		const copy = fs.copyFileSync;
		vi.spyOn(fs, "copyFileSync").mockImplementation((source, target, mode) => {
			if (listing(f.folder).includes(NAME)) diskFull();
			copy(source, target, mode);
		});
		await openAndClose();
		expect(listing(f.folder)).toEqual(["draftyak.db", "run", "snapshots"]);
		expect(namespaces(copies())).toEqual([FIRST]);
	});

	it("is removed although old copies can't be", async () => {
		await (await openWithoutLast()).close();
		writeFileSync(folder(), "");
		leave();
		const logged: ExtensionLogEntry[] = [];
		await (await openWithoutLast({ log: (entry) => logged.push(entry) })).close();
		expect(logged).toEqual([EXPIRY_FAILED]);
		expect(listing(f.folder)).toEqual(["draftyak.db", "run", "snapshots"]);
	});

	it("that can't be removed stops no start, and goes with a later one", async () => {
		const hubId = await earlierHub();
		const second = path.join(f.scratch(), "second-name");
		linkSync(leave(), second);
		const session = await f.open({ clock });
		expect(session.hubId).toBe(hubId);
		await session.close();
		expect(listing(path.join(f.folder, NAME))).toEqual(["image.db"]);
		rmSync(second);
		await openAndClose();
		expect(listing(f.folder)).toEqual(["draftyak.db", "run", "snapshots"]);
	});

	it("stays with a wrong key, and where the hub's own database is lost", async () => {
		await earlierHub();
		leave();
		expect((await refusal(f.open({ clock, masterKey: f.otherKey() }))).code).toBe("UNLOCK_REFUSED");
		rmSync(f.database);
		expect((await refusal(f.open({ clock }))).code).toBe("HUB_STATE_INCOMPLETE");
		expect(listing(path.join(f.folder, NAME))).toEqual(["image.db"]);
	});
});
