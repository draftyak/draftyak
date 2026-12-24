import fs, {
	appendFileSync,
	copyFileSync,
	linkSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionLogEntry } from "../../src/extensions/registry.ts";
import { HubIdentity } from "../../src/identity/hub-key.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { MasterKey } from "../../src/kernel/master-key.ts";
import { HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
import { UNFINISHED_DATABASE } from "../../src/lifecycle/first-run.ts";
import { type HubSessionError, openHubSession } from "../../src/lifecycle/session.ts";
import { HubStore } from "../../src/store/store.ts";
import { FIRST_RUN_STEPS, LAST_STEP, UNFINISHED_STEPS, watchDatabase } from "./first-run-steps.ts";
import {
	digest,
	expectErased,
	listing,
	nativeBinding,
	refusal,
	type SessionFixture,
	sessionFixture,
} from "./session-helpers.ts";

const DATABASE = "draftyak.db";
const RESTARTED: ExtensionLogEntry = {
	module: "hub",
	level: "warn",
	action: "first_run.restarted",
	refs: {},
};
const EMPTY =
	"Database was never initialized; remove this unused empty database before creating it again";
const INCOMPLETE =
	"Audit storage is missing or incomplete. Restore a valid backup; remove and recreate the database only if it was never used.";

let f: SessionFixture;
let aside: string;
let logged: ExtensionLogEntry[];
const log = (entry: ExtensionLogEntry): void => {
	logged.push(entry);
};
beforeEach(() => {
	f = sessionFixture("draftyak-first-run-");
	aside = path.join(f.folder, UNFINISHED_DATABASE);
	logged = [];
});
afterEach(async () => {
	vi.restoreAllMocks();
	await f.remove();
});

/** Every name in the folder with its content, the empty lock file's folder aside. */
const contents = (folder = f.folder): Record<string, string> =>
	Object.fromEntries(
		readdirSync(folder)
			.filter((name) => name !== "run")
			.map((name) => {
				const file = path.join(folder, name);
				return [name, lstatSync(file).isFile() ? digest(file) : listing(file).join()];
			}),
	);
/** A database that this key opens, with these schemas and nothing else in it. */
async function database(
	filename: string,
	masterKey: MasterKey,
	...namespaces: string[]
): Promise<HubStore> {
	const store = new HubStore({
		filename,
		nativeBinding,
		masterKey,
		create: true,
		migrations: HUB_NAMESPACES,
	});
	for (const namespace of namespaces) await store.migrate(namespace);
	return store;
}
/** What a start leaves that stopped right after it set the database up. */
async function stopped(filename = f.database, key = f.key()): Promise<void> {
	(await database(filename, key)).close();
}
/** The start makes a hub, says at most this about it, and the next one opens the same hub. */
async function starts(entries: ExtensionLogEntry[] = [RESTARTED], folder = f.folder) {
	logged = [];
	const session = await f.open({ folder, log });
	session.store.read((db) => session.audit.verify(db));
	const { hid } = session;
	await session.close();
	expect(logged).toEqual(entries);
	const again = await f.open({ folder, log });
	expect(again.hid).toBe(hid);
	await again.close();
	expect(logged).toEqual(entries);
	return hid;
}
async function refused(message: string, code = "FIRST_RUN_INTERRUPTED"): Promise<void> {
	const key = f.key();
	const error = await refusal(f.open({ masterKey: key, log }));
	expect([error.code, error.message, error.cause]).toEqual([code, message, undefined]);
	expectErased(key);
	expect(logged).toEqual([]);
}
const failing = (code: string) => (): never => {
	throw Object.assign(new Error(`DYTEST-PRIVATE ${f.folder}`), { code });
};

describe("a first start that ends after any of its steps", () => {
	it("is finished by the next one, and only a database without a schema goes aside", async () => {
		const unfinished = UNFINISHED_STEPS.slice(0, -1);
		const others = FIRST_RUN_STEPS.filter(
			(step) => step.startsWith("insert") && !/_lock$/.test(step),
		);
		const kept = [...unfinished, others[0], others[1], others.at(-1), LAST_STEP];
		const copies: { step: string; folder: string }[] = [];
		const steps: string[] = [];
		const restore = watchDatabase(f.database, (step) => {
			steps.push(step);
			if (!kept.includes(step)) return;
			const folder = f.scratch();
			// Ending a process leaves its files as they are at this moment.
			for (const name of readdirSync(f.folder))
				if (name.startsWith(DATABASE))
					copyFileSync(path.join(f.folder, name), path.join(folder, name));
			copies.push({ step, folder });
		});
		const first = await f.open({ log }).finally(restore);
		await first.close();
		expect(steps).toEqual(FIRST_RUN_STEPS);
		expect(logged).toEqual([]);
		expect(copies.map(({ step }) => step)).toEqual(kept);
		for (const { step, folder } of copies) {
			logged = [];
			const session = await f.open({ folder, log });
			session.store.read((db) => session.audit.verify(db));
			await session.close();
			const again = unfinished.includes(step);
			expect({ step, logged, names: listing(folder), same: session.hid === first.hid }).toEqual({
				step,
				logged: again ? [RESTARTED] : [],
				names: again ? [DATABASE, UNFINISHED_DATABASE, "run"] : [DATABASE, "run"],
				same: step === LAST_STEP,
			});
		}
	});
});

describe("an interrupted first start", () => {
	it("leaves an empty file, which goes aside", async () => {
		writeFileSync(f.database, "");
		await starts();
		expect(listing(f.folder)).toEqual([DATABASE, UNFINISHED_DATABASE, "run"]);
		expect(lstatSync(aside).size).toBe(0);
	});

	it("can leave the journal of its first write beside the empty file", async () => {
		const raw = new Database(f.database, { nativeBinding });
		raw.exec("BEGIN; CREATE TABLE first(id)");
		const journal = readFileSync(`${f.database}-journal`);
		expect(lstatSync(f.database).size).toBe(0);
		raw.exec("ROLLBACK");
		raw.close();
		rmSync(f.database);
		writeFileSync(f.database, "");
		writeFileSync(`${f.database}-journal`, journal);
		const { renameSync } = fs;
		const moves: string[][] = [];
		vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
			moves.push(listing(f.folder));
			renameSync(from, to);
		});
		await starts();
		// No new database can ever find it.
		expect(moves).toEqual([[DATABASE, "run"]]);
		expect(listing(f.folder)).toEqual([DATABASE, UNFINISHED_DATABASE, "run"]);
	});

	it("can leave its first page and the journal that takes it back", async () => {
		await stopped();
		// A valid header without records: the file had no page before this write.
		const journal = Buffer.alloc(512);
		Buffer.from("d9d505f920a163d7", "hex").copy(journal);
		journal.writeUInt32BE(512, 20);
		journal.writeUInt32BE(4096, 24);
		writeFileSync(`${f.database}-journal`, journal);
		await starts();
		expect(listing(f.folder)).toEqual([DATABASE, UNFINISHED_DATABASE, "run"]);
	});

	it("is finished once, whichever of two starts comes first", async () => {
		await stopped();
		const results = await Promise.allSettled([f.open({ log }), f.open({ log })]);
		expect(results.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
		const [, second] = results as [unknown, PromiseRejectedResult];
		expect((second.reason as HubSessionError).code).toBe("SESSION_ACTIVE");
		expect(logged).toEqual([RESTARTED]);
	});

	it("says so in one fixed entry, and a sink that fails stops nothing", async () => {
		await stopped();
		const session = await f.open({
			log: (entry) => {
				log(entry);
				throw new Error("DYTEST failing sink");
			},
		});
		await session.close();
		expect(logged).toEqual([RESTARTED]);
		expect(Object.isFrozen(logged[0]) && Object.isFrozen(logged[0]?.refs)).toBe(true);
	});

	it("keeps only the last of several leftovers", async () => {
		for (const [interrupt, size] of [
			[() => stopped(), 4096],
			[async () => writeFileSync(f.database, ""), 0],
			[() => stopped(), 4096],
		] as const) {
			rmSync(f.database, { force: true });
			await interrupt();
			await starts();
			expect(listing(f.folder)).toEqual([DATABASE, UNFINISHED_DATABASE, "run"]);
			expect(lstatSync(aside).size).toBeGreaterThanOrEqual(size);
			expect(lstatSync(aside).size === 0).toBe(size === 0);
		}
	});
});

describe("a file that may have been a hub's", () => {
	it("stays when it has an identity but no audit storage", async () => {
		const key = f.key();
		const store = await database(f.database, key, "core");
		const identity = await HubIdentity.loadOrCreate(store, key);
		store.close();
		for (let start = 0; start < 2; start++) await refused(INCOMPLETE);
		expect(listing(f.folder)).toEqual([DATABASE, "run"]);
		const check = new HubStore({ filename: f.database, nativeBinding, masterKey: key });
		try {
			expect((await HubIdentity.loadExisting(check, key)).hid).toBe(identity.hid);
		} finally {
			check.close();
		}
	});

	it("is known by its main file alone once its first start is done", async () => {
		const { hid } = await f.open();
		const folder = f.scratch();
		// A hard stop, and another program removes the file with the latest changes.
		copyFileSync(f.database, path.join(folder, DATABASE));
		const session = await f.open({ folder, log });
		expect([session.hid, logged]).toEqual([hid, []]);
		await session.close();
		expect(listing(folder)).toEqual([DATABASE, "run"]);
	});

	/** The hub's first start ended right after its identity was written: this is what it left. */
	async function unfolded(): Promise<{ hid: string; folder: string }> {
		const folder = f.scratch();
		const { checkpoint } = HubStore.prototype;
		const fold = vi.spyOn(HubStore.prototype, "checkpoint").mockImplementationOnce(function (
			this: HubStore,
		) {
			for (const suffix of ["", "-wal", "-shm"])
				copyFileSync(`${f.database}${suffix}`, path.join(folder, `${DATABASE}${suffix}`));
			checkpoint.call(this);
		});
		const { hid } = await f.open();
		fold.mockRestore();
		expect(lstatSync(path.join(folder, DATABASE)).size).toBe(4096);
		return { hid, folder };
	}

	it("is known by its main file alone after the next start when the first one ended before", async () => {
		const { hid, folder } = await unfolded();
		const second = await f.open({ folder, log });
		const alone = f.scratch();
		copyFileSync(path.join(folder, DATABASE), path.join(alone, DATABASE));
		const third = await f.open({ folder: alone, log });
		expect([second.hid, third.hid, logged]).toEqual([hid, hid, []]);
	});

	it("opens all the same when a later start can't fold the log in", async () => {
		const { hid, folder } = await unfolded();
		const fold = vi
			.spyOn(HubStore.prototype, "checkpoint")
			.mockImplementationOnce(failing("SQLITE_FULL"));
		const session = await f.open({ folder, log });
		expect(session.hid).toBe(hid);
		expect(fold).toHaveBeenCalledTimes(1);
		expect(logged).toEqual([{ ...RESTARTED, action: "store.checkpoint_failed" }]);
	});

	it("stays the same hub when its first start couldn't fold the log in", async () => {
		const fold = vi
			.spyOn(HubStore.prototype, "checkpoint")
			.mockImplementationOnce(failing("SQLITE_FULL"));
		await refused(expect.stringMatching(/^Not enough disk space /), "IDENTITY_UNAVAILABLE");
		await starts([]);
		// The next starts found the identity and no log.
		expect(fold).toHaveBeenCalledTimes(1);
	});

	it("gets no other identity when it has an audit entry but lost its own", async () => {
		const session = await f.open();
		session.store.write((tx) =>
			session.audit.append(tx, {
				id: newId(1),
				at: 1,
				action: "hub.init",
				actor: { kind: "hub", id: null },
				refs: {},
			}),
		);
		session.store.write((tx) =>
			tx.run(
				"UPDATE main.hub_meta SET identity_wrapped=NULL,statement_wrapped=NULL,identity_cert=NULL",
			),
		);
		await session.close();
		for (let start = 0; start < 2; start++)
			await refused("IDENTITY_UNAVAILABLE", "IDENTITY_UNAVAILABLE");
		expect(listing(f.folder)).toEqual([DATABASE, "run"]);
	});

	it.each(["core", "devices", "jobs"])(
		"stays when it has the %s schema but no audit storage",
		async (namespace) => {
			(await database(f.database, f.key(), namespace)).close();
			for (let start = 0; start < 2; start++) await refused(INCOMPLETE);
			expect(listing(f.folder)).toEqual([DATABASE, "run"]);
		},
	);

	it("stays when the key is another one", async () => {
		await stopped(f.database, f.otherKey());
		const before = contents();
		await refused("UNLOCK_REFUSED", "UNLOCK_REFUSED");
		expect(contents()).toEqual(before);
	});

	it("stays when it is no database", async () => {
		writeFileSync(f.database, Buffer.alloc(8192, "DYTEST"));
		const before = contents();
		await refused("UNLOCK_REFUSED", "UNLOCK_REFUSED");
		expect(contents()).toEqual(before);
	});

	const signs = [
		"snapshots",
		"plugins",
		"plugin-data",
		"mk.recovery",
		".backup-image-restore-0",
		"ext-probe.db",
		"ext-probe.db-wal",
	];
	it.each(signs)("stays beside %s", async (sign) => {
		mkdirSync(path.join(f.folder, sign));
		writeFileSync(f.database, "");
		const before = contents();
		await refused(EMPTY);
		expect(contents()).toEqual(before);
		rmSync(f.database);
		await stopped();
		await refused(INCOMPLETE);
		expect(listing(f.folder)).toEqual([sign, DATABASE, "run"].toSorted());
	});

	it.each(signs)("gets no identity beside %s when it has only audit storage", async (sign) => {
		(await database(f.database, f.key(), "audit", "core")).close();
		mkdirSync(path.join(f.folder, sign));
		for (let start = 0; start < 2; start++)
			await refused("IDENTITY_UNAVAILABLE", "IDENTITY_UNAVAILABLE");
		expect(listing(f.folder)).toEqual([sign, DATABASE, "run"].toSorted());
		rmdirSync(path.join(f.folder, sign));
		await starts([]);
	});

	it("stays when it has more pages than an unused one", async () => {
		await stopped();
		// The later pages of a fold can be on the disk before the first one is.
		appendFileSync(f.database, Buffer.alloc(16 * 4096));
		for (let start = 0; start < 2; start++) await refused(INCOMPLETE);
		expect(listing(f.folder)).toEqual([DATABASE, "run"]);
	});

	it.each([
		["-wal", 0],
		["-shm", 0],
		["-journal", 4097],
	])("stays when it is empty beside a %s file of %i bytes", async (suffix, size) => {
		writeFileSync(f.database, "");
		writeFileSync(`${f.database}${suffix}`, Buffer.alloc(size));
		const before = contents();
		await refused(EMPTY);
		expect(contents()).toEqual(before);
	});

	it("stays when it is empty but has a second name", async () => {
		writeFileSync(f.database, "");
		linkSync(f.database, path.join(f.scratch(), "second"));
		await refused(EMPTY);
		expect(contents()).toEqual({ [DATABASE]: digest(f.database) });
	});
});

describe("an older file under the leftover's name", () => {
	const older: [string, () => Promise<void> | void][] = [
		[
			"a hub's database",
			async () => {
				const key = f.key();
				const store = await database(aside, key, "audit", "core");
				(await HubIdentity.loadOrCreate(store, key)).lock();
				store.close();
			},
		],
		["a database with a schema", async () => (await database(aside, f.key(), "audit")).close()],
		["another key's database", () => stopped(aside, f.otherKey())],
		[
			"a database with more pages than an unused one",
			async () => {
				await stopped(aside);
				appendFileSync(aside, Buffer.alloc(16 * 4096));
			},
		],
		["any other file", () => writeFileSync(aside, "DYTEST")],
		["a folder", () => void mkdirSync(aside)],
		[
			"a file with a second name",
			() => {
				writeFileSync(aside, "");
				linkSync(aside, path.join(f.scratch(), "second"));
			},
		],
		["a side file of its own", () => writeFileSync(`${aside}-wal`, "")],
	];
	it.each(older)("is never replaced when it is %s", async (_name, make) => {
		await make();
		const kept = listing(f.folder);
		const bytes = lstatSync(aside, { throwIfNoEntry: false })?.isFile() ? digest(aside) : "";
		for (const [interrupt, message] of [
			[() => writeFileSync(f.database, ""), EMPTY],
			[() => stopped(), INCOMPLETE],
		] as const) {
			rmSync(f.database, { force: true });
			await interrupt();
			await refused(message);
			expect(listing(f.folder)).toEqual([...kept, DATABASE, "run"].toSorted());
			// An open with the right key encrypts the first page again.
			if (!/database/.test(_name) && bytes) expect(digest(aside)).toBe(bytes);
		}
	});

	it("is replaced when a crash stopped the check of it", async () => {
		await stopped(aside);
		const held = new HubStore({ filename: aside, nativeBinding, masterKey: f.key() });
		const folder = f.scratch();
		for (const suffix of ["", "-wal", "-shm"])
			copyFileSync(`${aside}${suffix}`, path.join(folder, `${UNFINISHED_DATABASE}${suffix}`));
		held.close();
		writeFileSync(path.join(folder, DATABASE), "");
		await starts([RESTARTED], folder);
		expect(listing(folder)).toEqual([DATABASE, UNFINISHED_DATABASE, "run"]);
	});
});

describe("a move that fails", () => {
	const interruptions: [string, string, () => Promise<void> | void][] = [
		["an empty file", EMPTY, () => writeFileSync(f.database, "")],
		["a database", INCOMPLETE, () => stopped()],
	];
	it.each(interruptions)(
		"leaves %s in its place, and the next start repeats it",
		async (_n, message, make) => {
			await make();
			for (const code of ["EPERM", "EBUSY", "ENOSPC"]) {
				const rename = vi.spyOn(fs, "renameSync").mockImplementation(failing(code));
				await refused(message);
				expect(rename).toHaveBeenCalledTimes(1);
				expect(listing(f.folder)).toEqual([DATABASE, "run"]);
				rename.mockRestore();
			}
			await starts();
		},
	);

	it("keeps the empty file and its journal when the journal can't go", async () => {
		writeFileSync(f.database, "");
		writeFileSync(`${f.database}-journal`, "");
		const before = contents();
		const unlink = vi.spyOn(fs, "unlinkSync").mockImplementation(failing("EPERM"));
		await refused(EMPTY);
		expect(contents()).toEqual(before);
		unlink.mockRestore();
		await starts();
	});

	it("keeps a database that another program has open", async () => {
		await stopped();
		const reader = new HubStore({ filename: f.database, nativeBinding, masterKey: f.key() });
		try {
			await refused(INCOMPLETE);
			expect(listing(f.folder)).toEqual(expect.arrayContaining([DATABASE, `${DATABASE}-wal`]));
			expect(listing(f.folder)).not.toContain(UNFINISHED_DATABASE);
		} finally {
			reader.close();
		}
		await starts();
	});

	it("goes no further after a step that isn't durable", { tags: ["requires:posix"] }, async () => {
		writeFileSync(f.database, "");
		writeFileSync(`${f.database}-journal`, "");
		const flush = vi.spyOn(fs, "fsyncSync").mockImplementation(failing("EIO"));
		for (const left of [DATABASE, UNFINISHED_DATABASE]) {
			await refused(EMPTY);
			expect(listing(f.folder)).toEqual([left, "run"]);
		}
		flush.mockRestore();
		await starts([]);
	});
});

describe("a second interruption", () => {
	it("in the same start refuses and moves nothing more; the next start finishes", async () => {
		await stopped();
		const rename = vi.spyOn(fs, "renameSync");
		const pragma = Database.prototype.pragma;
		// The disk is full once the first file is aside: the new one stays empty.
		const full = vi.spyOn(Database.prototype, "pragma").mockImplementation(function (
			this: Database.Database,
			...values
		) {
			if (rename.mock.calls.length > 0 && String(values[0]).startsWith("auto_vacuum"))
				return failing("SQLITE_FULL")();
			return pragma.apply(this, values);
		});
		const key = f.key();
		expect((await refusal(f.open({ masterKey: key }))).code).toBe("STORE_UNAVAILABLE");
		expectErased(key);
		expect(rename).toHaveBeenCalledTimes(1);
		expect(listing(f.folder)).toEqual([DATABASE, UNFINISHED_DATABASE, "run"]);
		expect(lstatSync(f.database).size).toBe(0);
		full.mockRestore();
		await starts();
		expect(listing(f.folder)).toEqual([DATABASE, UNFINISHED_DATABASE, "run"]);
	});

	it("between the move and the new database is an ordinary first start", async () => {
		await stopped(aside);
		await starts([]);
		expect(listing(f.folder)).toEqual([DATABASE, UNFINISHED_DATABASE, "run"]);
	});
});

it("never moves a hub's database, whatever state its start is in", async () => {
	const hid = await starts([]);
	const rename = vi.spyOn(fs, "renameSync");
	writeFileSync(aside, "");
	expect(await starts([])).toBe(hid);
	expect(rename).not.toHaveBeenCalled();
	await expect(
		openHubSession({ folder: f.folder, nativeBinding, masterKey: f.otherKey() }),
	).rejects.toMatchObject({ code: "UNLOCK_REFUSED" });
	expect(rename).not.toHaveBeenCalled();
});
