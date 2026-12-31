import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CredentialVault } from "../../src/credentials/vault.ts";
import { systemClock } from "../../src/kernel/clock.ts";
import {
	entryMigrations,
	type HubComposition,
	type HubCompositionEntry,
} from "../../src/kernel/composition.ts";
import { admitDataFolder } from "../../src/kernel/data-directory.ts";
import type { MasterKey } from "../../src/kernel/master-key.ts";
import {
	CONTENT_NAMESPACES,
	HUB_NAMESPACES,
	migrateHubSchemas,
	migrateHubStore,
	openHubStore,
} from "../../src/kernel/namespaces.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";
import { BackupImageCopyError, copyBackupImageRows } from "../../src/recovery/backup-image-copy.ts";
import { installNativeBackup } from "../../src/recovery/backup-install.ts";
import {
	closeNativeBackupPreparation,
	type NativeBackupPreparation,
	prepareNativeBackup,
	resetNativeBackupAuthority,
} from "../../src/recovery/backup-restore.ts";
import { openRecoveryFile } from "../../src/recovery/recovery-code.ts";
import { openEncrypted, type SqliteDatabase } from "../../src/store/open.ts";
import { HubStore, type SqlReader, type SqlValue } from "../../src/store/store.ts";
import { example, exampleKinds, exampleValue, keyValue, provider } from "../credentials/helpers.ts";
import { addNote, noteModule, notes } from "../lifecycle/composition-helpers.ts";
import {
	digest,
	listing,
	nativeBinding,
	type SessionFixture,
	sessionFixture,
} from "../lifecycle/session-helpers.ts";
import { AuthorityResetFixture, NEW_PIN } from "./authority-reset-fixture.ts";
import { insertSyncedContent } from "./synced-content-rows.ts";

let f: SessionFixture;
beforeEach(() => {
	f = sessionFixture("draftyak-backup-module-");
});
afterEach(() => f.remove());

function entry(sql: string, namespace = "notes"): HubCompositionEntry {
	const migrations = f.scratch();
	writeFileSync(path.join(migrations, "0001_tables.sql"), sql);
	return { namespace, migrations };
}

describe("a backup image", () => {
	// With the hub's own tables, more objects than 256.
	const MANY = Array.from(
		{ length: 40 },
		(_, index) => `CREATE TABLE more_${index}(id INTEGER PRIMARY KEY) STRICT;`,
	).join("");
	const TABLES = `
		CREATE TABLE notes(
			id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL, weight REAL,
			size INTEGER NOT NULL GENERATED ALWAYS AS (length(body)) STORED
		) STRICT;
		CREATE TABLE note_links(
			digest BLOB NOT NULL, "order" INTEGER NOT NULL, note INTEGER NOT NULL REFERENCES notes(id),
			PRIMARY KEY(digest, "order")
		) STRICT, WITHOUT ROWID;
		CREATE INDEX note_links_note ON note_links(note);
		CREATE TRIGGER notes_fixed BEFORE UPDATE ON notes BEGIN
			SELECT RAISE(ABORT, 'A note is fixed');
		END;
		${MANY}`;
	const closing: { close(): unknown }[] = [];
	let key: MasterKey;
	/** The delivered synced content, which a source holds and an image doesn't. */
	let content: HubStore;
	beforeEach(async () => {
		key = f.key();
		const filename = path.join(f.folder, "content.db");
		const migrations = CONTENT_NAMESPACES;
		content = new HubStore({ filename, nativeBinding, masterKey: key, create: true, migrations });
		closing.push(content);
		for (const namespace of Object.keys(migrations)) await content.migrate(namespace);
	});
	afterEach(() => {
		for (const opened of closing.splice(0)) opened.close();
	});

	/** The hub's own state and the tables of these modules. */
	async function reference(name: string, ...entries: HubCompositionEntry[]): Promise<HubStore> {
		const filename = path.join(f.folder, name);
		const opened = openHubStore(
			{ filename, nativeBinding, masterKey: key, create: !existsSync(filename) },
			Object.assign({}, ...entries.map(entryMigrations)),
		);
		closing.push(opened);
		await migrateHubSchemas(opened);
		for (const { namespace } of entries) await opened.migrate(namespace);
		return opened;
	}
	/** A whole store as a hub with these modules keeps it. */
	async function storage(name: string, ...entries: HubCompositionEntry[]): Promise<HubStore> {
		const opened = await reference(name, ...entries);
		await migrateHubStore(opened);
		return opened;
	}
	function image(name = "image.db"): SqliteDatabase {
		const filename = path.join(f.folder, name);
		const opened = openEncrypted({ filename, nativeBinding, create: true }, key, "db");
		closing.push(opened);
		return opened;
	}
	function copy(
		source: HubStore,
		destination: SqliteDatabase,
		template: HubStore,
		namespace?: string,
	): void {
		source.write((tx) =>
			template.read((canonical) =>
				content.read((synced) =>
					copyBackupImageRows(tx, destination, canonical, synced, namespace),
				),
			),
		);
	}
	function refused(
		source: HubStore,
		template: HubStore,
		namespace: string | undefined,
		destination: SqliteDatabase,
	): void {
		expect(() => copy(source, destination, template, namespace)).toThrow(BackupImageCopyError);
		expect(destination.prepare("SELECT name FROM main.sqlite_schema").all()).toEqual([]);
	}
	const moduleRows = (store: HubStore) =>
		store.read((db) => ({
			notes: db.all("SELECT *,typeof(weight) AS type FROM main.notes ORDER BY id"),
			links: db.all('SELECT * FROM main.note_links ORDER BY digest,"order"'),
			ledger: db.all("SELECT * FROM main._migrations_notes"),
			lock: db.all("SELECT * FROM main._migrations_notes_lock"),
			sequences: db.all("SELECT * FROM main.sqlite_sequence ORDER BY name"),
		}));

	it("holds a module's tables as they are", async () => {
		const own = entry(TABLES);
		const source = await storage("source.db", own);
		const template = await reference("template.db", own);
		const digests = [randomBytes(32), randomBytes(32)];
		source.write((tx) => {
			insertSyncedContent(tx, "DYTEST-SYNCED-CONTENT");
			for (const [body, weight] of [
				["one", 0.1],
				["two", 5],
				["three", null],
				["gone", null],
			] as const)
				tx.run("INSERT INTO main.notes(body,weight) VALUES(?,?)", [body, weight]);
			tx.run("DELETE FROM main.notes WHERE body='gone'");
			// More than one page of rows, whose keys differ in either column.
			for (const linked of digests)
				for (let order = 1; order <= 12; order++)
					tx.run('INSERT INTO main.note_links(digest,"order",note) VALUES(?,?,?)', [
						linked,
						order,
						(order % 3) + 1,
					]);
		});
		const before = moduleRows(source);
		expect(before.links).toHaveLength(24);
		expect(before.notes).toMatchObject([
			{ weight: 0.1, type: "real", size: 3 },
			{ weight: 5, type: "real", size: 3 },
			{ weight: null, type: "null", size: 5 },
		]);
		const destination = image();
		copy(source, destination, template, "notes");
		expect(moduleRows(source)).toEqual(before);
		const names = destination.prepare("SELECT name FROM main.sqlite_schema").pluck().all();
		expect(names).toContain("note_links");
		expect(names).not.toContain("content_messages");
		closing.pop()?.close();

		const copied = await storage("image.db", own);
		expect(moduleRows(copied)).toEqual(before);
		expect(() => copied.write((tx) => tx.run("UPDATE main.notes SET body='x'"))).toThrow(
			"A note is fixed",
		);
		// A number once given stays given.
		copied.write((tx) => tx.run("INSERT INTO main.notes(body) VALUES('next')"));
		expect(moduleRows(copied).notes.at(-1)).toMatchObject({ id: 5, body: "next" });
	});

	it.each([
		["a table without a primary key", "CREATE TABLE notes(body TEXT NOT NULL) STRICT;"],
		["a virtual table", "CREATE VIRTUAL TABLE notes USING fts5(body);"],
		[
			"a view",
			"CREATE TABLE notes(id INTEGER PRIMARY KEY) STRICT; CREATE VIEW note_ids AS SELECT id FROM notes;",
		],
		["an index on a table of the hub", "CREATE INDEX notes_users ON users(created_at);"],
		[
			"a trigger on a table of the hub",
			"CREATE TRIGGER notes_users AFTER INSERT ON users BEGIN DELETE FROM jobs; END;",
		],
		[
			"a foreign key to a synced table",
			"CREATE TABLE notes(id INTEGER PRIMARY KEY, mail TEXT REFERENCES content_messages(id)) STRICT;",
		],
	])("is refused for a module with %s", async (_, sql) => {
		const own = entry(sql);
		const source = await storage("source.db", own);
		refused(source, await reference("template.db", own), "notes", image());
	});

	it.each([
		["an index", "CREATE INDEX notes_mail ON content_messages(account_id);"],
		[
			"a trigger",
			"CREATE TRIGGER notes_mail AFTER INSERT ON content_messages BEGIN SELECT 1; END;",
		],
	])("has no template for a module with %s on a synced table", async (_, sql) => {
		const own = entry(sql);
		await storage("source.db");
		closing.pop()?.close();
		// A session migrates the synced content first, so only a backup shows the mistake.
		const opened = openHubStore(
			{ filename: path.join(f.folder, "source.db"), nativeBinding, masterKey: key },
			entryMigrations(own),
		);
		closing.push(opened);
		await opened.migrate("notes");
		await expect(reference("template.db", own)).rejects.toThrow(
			"no such table: main.content_messages",
		);
	});

	it("is refused unless the store holds exactly the module that is named", async () => {
		const own = entry(TABLES);
		const other = entry("CREATE TABLE tags(id INTEGER PRIMARY KEY) STRICT;", "tags");
		const changed = entry(TABLES.replace("weight REAL", "weight INTEGER"));
		const plain = await storage("plain.db");
		const bare = await reference("bare.db");
		const source = await storage("source.db", own);
		const template = await reference("template.db", own);
		const tagged = await storage("tagged.db", other);
		const both = await storage("both.db", own, other);
		const either = await reference("either.db", own, other);
		const destination = image();
		refused(source, template, undefined, destination);
		refused(source, template, "tags", destination);
		refused(plain, bare, "notes", destination);
		refused(plain, template, "notes", destination);
		refused(source, bare, undefined, destination);
		refused(source, bare, "notes", destination);
		refused(source, await reference("changed.db", changed), "notes", destination);
		refused(tagged, template, "notes", destination);
		refused(both, either, "notes", destination);
		copy(source, destination, template, "notes");
	});

	it("is refused for a table that no migration created", async () => {
		await storage("source.db");
		await reference("template.db");
		for (const opened of closing.splice(1)) opened.close();
		const [source, template] = [raw("source.db"), raw("template.db")];
		const rows = (destination: SqliteDatabase): void =>
			content.read((synced) =>
				copyBackupImageRows(source.reader, destination, template.reader, synced),
			);
		rows(image("first.db"));
		for (const { db } of [source, template])
			db.exec("CREATE TABLE loose(id INTEGER PRIMARY KEY) STRICT");
		const destination = image();
		expect(() => rows(destination)).toThrow(BackupImageCopyError);
		expect(destination.prepare("SELECT name FROM main.sqlite_schema").all()).toEqual([]);
	});
	/** An existing file without the checks of a store. */
	function raw(name: string): { db: SqliteDatabase; reader: SqlReader } {
		const db = openEncrypted({ filename: path.join(f.folder, name), nativeBinding }, key);
		closing.push(db);
		const reader: SqlReader = {
			get: <T>(sql: string, values: readonly SqlValue[] = []) =>
				db.prepare(sql).get(...values) as T | undefined,
			all: <T>(sql: string, values: readonly SqlValue[] = []) =>
				db.prepare(sql).all(...values) as T[],
		};
		return { db, reader };
	}
});

describe("a restore", () => {
	const { kinds } = exampleKinds("example-kind", ["responses-plan-v1"]);
	const owners = { active: example(), ended: example(), builtin: provider() };
	const references: Record<string, string> = {};
	const archives: AuthorityResetFixture[] = [];
	const tokens: NativeBackupPreparation[] = [];
	let base: SessionFixture;
	// A backup that still holds credentials of a module's kind, and one made without any module.
	let withModule: AuthorityResetFixture;
	let plain: AuthorityResetFixture;

	beforeAll(async () => {
		base = sessionFixture("draftyak-backup-module-");
		withModule = await AuthorityResetFixture.create(nativeBinding, archives, false, false, false, {
			module: {
				entry: noteModule(base).composition.entry,
				seed(store, audit, masterKey) {
					addNote({ store }, "kept");
					const vault = new CredentialVault(store, audit, masterKey, systemClock, kinds);
					store.write((tx) => {
						references.active = vault.createInTransaction(tx, owners.active, exampleValue());
						references.ended = vault.createInTransaction(tx, owners.ended, exampleValue());
						vault.invalidateInTransaction(tx, references.ended, owners.ended, "revoke");
						references.builtin = vault.createInTransaction(tx, owners.builtin, keyValue());
					});
					vault.destroy();
				},
			},
		});
		plain = await AuthorityResetFixture.create(nativeBinding, archives);
	});
	afterEach(async () => {
		for (const token of tokens.splice(0)) await closeNativeBackupPreparation(token);
	});
	afterAll(async () => {
		for (const archive of archives) await archive.close();
		await base.remove();
	});

	function emptyFolder(): string {
		const folder = path.join(f.scratch(), "data");
		mkdirSync(folder, { mode: 0o700 });
		return folder;
	}
	async function prepare(
		{ artifactFile, recoveryCode }: AuthorityResetFixture,
		destination: string,
		compositionEntry?: unknown,
	): Promise<NativeBackupPreparation> {
		const token = await prepareNativeBackup({
			artifactFile,
			destination,
			recoveryCode,
			nativeBinding,
			compositionEntry,
		});
		tokens.push(token);
		return token;
	}
	/** The restored folder, opened by a hub with the module. */
	async function restored(
		archive: AuthorityResetFixture,
		composition: HubComposition,
		destination: string = emptyFolder(),
	): Promise<HubSession> {
		const token = await prepare(archive, destination, composition.entry);
		await resetNativeBackupAuthority(token, NEW_PIN);
		await installNativeBackup(token);
		await closeNativeBackupPreparation(token);
		return f.open({
			folder: destination,
			masterKey: openRecoveryFile(destination, archive.recoveryCode),
			composition,
		});
	}
	const refusalOf = (operation: Promise<unknown>): Promise<unknown> =>
		operation.then(
			() => expect.unreachable("operation was not refused"),
			(reason: unknown) => reason,
		);

	it("keeps a module's tables and removes every credential of its kinds", async () => {
		const found: boolean[] = [];
		const module = noteModule(f, {
			credentialKinds: kinds,
			compose: ({ store, vault }) => {
				for (const name of ["active", "ended"] as const)
					found.push(
						store.write((tx) =>
							vault.hasCredentialInTransaction(tx, references[name] ?? "", owners[name]),
						),
					);
			},
		});
		const session = await restored(withModule, module.composition);
		expect(found).toEqual([false, false]);
		session.store.read((db) => {
			expect(notes(db)).toEqual(["kept"]);
			expect(db.all("SELECT id,kind,status,value FROM main.credentials")).toEqual([
				{ id: references.builtin, kind: "provider-key", status: "revoked", value: null },
			]);
			expect(
				db
					.all<{ actor: string; refs: string }>(
						"SELECT actor_kind AS actor,refs FROM main.audit_events WHERE action='credential.purged' ORDER BY refs",
					)
					.map(({ actor, refs }) => [actor, JSON.parse(refs).credential]),
			).toEqual([references.active, references.ended].toSorted().map((id) => ["hub", id]));
			session.audit.verify(db);
		});
	});

	it("refuses a hub without the module by a code of its own and leaves nothing behind", async () => {
		const destination = emptyFolder();
		const before = digest(withModule.artifactFile);
		const { composition } = noteModule(f);
		const other = { ...composition.entry, namespace: "others" };
		for (const compositionEntry of [undefined, other]) {
			const refused = await refusalOf(prepare(withModule, destination, compositionEntry));
			expect(refused).toMatchObject({
				name: "NativeBackupRestoreError",
				code: "BACKUP_RESTORE_UNKNOWN_DATA",
				message: "Backup holds data this hub does not know",
			});
			expect(refused).not.toHaveProperty("cause");
			expect(listing(destination)).toEqual(["run"]);
			admitDataFolder(destination, { nativeBinding }).release();
		}
		expect(digest(withModule.artifactFile)).toBe(before);
		const session = await restored(withModule, composition, destination);
		expect(session.store.read(notes)).toEqual(["kept"]);
	});

	/** A refusal that leaves nothing of the backup, so another restore can follow right away. */
	async function refusedClean(
		archive: AuthorityResetFixture,
		compositionEntry: HubCompositionEntry,
		code: string,
	): Promise<void> {
		const destination = emptyFolder();
		expect(await refusalOf(prepare(archive, destination, compositionEntry))).toMatchObject({
			code,
		});
		expect(listing(destination)).toEqual(["run"]);
		admitDataFolder(destination, { nativeBinding }).release();
		for (const folder of [destination, emptyFolder()])
			await closeNativeBackupPreparation(await prepare(plain, folder));
	}

	it.each(["notes", "ownersettings"] as const)(
		"refuses a later version's %s as data it doesn't know, and can go on",
		async (namespace) => {
			const { entry: own } = noteModule(f).composition;
			const migrations = f.scratch();
			cpSync(namespace === "notes" ? own.migrations : HUB_NAMESPACES[namespace], migrations, {
				recursive: true,
			});
			writeFileSync(
				path.join(migrations, "0009_later.sql"),
				"CREATE TABLE later(id INTEGER PRIMARY KEY) STRICT;",
			);
			// One of the hub's own namespaces takes the place of the module's here.
			const later = await AuthorityResetFixture.create(
				nativeBinding,
				archives,
				false,
				false,
				false,
				{
					module: { entry: { namespace, migrations }, seed: () => {} },
				},
			);
			await refusedClean(later, own, "BACKUP_RESTORE_UNKNOWN_DATA");
		},
	);

	it.each([
		["other SQL under the same name", "0001_notes.sql", "CREATE TABLE notes(id INTEGER) STRICT;"],
		["another file name", "0001_other.sql", undefined],
	])("refuses a module with %s, and can go on", async (_, name, sql) => {
		const { entry: own } = noteModule(f).composition;
		const migrations = f.scratch();
		writeFileSync(
			path.join(migrations, name),
			sql ?? readFileSync(path.join(own.migrations, "0001_notes.sql"), "utf8"),
		);
		await refusedClean(withModule, { ...own, migrations }, "BACKUP_RESTORE_UNAVAILABLE");
	});

	it("accepts a backup made without the module", async () => {
		const session = await restored(plain, noteModule(f).composition);
		expect(session.store.read(notes)).toEqual([]);
	});

	it("accepts a backup from before the module's last migration", async () => {
		const { composition } = noteModule(f);
		writeFileSync(
			path.join(composition.entry.migrations, "0002_tag.sql"),
			"ALTER TABLE notes ADD COLUMN tag TEXT;",
		);
		const { store } = await restored(withModule, composition);
		expect(store.read((db) => db.all("SELECT body,tag FROM main.notes"))).toEqual([
			{ body: "kept", tag: null },
		]);
	});

	it("refuses anything but a module's entry before it touches the folder", async () => {
		const destination = emptyFolder();
		const { entry: own } = noteModule(f).composition;
		for (const compositionEntry of [
			null,
			{},
			{ ...own, extra: true },
			{ ...own, namespace: "core" },
			{ ...own, migrations: "notes" },
			new Proxy(own, {}),
		])
			expect(await refusalOf(prepare(withModule, destination, compositionEntry))).toMatchObject({
				code: "BACKUP_RESTORE_UNAVAILABLE",
				message: "Backup restore unavailable",
			});
		expect(readdirSync(destination)).toEqual([]);
	});
});
