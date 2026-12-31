import { createHash, randomBytes } from "node:crypto";
import {
	copyFileSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { MIGRATION_FILE, MigrationError } from "../../src/store/migrator.ts";
import { HubStore } from "../../src/store/store.ts";
import { canaryTail, inImage, leaks, needles, scanDatabase } from "./fts-fixture.ts";
import { nativeBinding } from "./helpers.ts";
import {
	allRows,
	delivered,
	FOLDERS,
	inspect,
	ledgers,
	type OldHub,
	type Row,
	type Rows,
	type ScheduledHub,
	STORED_BODY,
	scheduledHub,
	searchable,
} from "./upgrade-fixture.ts";

// No version has been released, so an old database is named by the files its namespaces had applied.
const SEVERAL = Object.keys(FOLDERS).filter((namespace) => delivered(namespace).length > 1);
const PREFIXES = SEVERAL.flatMap((namespace) =>
	delivered(namespace)
		.slice(1)
		.map((_, index) => ({ namespace, count: index + 1, files: delivered(namespace).length })),
);
const FIRST_FILES = Object.fromEntries(SEVERAL.map((namespace) => [namespace, 1]));
const SNAPSHOT = /^pre-migration-([a-z][a-z0-9]*)-1800000000000-[0-9A-HJKMNP-TV-Z]{26}\.db$/;

let hub: ScheduledHub;
let dir: string, snapshots: string;
const stores: HubStore[] = [];
beforeAll(async () => {
	hub = await scheduledHub();
});
afterAll(() => hub?.close());
beforeEach(() => {
	dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "draftyak-upgrade-")));
	snapshots = path.join(dir, "snapshots");
	mkdirSync(snapshots, { mode: 0o700 });
});
afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

function open(
	filename: string,
	migrations: Readonly<Record<string, string>> = FOLDERS,
	masterKey = hub.key,
): HubStore {
	const store = new HubStore({
		filename,
		nativeBinding,
		masterKey,
		migrations,
		snapshots: { directory: snapshots, clock: { wallMs: () => 1_800_000_000_000 } },
	});
	stores.push(store);
	return store;
}

// What the delivered files leave of an old database: every old value, and beside them only what a
// later file documents. A table that is new and not named here must be empty.
function upgraded(old: Rows): Rows {
	const rows = (table: string): readonly Row[] => old[table] ?? [];
	const unknown = ({ id }: Row): Row => ({ message_id: id as string, token: "?", held: null });
	return {
		...old,
		// core 0002: syncing starts unpaused.
		native_runtime_settings: old.native_runtime_settings ?? [{ singleton: 1, sync_paused: 0 }],
		// credentials 0002: a live plaintext credential is revoked, never copied.
		credentials: rows("credentials").map((row) => {
			if (Object.hasOwn(row, "data_class")) return row;
			const live = row.status === "active" || row.status === "refreshing";
			return {
				...row,
				data_class: "credentials",
				...(live
					? { generation: Number(row.generation) + 1, status: "revoked", value: null }
					: undefined),
			};
		}),
		// pluginregistry 0002: each installed plugin keeps its registry identity.
		plugin_registry_identities:
			old.plugin_registry_identities ??
			rows("plugin_generations").map(({ version_id, generation, state, ...identity }) => identity),
		// content 0006: when an old message arrived, and through what, stays unknown.
		// content 0007: a message with a text names the stored bytes that the text was read from.
		content_messages: rows("content_messages").map((row) => ({
			received_at: null,
			ingress_source_id: null,
			raw_ref:
				rows("content_parsed_messages").find((text) => text.message_id === row.id)?.raw_ref ?? null,
			head_json: null,
			...row,
		})),
		// content 0005: every stored body is numbered and indexed.
		// content 0007: the old digest covers the labels of that time, so they stay with the text.
		// content 0009: the subject and the mailboxes stand beside the body and are indexed with it.
		content_parsed_messages: searchable(rows("content_parsed_messages")).map((row) => ({
			digest_labels: rows("content_messages").find((message) => message.id === row.message_id)
				?.label_json as string,
			...row,
		})),
		// rawcontent 0003: whether the provider files old bytes as a sent mail stays unknown.
		rawcontent_objects: rows("rawcontent_objects").map((row) => ({ sent_id: null, ...row })),
		// content 0008 and chatcontent 0002: what an old message holds is unknown.
		content_message_tokens: old.content_message_tokens ?? rows("content_messages").map(unknown),
		chatcontent_message_tokens:
			old.chatcontent_message_tokens ??
			rows("chatcontent_messages")
				.filter(({ deleted }) => !deleted)
				.map(unknown),
	};
}

function expectRows(actual: Rows, expected: Rows): void {
	for (const table of new Set([...Object.keys(expected), ...Object.keys(actual)]))
		expect(actual[table], table).toEqual(expected[table] ?? []);
}

const plaintext = (rows: Rows): Buffer =>
	Buffer.concat(
		Object.values(rows)
			.flat()
			.flatMap((row) => Object.values(row))
			.map((value) => (value instanceof Uint8Array ? value : Buffer.from(String(value)))),
	);

const findBody = (store: HubStore): Row[] =>
	store.read((db) =>
		db.all<Row>(
			`SELECT message_id FROM main.content_parsed_messages WHERE seq IN
			(SELECT rowid FROM main.content_parsed_fts WHERE content_parsed_fts MATCH ?)`,
			[`cleaned_body : "${hub.canaries.body}"`],
		),
	);

async function expectUpgrade(applied: Readonly<Record<string, number>>): Promise<void> {
	const old = await hub.old(dir, applied);
	const tables = Object.keys(applied).flatMap((namespace) => old.tables(namespace));
	expect(tables).not.toEqual([]);
	expect(
		tables.filter((table) => old.rows[table]?.length === 0),
		"tables whose upgrade has no row to keep",
	).toEqual([]);
	expect(old.rows.approvals).toEqual([
		expect.objectContaining({ outbox_id: hub.record.id, consumed_at: null, voided_at: null }),
	]);
	const tails = Object.entries(hub.canaries).map(([label, text]) => [label, canaryTail(text)]);
	const look = needles({ ...Object.fromEntries(tails), draft: "DYTEST draft body" });
	expect(inImage(plaintext(old.rows), look)).toEqual(
		[
			...["draft", "raw", "sent"],
			...(old.rows.content_parsed_messages ? ["body", "subject"] : []),
			...(applied.credentials === 1 ? ["token"] : []),
		].toSorted(),
	);

	const store = open(old.filename);
	for (const namespace of Object.keys(FOLDERS)) {
		const files = delivered(namespace);
		expect(await store.migrate(namespace), namespace).toEqual(
			files.slice(applied[namespace] ?? files.length),
		);
	}
	// The store is still open, so -wal holds what the upgrade wrote.
	const files = scanDatabase(old.filename, look);
	expect(files.map(({ suffix }) => suffix)).toEqual(["", "-wal", "-shm"]);
	expect(leaks(files)).toEqual([]);
	store.close();

	const copies = readdirSync(snapshots).toSorted();
	expect(copies.map((name) => SNAPSHOT.exec(name)?.[1])).toEqual(Object.keys(applied).toSorted());
	for (const name of copies) expectSnapshot(name, old, applied);

	const again = open(old.filename);
	for (const namespace of Object.keys(FOLDERS))
		expect(await again.migrate(namespace), namespace).toEqual([]);
	expect(readdirSync(snapshots).toSorted()).toEqual(copies);
	again.read((db) => hub.audit.verify(db));
	expect(hub.record.state).toBe("SCHEDULED");
	expect(await hub.read(again)).toEqual({ record: hub.record, candidates: [hub.record.id] });
	expect(findBody(again)).toEqual(
		old.rows.content_parsed_messages ? [{ message_id: STORED_BODY }] : [],
	);
	again.close();

	inspect(old.filename, hub.key, (db) => {
		expect(db.pragma("foreign_key_check")).toEqual([]);
		db.exec("INSERT INTO content_parsed_fts(content_parsed_fts,rank) VALUES('integrity-check',1)");
		expectRows(allRows(db), upgraded(old.rows));
		const after = ledgers(db);
		for (const [namespace, rows] of Object.entries(old.ledgers)) {
			expect(after[namespace]?.slice(0, rows.length), namespace).toEqual(rows);
			expect(after[namespace]?.map((row) => row.name)).toEqual(delivered(namespace));
		}
	});
}

// The copy from before a namespace changed opens on its own, holding that namespace's old rows.
function expectSnapshot(
	name: string,
	old: OldHub,
	applied: Readonly<Record<string, number>>,
): void {
	const namespace = SNAPSHOT.exec(name)?.[1] as string;
	const filename = path.join(dir, `copy-${namespace}.db`);
	copyFileSync(path.join(snapshots, name), filename);
	// Without a registered folder the store knows only its own list of delivered namespaces.
	const copy = open(filename, {});
	copy.read((db) => hub.audit.verify(db));
	copy.close();
	inspect(filename, hub.key, (db) => {
		expect(ledgers(db)[namespace]).toEqual(old.ledgers[namespace]);
		expect(old.ledgers[namespace]).toHaveLength(applied[namespace] as number);
		const rows = allRows(db);
		for (const table of old.tables(namespace)) expect(rows[table], table).toEqual(old.rows[table]);
	});
}

it("knows every folder that delivers more than one migration file", () => {
	const source = path.resolve(import.meta.dirname, "../../src");
	const counts = new Map<string, number>();
	for (const file of readdirSync(source, { recursive: true, withFileTypes: true }))
		if (file.isFile() && MIGRATION_FILE.test(file.name))
			counts.set(file.parentPath, (counts.get(file.parentPath) ?? 0) + 1);
	const several = [...counts].filter(([, count]) => count > 1).map(([folder]) => folder);
	expect(several.length).toBeGreaterThan(0);
	expect(SEVERAL.map((namespace) => path.resolve(FOLDERS[namespace] as string)).toSorted()).toEqual(
		several.toSorted(),
	);
});

it.each(PREFIXES)(
	"keeps every row when $namespace upgrades from its first $count of $files files",
	({ namespace, count }) => expectUpgrade({ [namespace]: count }),
);

it("keeps every row when all namespaces upgrade from their first file at once", () =>
	expectUpgrade(FIRST_FILES));

function expectUnchanged(old: OldHub): void {
	inspect(old.filename, hub.key, (db) => {
		expectRows(allRows(db), old.rows);
		expect(ledgers(db)).toEqual(old.ledgers);
	});
}

it.each(SEVERAL)("applies no file of a %s upgrade whose last file fails", async (namespace) => {
	const old = await hub.old(dir, { [namespace]: 1 });
	const failing = path.join(dir, "failing");
	cpSync(FOLDERS[namespace] as string, failing, { recursive: true });
	writeFileSync(
		path.join(failing, "9999_fails.sql"),
		"CREATE TABLE upgrade_probe(id INTEGER) STRICT;\nINSERT INTO upgrade_missing VALUES (1);\n",
	);
	const store = open(old.filename, { ...FOLDERS, [namespace]: failing });
	const pending = delivered(namespace).slice(1);
	const refused = await store.migrate(namespace).catch((error: unknown) => error);
	expect(refused).toBeInstanceOf(MigrationError);
	expect(
		(refused as MigrationError).results.map(({ migrationName, status }) => [migrationName, status]),
	).toEqual([...pending.map((name) => [name, "NotExecuted"]), ["9999_fails", "Error"]]);
	store.close();
	expectUnchanged(old);
	expect(await open(old.filename).migrate(namespace)).toEqual(pending);
});

it("refuses an old body that content 0005 can't index, and keeps the database as it was", async () => {
	const { filename } = await hub.old(dir, { content: 4 });
	const old = inspect(filename, hub.key, (db): OldHub => {
		const damage = "UPDATE content_parsed_messages SET parsed_json='{\"body\"' WHERE message_id=?";
		expect(db.prepare(damage).run(STORED_BODY).changes).toBe(1);
		return { filename, tables: () => [], rows: allRows(db), ledgers: ledgers(db) };
	});
	const store = open(filename);
	await expect(store.migrate("content")).rejects.toThrow(
		"content 0005_parsed_search: SQLite rolled back the migrator's transaction",
	);
	store.close();
	expectUnchanged(old);
});

it("changes no byte of an old database, or of a -wal left by a crash, under a wrong key", async () => {
	const { filename } = await hub.old(dir, FIRST_FILES);
	const crashed = path.join(dir, "crashed.db");
	inspect(filename, hub.key, (db) => {
		db.exec("UPDATE users SET created_at=7");
		for (const suffix of ["", "-wal"]) copyFileSync(`${filename}${suffix}`, `${crashed}${suffix}`);
	});
	expect(readFileSync(`${crashed}-wal`).length).toBeGreaterThan(0);
	const wrong = new MasterKey(randomBytes(32));
	try {
		for (const files of [[filename], [crashed, `${crashed}-wal`]]) {
			const digests = (): string[] =>
				files.map((file) => createHash("sha256").update(readFileSync(file)).digest("hex"));
			const before = digests();
			expect(() => open(files[0] as string, FOLDERS, wrong)).toThrow(
				expect.objectContaining({ code: "SQLITE_NOTADB" }),
			);
			expect(digests()).toEqual(before);
		}
	} finally {
		wrong.destroy();
	}
	expect(readdirSync(snapshots)).toEqual([]);
	const store = open(crashed);
	expect(await store.migrate("core")).toEqual(delivered("core").slice(1));
	expect(store.read((db) => db.all("SELECT created_at FROM main.users"))).toEqual([
		{ created_at: 7 },
	]);
});
