import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuditChain } from "../../src/audit/chain.ts";
import { HubIdentity } from "../../src/identity/hub-key.ts";
import { newId } from "../../src/kernel/ids.ts";
import {
	CONTENT_NAMESPACES,
	HUB_NAMESPACES,
	migrateHubSchemas,
} from "../../src/kernel/namespaces.ts";
import { HubStore, type SqlReader } from "../../src/store/store.ts";
import {
	expectErased,
	listing,
	nativeBinding,
	refusal,
	type SessionFixture,
	sessionFixture,
} from "./session-helpers.ts";

type ContentNamespace = keyof typeof CONTENT_NAMESPACES;
const NAMESPACES = Object.keys(CONTENT_NAMESPACES) as ContentNamespace[];
// The search index keeps rows of its own in its helper tables, even while it is empty.
const TABLES: Readonly<Record<ContentNamespace, readonly string[]>> = {
	content: [
		"content_checkpoints",
		"content_conversations",
		"content_message_tokens",
		"content_messages",
		"content_own_mail",
		"content_pages",
		"content_parsed_fts",
		"content_parsed_messages",
		"content_parsed_removed",
		"sync_page_observations",
		"sync_scan_anchors",
		"sync_scan_pages",
		"sync_scans",
	],
	rawcontent: ["rawcontent_chunks", "rawcontent_objects"],
	chatcontent: [
		"chatcontent_channels",
		"chatcontent_checkpoints",
		"chatcontent_message_tokens",
		"chatcontent_messages",
		"chatcontent_threads",
	],
	gmailsync: [
		"committed_body_evictions",
		"gmail_bodies",
		"gmail_prefetch",
		"gmail_rescan_checks",
		"gmail_rescans",
		"gmail_sync_state",
	],
};
const USER = newId(1);

let f: SessionFixture;
beforeEach(() => {
	f = sessionFixture("draftyak-session-content-");
});
afterEach(async () => {
	vi.restoreAllMocks();
	await f.remove();
});

/** The schemas with any object in the file, each of them complete and without rows. */
function contentSchemas(db: SqlReader): string[] {
	const found = db
		.all<{ name: string }>("SELECT name FROM main.sqlite_schema WHERE type='table'")
		.map(({ name }) => name);
	return NAMESPACES.filter((namespace) => {
		const present = TABLES[namespace].filter((name) => found.includes(name));
		const applied = found.includes(`_migrations_${namespace}`)
			? db.all<{ name: string }>(`SELECT name FROM main._migrations_${namespace} ORDER BY name`)
			: [];
		if (applied.length === 0) {
			expect(present, namespace).toEqual([]);
			return false;
		}
		expect(present, namespace).toEqual(TABLES[namespace]);
		expect(
			applied.map(({ name }) => `${name}.sql`),
			namespace,
		).toEqual(readdirSync(CONTENT_NAMESPACES[namespace]).toSorted());
		for (const name of present)
			expect(db.get(`SELECT count(*) AS n FROM main.${name}`), name).toEqual({ n: 0 });
		return true;
	});
}

/** A hub from before synced content: the hub's own schemas, its identity, an owner and one event. */
async function olderHub(): Promise<string> {
	const key = f.key();
	const store = new HubStore({
		filename: f.database,
		nativeBinding,
		masterKey: key,
		create: true,
		migrations: HUB_NAMESPACES,
	});
	const auditKey = key.derive("audit");
	const audit = new AuditChain(auditKey);
	auditKey.fill(0);
	try {
		await migrateHubSchemas(store);
		expect(store.read(contentSchemas)).toEqual([]);
		const identity = await HubIdentity.loadOrCreate(store, key);
		identity.lock();
		store.write((tx) => {
			tx.run("INSERT INTO main.users(id,created_at) VALUES(?,1)", [USER]);
			audit.append(tx, {
				id: newId(1),
				at: 1,
				action: "hub.init",
				actor: { kind: "hub", id: null },
				refs: {},
			});
		});
		return identity.hubId;
	} finally {
		audit.destroy();
		store.close();
	}
}

/** Opens a file of this hub outside any session, on no more than the delivered schemas. */
function inFile<T>(filename: string, work: (db: SqlReader) => T): T {
	const store = new HubStore({ filename, nativeBinding, masterKey: f.key() });
	try {
		return store.read(work);
	} finally {
		store.close();
	}
}

/** Stops an upgrade at the last file of this schema, after its earlier files ran. */
function failingAtEndOf(namespace: ContentNamespace) {
	const file = readdirSync(CONTENT_NAMESPACES[namespace]).toSorted().at(-1) as string;
	const faulty = readFileSync(path.join(CONTENT_NAMESPACES[namespace], file), "utf8");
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

it("creates every table for synced mail and chat, all empty, on a first open and keeps them", async () => {
	for (let open = 0; open < 2; open++) {
		const session = await f.open();
		expect(session.store.read(contentSchemas)).toEqual(NAMESPACES);
		await session.close();
	}
	expect(listing(f.folder)).toEqual(["draftyak.db", "run"]);
});

it("adds the tables to an older hub, keeps its data and takes one copy from before all of them", async () => {
	const hubId = await olderHub();
	const session = await f.open();
	expect(session.hubId).toBe(hubId);
	expect(session.store.read(contentSchemas)).toEqual(NAMESPACES);
	expect(session.store.read((db) => db.all("SELECT id FROM main.users"))).toEqual([{ id: USER }]);
	expect(session.store.read((db) => session.audit.exportVerifiedJsonl(db)).count).toBe(1);
	await session.close();
	const copies = listing(path.join(f.folder, "snapshots"));
	expect(copies.map((name) => name.split("-")[2])).toEqual(["content"]);
	expect(inFile(path.join(f.folder, "snapshots", copies[0] as string), contentSchemas)).toEqual([]);
});

it.each(NAMESPACES)(
	"opens no hub whose upgrade fails in %s, leaves that schema out completely and finishes next time",
	async (failed) => {
		const hubId = await olderHub();
		const fault = failingAtEndOf(failed);
		const key = f.key();
		expect((await refusal(f.open({ masterKey: key }))).code).toBe("STORE_UNAVAILABLE");
		expectErased(key);
		fault.mockRestore();
		// Whole schemas only: those before the failed one, and nothing of the failed one or later.
		expect(inFile(f.database, contentSchemas)).toEqual(
			NAMESPACES.slice(0, NAMESPACES.indexOf(failed)),
		);
		const [copy] = listing(path.join(f.folder, "snapshots"));
		expect(inFile(path.join(f.folder, "snapshots", copy as string), contentSchemas)).toEqual([]);

		const session = await f.open();
		expect(session.hubId).toBe(hubId);
		expect(session.store.read(contentSchemas)).toEqual(NAMESPACES);
		expect(session.store.read((db) => db.all("SELECT id FROM main.users"))).toEqual([{ id: USER }]);
		session.store.read((db) => session.audit.verify(db));
	},
);
