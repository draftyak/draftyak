import { createHash } from "node:crypto";
import fs, {
	chmodSync,
	copyFileSync,
	lstatSync,
	mkdirSync,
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
import { HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
import { SNAPSHOT_RETENTION_MS } from "../../src/store/snapshots.ts";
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

type Namespace = keyof typeof HUB_NAMESPACES;
const NAMESPACES = Object.keys(HUB_NAMESPACES) as Namespace[];
// An earlier hub stops before the outbox; opening it now has to apply the rest.
const EARLIER = NAMESPACES.slice(0, NAMESPACES.indexOf("outbox"));
const PENDING = NAMESPACES.slice(EARLIER.length);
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

/** Stops every upgrade at the challenges, the second pending namespace, until it is restored. */
function failingChallenges() {
	expect(PENDING.slice(0, 2)).toEqual(["outbox", "challenges"]);
	const exec = Database.prototype.exec;
	return vi.spyOn(Database.prototype, "exec").mockImplementation(function (
		this: Database.Database,
		sql: string,
	) {
		if (this.name === f.database && sql.includes("CREATE TABLE approval_challenges"))
			throw new Error("DYTEST-PRIVATE migration fault");
		return exec.call(this, sql);
	});
}

/** The namespaces with a copy after a start whose upgrade failed. */
async function failedStart(): Promise<(string | undefined)[]> {
	expect((await refusal(f.open({ clock }))).code).toBe("STORE_UNAVAILABLE");
	return namespaces(copies());
}

describe("an upgrade", () => {
	it("keeps one verified copy for each namespace it changes, taken before that change", async () => {
		const hubId = await earlierHub();
		const session = await f.open({ clock });
		expect(session.hubId).toBe(hubId);
		session.store.read((db) => session.audit.verify(db));
		expect(Object.keys(session.store.read(ledgers))).toEqual(NAMESPACES.toSorted());
		await session.close();
		expect(listing(f.folder)).toEqual(["draftyak.db", "run", "snapshots"]);
		const names = copies();
		expect(namespaces(names)).toEqual(PENDING.toSorted());
		const scratch = f.scratch();
		for (const [index, namespace] of PENDING.entries()) {
			const name = names.find((candidate) => COPY.exec(candidate)?.[1] === namespace) as string;
			expect(COPY.exec(name)?.[2]).toBe(String(T0));
			// Opened elsewhere: an open puts its -wal file beside the database.
			const filename = path.join(scratch, `${namespace}.db`);
			copyFileSync(path.join(folder(), name), filename);
			const key = f.key();
			const copy = new HubStore({ filename, nativeBinding, masterKey: key });
			try {
				expect(Object.keys(copy.read(ledgers))).toEqual(
					[...EARLIER, ...PENDING.slice(0, index)].toSorted(),
				);
				const identity = await HubIdentity.loadExisting(copy, key);
				identity.lock();
				expect(identity.hubId).toBe(hubId);
			} finally {
				copy.close();
			}
		}
		await openAndClose();
		expect(copies()).toEqual(names);
	});

	it("keeps its copies to the owner, even of a database others can read", {
		tags: ["requires:posix"],
	}, async () => {
		await earlierHub();
		chmodSync(f.database, 0o644);
		await openAndClose();
		expect(lstatSync(folder()).mode & 0o777).toBe(0o700);
		expect(namespaces(copies())).toEqual(PENDING.toSorted());
		for (const name of copies())
			expect(lstatSync(path.join(folder(), name)).mode & 0o777).toBe(0o600);
	});

	it("keeps no copy of a namespace that fails, however often the hub starts", async () => {
		await earlierHub();
		const fault = failingChallenges();
		for (let start = 0; start < 3; start++) expect(await failedStart()).toEqual(["outbox"]);
		fault.mockRestore();
		await openAndClose();
		expect(namespaces(copies())).toEqual(PENDING.toSorted());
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
		const session = await f.open({ clock });
		expect(session.store.removeSnapshots()).toBe(0);
		expect(await session.store.migrate("rawcontent")).toContain("0001_raw");
		expect(namespaces(copies())).toEqual(["rawcontent"]);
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
			expect(namespaces(copies())).toEqual(PENDING.toSorted());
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
		expect(namespaces(copies())).toEqual(PENDING.toSorted());
	});

	it("refuses a folder replaced after the open admitted it", async () => {
		await earlierHub();
		mkdirSync(folder(), { mode: 0o700 });
		let replaced = 0;
		vi.spyOn(HubStore.prototype, "migrate").mockImplementation(function (
			this: HubStore,
			namespace: string,
		) {
			if (namespace === PENDING[0]) {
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
		expect(namespaces(copies())).toEqual(PENDING.toSorted());
	});
});

describe("expiry", () => {
	it("removes copies at the first open more than seven days later", async () => {
		await earlierHub();
		await openAndClose();
		const names = copies();
		expect(names).toHaveLength(PENDING.length);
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
		failingChallenges();
		expect(await failedStart()).toEqual(["outbox"]);
		now = T0 + SNAPSHOT_RETENTION_MS;
		expect(await failedStart()).toEqual(["outbox"]);
		now += 1;
		expect(await failedStart()).toEqual([]);
	});

	it("removes an expired copy before an upgrade that needs its room", async () => {
		await earlierHub();
		const fault = failingChallenges();
		expect(await failedStart()).toEqual(["outbox"]);
		fault.mockRestore();
		const rest = PENDING.slice(1);
		const copy = fs.copyFileSync;
		vi.spyOn(fs, "copyFileSync").mockImplementation((source, target, mode) => {
			if (copies().length === rest.length) diskFull();
			copy(source, target, mode);
		});
		now = T0 + SNAPSHOT_RETENTION_MS + 1;
		await openAndClose();
		expect(namespaces(copies())).toEqual(rest.toSorted());
	});

	it("logs a failure without content and still upgrades and opens the hub", async () => {
		const hubId = await earlierHub();
		const stopped = failingChallenges();
		expect(await failedStart()).toEqual(["outbox"]);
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
		expect(logged).toEqual([
			{ module: "hub", level: "warn", action: "snapshots.expiry_failed", refs: {} },
		]);
		const names = copies();
		expect(names).toContain(expired);
		expect(namespaces(names)).toEqual(PENDING.toSorted());
		fault.mockRestore();
		await openAndClose();
		expect(copies()).toEqual(names.filter((name) => name !== expired));
	});
});
