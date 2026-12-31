import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { CONTENT_NAMESPACES, HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
import {
	BackupImageCopyError,
	copyBackupImageRows,
	HUB_STATE,
	SYNCED_CONTENT,
	TABLES,
} from "../../src/recovery/backup-image-copy.ts";
import { openEncrypted, type SqliteDatabase } from "../../src/store/open.ts";
import { HubStore, type SqlReader, type SqlValue } from "../../src/store/store.ts";
import { nativeBinding } from "../store/helpers.ts";

interface SchemaObject {
	readonly type: string;
	readonly name: string;
	readonly tbl_name: string;
	readonly sql: string | null;
}
type Side = "source" | "template" | "content";

let root = "";
let key: MasterKey;
let databases: Readonly<Record<Side, SqliteDatabase>>;

/** A database with exactly these delivered schemas, on a plain connection that allows any change. */
async function delivered(name: string, folders: Readonly<Record<string, string>>) {
	const filename = path.join(root, name);
	const store = new HubStore({
		filename,
		nativeBinding,
		masterKey: key,
		create: true,
		migrations: folders,
	});
	try {
		for (const namespace of Object.keys(folders)) await store.migrate(namespace);
	} finally {
		store.close();
	}
	return openEncrypted({ filename, nativeBinding }, key);
}
beforeAll(async () => {
	root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "draftyak-image-schemas-")));
	const bytes = randomBytes(32);
	key = new MasterKey(bytes);
	bytes.fill(0);
	databases = {
		source: await delivered("source.db", { ...HUB_NAMESPACES, ...CONTENT_NAMESPACES }),
		template: await delivered("template.db", HUB_NAMESPACES),
		content: await delivered("content.db", CONTENT_NAMESPACES),
	};
});
afterAll(() => {
	for (const db of Object.values(databases ?? {})) db.close();
	key?.destroy();
	if (root) rmSync(root, { recursive: true, force: true });
});

const reader = (db: SqliteDatabase): SqlReader => ({
	get: <T>(sql: string, bindings: readonly SqlValue[] = []) =>
		db.prepare(sql).get(...bindings) as T | undefined,
	all: <T>(sql: string, bindings: readonly SqlValue[] = []) =>
		db.prepare(sql).all(...bindings) as T[],
});
const objects = (db: SqliteDatabase): SchemaObject[] =>
	db
		.prepare("SELECT type,name,tbl_name,sql FROM main.sqlite_schema ORDER BY type,name")
		.all() as SchemaObject[];

/** Copies into a new image and gives back the names of the tables in it. */
function copied(): string[] {
	const image = new Database(":memory:", { nativeBinding });
	try {
		image.exec("PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON;");
		try {
			copyBackupImageRows(
				reader(databases.source),
				image,
				reader(databases.template),
				reader(databases.content),
			);
		} catch (error) {
			expect(objects(image)).toEqual([]);
			throw error;
		}
		return objects(image).flatMap(({ type, name }) => (type === "table" ? [name] : []));
	} finally {
		image.close();
	}
}
/** Runs the check while these databases hold the change; afterwards the copy works without it. */
function withChange(change: string, sides: readonly Side[], check: () => void): void {
	for (const side of sides) databases[side].exec("BEGIN");
	try {
		for (const side of sides) databases[side].exec(change);
		check();
	} finally {
		for (const side of sides) databases[side].exec("ROLLBACK");
	}
	expect(copied()).toHaveLength(HUB_STATE.tables.size);
}
const expectRefusedWith = (change: string, sides: readonly Side[]): void =>
	withChange(change, sides, () => {
		expect(copied).toThrow(BackupImageCopyError);
	});

describe("the fixed lists of the backup copy", () => {
	it.each([
		["hub state", "HUB_STATE", "template", HUB_STATE],
		["synced content", "SYNCED_CONTENT", "content", SYNCED_CONTENT],
	] as const)("name every delivered object of the %s", (_, list, side, known) => {
		const found = objects(databases[side]);
		const names = (...types: readonly string[]): string[] =>
			found
				.flatMap((row) => (types.includes(row.type) && row.sql !== null ? [row.name] : []))
				.toSorted();
		const advice = `A hub can't make a backup while recovery/backup-image-copy.ts misses one of its objects. Add new tables, views, indexes and triggers to ${list} there (a table together with its two _migrations_ tables), and take out what no longer exists.`;
		expect(
			{
				tables: names("table", "view"),
				indexes: names("index"),
				triggers: names("trigger"),
			},
			advice,
		).toEqual({
			tables: [...known.tables].toSorted(),
			indexes: [...known.indexes].toSorted(),
			triggers: [...known.triggers].toSorted(),
		});
		expect(
			found.length,
			`${list}.limit has to leave room for the delivered objects and some more`,
		).toBeLessThanOrEqual(known.limit - 24);
	});

	it("name every column that a backup has to copy", () => {
		const listed = Object.fromEntries(TABLES.map(({ name, columns }) => [name, [...columns]]));
		const found = Object.fromEntries(
			objects(databases.template).flatMap(({ type, name }) =>
				type !== "table" || name === "sqlite_sequence"
					? []
					: [
							[
								name,
								(
									databases.template
										.prepare("SELECT name FROM pragma_table_xinfo(?) WHERE hidden=0 ORDER BY cid")
										.all(name) as { name: string }[]
								).map((column) => column.name),
							],
						],
			),
		);
		expect(
			listed,
			"A column missing in recovery/backup-image-copy.ts would be lost in every backup.",
		).toEqual(found);
	});

	it("share no name, and nothing in the hub's state refers to synced content", () => {
		const parts = [HUB_STATE, SYNCED_CONTENT].map(
			({ tables, indexes, triggers }) => new Set([...tables, ...indexes, ...triggers]),
		) as [Set<string>, Set<string>];
		expect([...parts[0]].filter((name) => parts[1].has(name))).toEqual([]);
		const content = [...SYNCED_CONTENT.tables];
		const links = objects(databases.template).flatMap(({ type, name, sql }) => [
			...content.filter((table) => new RegExp(`\\b${table}\\b`).test(sql ?? "")),
			...(type === "table"
				? (
						databases.template.prepare(`PRAGMA foreign_key_list("${name}")`).all() as {
							table: string;
						}[]
					).flatMap(({ table }) => (SYNCED_CONTENT.tables.has(table) ? [table] : []))
				: []),
		]);
		expect(
			links,
			"A backup leaves synced content out, so the hub's state must hold without it.",
		).toEqual([]);
	});
});

describe("the backup copy", () => {
	it("accepts the delivered schemas and leaves every content table out", () => {
		expect(copied().toSorted()).toEqual([...HUB_STATE.tables].toSorted());
	});

	// Nobody delivered these: the source alone holds them.
	it.each([
		["an unknown table", "CREATE TABLE private_extra(id TEXT PRIMARY KEY) STRICT"],
		["a table with a content-like name", "CREATE TABLE content_extra(id TEXT) STRICT"],
		["a view", "CREATE VIEW private_view AS SELECT id FROM content_messages"],
		["an index on a hub table", "CREATE INDEX private_index ON jobs(kind)"],
		["an index on a content table", "CREATE INDEX private_index ON content_messages(state)"],
		[
			"a trigger on a hub table",
			"CREATE TRIGGER private_trigger AFTER INSERT ON accounts BEGIN SELECT 1; END",
		],
		[
			"a trigger on a content table",
			"CREATE TRIGGER private_trigger AFTER INSERT ON content_messages BEGIN SELECT 1; END",
		],
		[
			"a content trigger's name on a hub table",
			"DROP TRIGGER content_parsed_fts_ai; CREATE TRIGGER content_parsed_fts_ai AFTER INSERT ON jobs BEGIN SELECT 1; END",
		],
		[
			"a hub trigger's name on a content table",
			"DROP TRIGGER audit_no_delete; CREATE TRIGGER audit_no_delete BEFORE DELETE ON content_messages BEGIN SELECT 1; END",
		],
		["another hub table", "ALTER TABLE users ADD COLUMN private_extra TEXT"],
		["another content table", "ALTER TABLE chatcontent_channels ADD COLUMN private_extra TEXT"],
		[
			"another hub index",
			"DROP INDEX accounts_owner; CREATE INDEX accounts_owner ON accounts(generation)",
		],
		[
			"another content index",
			"DROP INDEX content_messages_owner; CREATE INDEX content_messages_owner ON content_messages(state)",
		],
		[
			"another hub trigger",
			"DROP TRIGGER audit_no_delete; CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_events BEGIN SELECT 1; END",
		],
		[
			"another content trigger",
			"DROP TRIGGER content_parsed_fts_ad; CREATE TRIGGER content_parsed_fts_ad AFTER DELETE ON content_parsed_messages BEGIN SELECT 1; END",
		],
		["no reply source table", "DROP TABLE native_reply_sources"],
		["no raw chunk table", "DROP TABLE rawcontent_chunks"],
		["no search index", "DROP TABLE content_parsed_fts"],
		["no content index", "DROP INDEX rawcontent_expiry"],
		["no content trigger", "DROP TRIGGER content_messages_ingress_immutable"],
	])("refuses a hub that holds %s", (_, change) => {
		expectRefusedWith(change, ["source"]);
	});

	// A later version delivers these, but nobody told the lists: source and reference agree.
	it.each([
		["template", "table", "CREATE TABLE later(id TEXT PRIMARY KEY) STRICT"],
		["template", "view", "CREATE VIEW later AS SELECT id FROM users"],
		["template", "index", "CREATE INDEX later ON jobs(kind)"],
		["template", "trigger", "CREATE TRIGGER later AFTER INSERT ON users BEGIN SELECT 1; END"],
		["template", "missing table", "DROP TABLE native_reply_sources"],
		["template", "missing index", "DROP INDEX accounts_owner"],
		["template", "missing trigger", "DROP TRIGGER audit_no_delete"],
		["content", "table", "CREATE TABLE later(id TEXT PRIMARY KEY) STRICT"],
		["content", "view", "CREATE VIEW later AS SELECT id FROM content_messages"],
		["content", "index", "CREATE INDEX later ON content_messages(state)"],
		[
			"content",
			"trigger",
			"CREATE TRIGGER later AFTER INSERT ON content_messages BEGIN SELECT 1; END",
		],
		["content", "missing table", "DROP TABLE rawcontent_chunks"],
		["content", "missing index", "DROP INDEX rawcontent_expiry"],
		["content", "missing trigger", "DROP TRIGGER content_messages_ingress_immutable"],
	] as const)("refuses a delivered %s with an unlisted %s", (side, _, change) => {
		expectRefusedWith(change, ["source", side]);
	});

	it.each([
		["template", "owner_settings", "user_id TEXT,settings_json TEXT", HUB_STATE.limit],
		["content", "content_pages", "id TEXT", SYNCED_CONTENT.limit],
	] as const)(
		"accepts exactly the limit of objects in the %s and not one more",
		(side, name, columns, limit) => {
			const others = objects(databases[side]).filter((row) => row.tbl_name !== name).length;
			const withObjects = (total: number, check: () => void): void => {
				// Each unique column adds an automatic index, the only kind of object that no list names.
				const unique = Array.from(
					{ length: total - others - 1 },
					(_, index) => `,c${index} TEXT UNIQUE`,
				);
				const change = `DROP TABLE ${name}; CREATE TABLE ${name}(${columns}${unique.join("")}) STRICT`;
				withChange(change, ["source", side], () => {
					expect(objects(databases[side])).toHaveLength(total);
					check();
				});
			};
			withObjects(limit, () => {
				expect(copied()).toHaveLength(HUB_STATE.tables.size);
			});
			withObjects(limit + 1, () => {
				expect(copied).toThrow(BackupImageCopyError);
			});
		},
	);

	it.each([
		["template", "owner_settings", "user_id TEXT PRIMARY KEY,settings_json TEXT"],
		["content", "content_pages", "id TEXT PRIMARY KEY"],
	] as const)(
		"accepts a definition of 32,768 characters in the %s and no longer one",
		(side, name, columns) => {
			const definition = (length: number): string => {
				const [start, end] = [`CREATE TABLE ${name}(${columns}/*`, "*/) STRICT"];
				return start + "x".repeat(length - start.length - end.length) + end;
			};
			const sides = ["source", side] as const;
			withChange(`DROP TABLE ${name}; ${definition(32768)}`, sides, () => {
				expect(copied()).toHaveLength(HUB_STATE.tables.size);
			});
			expectRefusedWith(`DROP TABLE ${name}; ${definition(32769)}`, sides);
		},
	);
});
