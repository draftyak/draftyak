import path from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuditChain } from "../../src/audit/chain.ts";
import { HubIdentity } from "../../src/identity/hub-key.ts";
import { newId } from "../../src/kernel/ids.ts";
import { CONTENT_NAMESPACES, HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";
import { openNativeStorage } from "../../src/native-storage.ts";
import { HubStore, type SqlReader } from "../../src/store/store.ts";
import {
	expectErased,
	listing,
	nativeBinding,
	refusal,
	type SessionFixture,
	sessionFixture,
} from "./session-helpers.ts";

// One schema file that isn't usable: missing, closed to this user, or empty. Only a read shows the
// last two.
const broken = vi.hoisted(() => ({ file: "", state: "" }));
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const failure = (code: string, call: string): Error =>
		Object.assign(new Error(`${code}: ${call} '${broken.file}'`), { code });
	return {
		...actual,
		accessSync: (...args: Parameters<typeof actual.accessSync>): void => {
			if (args[0] === broken.file && broken.state === "missing") throw failure("ENOENT", "access");
			actual.accessSync(...args);
		},
		readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
			if (args[0] === broken.file && broken.state === "denied") throw failure("EPERM", "open");
			if (args[0] === broken.file && broken.state === "empty") return "";
			return actual.readFileSync(...args);
		},
	};
});

const EXPECTED = [
	["audit", ["0001_chain"]],
	["core", ["0001_identity", "0002_native_runtime_state"]],
	["devices", ["0001_devices", "0002_device_listeners", "0003_device_recovery"]],
	["jobs", ["0001_jobs"]],
	["events", ["0001_events"]],
	["revisions", ["0001_native_revisions", "0002_immutable_revisions"]],
	["credentials", ["0001_credentials", "0002_sealed_credentials", "0003_open_credential_kinds"]],
	["tickets", ["0001_send_attempts", "0002_gmail_receipts", "0003_slack_receipts"]],
	["accounts", ["0001_accounts"]],
	["pluginregistry", ["0001_registry", "0002_candidates"]],
	["pluginactivation", ["0001_instances"]],
	["outbox", ["0001_proposals"]],
	["challenges", ["0001_challenges"]],
	["verifier", ["0001_approvals"]],
	["admin", ["0001_operations"]],
	["adminchallenges", ["0001_admin_challenges"]],
	["pendingadmin", ["0001_pending_operations", "0002_challenges"]],
	["backup", ["0001_backup_recovery"]],
	["backupops", ["0001_backup_operations"]],
	["backupchallenges", ["0001_backup_challenges"]],
	["ownersettings", ["0001_owner_settings", "0002_scheduling_notice"]],
	["replysources", ["0001_reply_source"]],
	["gmailcredentials", ["0001_credentials"]],
	["gmailpoll", ["0001_poll_journal"]],
	["gmailconnections", ["0001_connections"]],
	["gmailsends", ["0001_gmail_sends"]],
	["contacts", ["0001_known_contacts"]],
	["draftruns", ["0001_native_draft_runs"]],
	["providerconsents", ["0001_native_provider_consents", "0002_policy_approvals"]],
	["hubkeys", ["0001_rotations"]],
	["gmailretention", ["0001_disconnect"]],
	[
		"content",
		[
			"0001_content",
			"0002_parsed",
			"0003_sync",
			"0004_sync_anchors",
			"0005_parsed_search",
			"0006_metadata_receipt",
			"0007_keep_parsed",
			"0008_message_tokens",
			"0009_search_headers",
			"0010_removed_texts",
			"0013_own_mail",
			"0014_message_heads",
		],
	],
	["rawcontent", ["0001_raw", "0002_account_purge", "0003_sent_id"]],
	["chatcontent", ["0001_chat", "0002_message_tokens"]],
	["gmailsync", ["0001_sync_state", "0002_rescans", "0003_bodies", "0004_prefetch"]],
] as const;
const FOLDERS = { ...HUB_NAMESPACES, ...CONTENT_NAMESPACES };
const DOMAIN_TABLES = [
	"accounts",
	"approval_challenges",
	"approval_pins",
	"approvals",
	"audit_events",
	"audit_meta",
	"chatcontent_channels",
	"chatcontent_checkpoints",
	"chatcontent_message_tokens",
	"chatcontent_messages",
	"chatcontent_threads",
	"committed_body_evictions",
	"content_checkpoints",
	"content_conversations",
	"content_message_tokens",
	"content_messages",
	"content_own_mail",
	"content_pages",
	"content_parsed_fts",
	"content_parsed_fts_config",
	"content_parsed_fts_data",
	"content_parsed_fts_docsize",
	"content_parsed_fts_idx",
	"content_parsed_messages",
	"content_parsed_removed",
	"credentials",
	"device_authority",
	"device_listener_advertised",
	"device_listener_binds",
	"device_recovery",
	"devices",
	"draft_runs",
	"event_meta",
	"events",
	"gmail_account_clients",
	"gmail_bodies",
	"gmail_connection_flows",
	"gmail_credentials",
	"gmail_disconnects",
	"gmail_poll_journal",
	"gmail_prefetch",
	"gmail_rescan_checks",
	"gmail_rescans",
	"gmail_sync_state",
	"hub_identity_rotations",
	"hub_meta",
	"jobs",
	"jobs_meta",
	"known_contacts",
	"native_admin_challenges",
	"native_admin_operations",
	"native_auto_drafts",
	"native_backup_challenges",
	"native_backup_operations",
	"native_backup_recovery",
	"native_draft_locks",
	"native_draft_revisions",
	"native_drafts",
	"native_gmail_send_receipts",
	"native_gmail_sends",
	"native_provider_consents",
	"native_reply_sources",
	"native_runtime_settings",
	"native_send_attempts",
	"native_slack_send_receipts",
	"outbox",
	"owner_settings",
	"pair_confirm_operations",
	"pending_admin_challenges",
	"pending_admin_operations",
	"plugin_candidates",
	"plugin_generations",
	"plugin_instances",
	"plugin_registry_identities",
	"plugin_versions",
	"rawcontent_chunks",
	"rawcontent_objects",
	"scheduling_notices",
	"sync_page_observations",
	"sync_scan_anchors",
	"sync_scan_pages",
	"sync_scans",
	"users",
];
// The first file a first run applies in each state, one from the middle and the last of the hub's
// own, then one of each synced content schema.
const UNUSABLE = [
	["audit", "0001_chain.sql", "missing"],
	["audit", "0001_chain.sql", "denied"],
	["audit", "0001_chain.sql", "empty"],
	["outbox", "0001_proposals.sql", "missing"],
	["contacts", "0001_known_contacts.sql", "missing"],
	["draftruns", "0001_native_draft_runs.sql", "missing"],
	["hubkeys", "0001_rotations.sql", "missing"],
	["content", "0005_parsed_search.sql", "missing"],
	["rawcontent", "0002_account_purge.sql", "denied"],
	["chatcontent", "0001_chat.sql", "empty"],
	["gmailsync", "0001_sync_state.sql", "missing"],
] as const;
const PENDING_IDENTITY =
	"SELECT identity_wrapped IS NULL AS transport, statement_wrapped IS NULL AS signing, identity_cert IS NULL AS certificate FROM main.hub_meta WHERE singleton=1";
const migrateStore = HubStore.prototype.migrate;
const closeStore = HubStore.prototype.close;
const readStore = HubStore.prototype.read;

function bookkeeping(db: SqlReader) {
	return EXPECTED.map(([namespace]) => ({
		namespace,
		rows: db.all<{ name: string; timestamp: string }>(
			`SELECT name, timestamp FROM main._migrations_${namespace} ORDER BY name`,
		),
	}));
}

function expectSchemas(store: HubStore): void {
	store.read((db) => {
		const tables = db
			.all<{ name: string }>("SELECT name FROM main.sqlite_schema WHERE type='table' ORDER BY name")
			.map(({ name }) => name);
		expect(
			tables.filter((name) => !name.startsWith("_migrations_") && !name.startsWith("sqlite_")),
		).toEqual(DOMAIN_TABLES);
		for (const [namespace, migrations] of EXPECTED) {
			expect(tables).toContain(`_migrations_${namespace}`);
			expect(tables).toContain(`_migrations_${namespace}_lock`);
			expect(db.all(`SELECT name FROM main._migrations_${namespace} ORDER BY name`)).toEqual(
				migrations.map((name) => ({ name })),
			);
		}
		expect(db.get("SELECT singleton FROM main.jobs_meta")).toEqual({ singleton: 1 });
		expect(db.get("SELECT singleton, last_seq, floor_seq FROM main.event_meta")).toEqual({
			singleton: 1,
			last_seq: 0,
			floor_seq: 0,
		});
		expect(db.get("SELECT singleton, sync_paused FROM main.native_runtime_settings")).toEqual({
			singleton: 1,
			sync_paused: 0,
		});
		for (const table of [
			"credentials",
			"device_recovery",
			"devices",
			"draft_runs",
			"gmail_poll_journal",
			"hub_identity_rotations",
			"native_drafts",
			"native_draft_revisions",
			"native_draft_locks",
			"native_gmail_send_receipts",
			"native_gmail_sends",
			"native_reply_sources",
			"native_slack_send_receipts",
			"native_send_attempts",
			"plugin_candidates",
			"plugin_generations",
			"plugin_instances",
			"plugin_registry_identities",
			"plugin_versions",
			"outbox",
			"owner_settings",
			"approval_challenges",
			"pair_confirm_operations",
			"approvals",
			"native_admin_operations",
			"native_admin_challenges",
			"pending_admin_operations",
			"pending_admin_challenges",
			"native_backup_operations",
			"native_backup_challenges",
			"native_backup_recovery",
			"known_contacts",
			"chatcontent_channels",
			"chatcontent_checkpoints",
			"chatcontent_message_tokens",
			"chatcontent_messages",
			"chatcontent_threads",
			"content_checkpoints",
			"content_conversations",
			"content_message_tokens",
			"content_messages",
			"content_own_mail",
			"content_pages",
			"content_parsed_fts",
			"content_parsed_messages",
			"content_parsed_removed",
			"rawcontent_chunks",
			"rawcontent_objects",
			"sync_page_observations",
			"sync_scan_anchors",
			"sync_scan_pages",
			"sync_scans",
			"native_provider_consents",
			"native_auto_drafts",
		])
			expect(db.get(`SELECT COUNT(*) AS count FROM main.${table}`)).toEqual({ count: 0 });
	});
}

/** What a later schema must never change. */
const kept = ({ store, identity, audit }: Pick<HubSession, "store" | "identity" | "audit">) => ({
	identity: [identity.hubId, identity.hid, identity.certificate],
	audit: store.read((db) => audit.exportVerifiedJsonl(db)),
	ledgers: store.read((db) =>
		["audit", "core"].map((name) => db.all(`SELECT name, timestamp FROM main._migrations_${name}`)),
	),
});

/** A hub whose build delivered only the audit and core schemas, with its identity complete. */
async function olderHub(): Promise<ReturnType<typeof kept>> {
	const { audit: auditFolder, core } = HUB_NAMESPACES;
	const masterKey = f.key();
	const auditKey = masterKey.derive("audit");
	const audit = new AuditChain(auditKey);
	auditKey.fill(0);
	const store = new HubStore({
		filename: f.database,
		nativeBinding,
		masterKey,
		create: true,
		migrations: { audit: auditFolder, core },
	});
	try {
		await store.migrate("audit");
		await store.migrate("core");
		const identity = await HubIdentity.loadOrCreate(store, masterKey);
		store.write((tx) =>
			audit.append(tx, {
				id: newId(1),
				at: 1,
				action: "hub.init",
				actor: { kind: "hub", id: null },
				refs: {},
			}),
		);
		const before = kept({ store, identity, audit });
		identity.lock();
		return before;
	} finally {
		store.close();
		audit.destroy();
		masterKey.destroy();
	}
}

let f: SessionFixture;
beforeEach(() => {
	f = sessionFixture("draftyak-session-schemas-");
});
afterEach(() => {
	broken.file = "";
	return f.remove();
});

describe("native component schemas in an unlocked session", () => {
	it("migrates real storage before creating identity and preserves schemas, audit and identity on reopen", async () => {
		let firstOpening = true;
		const order: string[] = [];
		const identityCheckpoints: { namespace: string; row: unknown }[] = [];
		const applied: string[][] = [];
		const spy = vi.spyOn(HubStore.prototype, "migrate").mockImplementation(async function (
			this: HubStore,
			namespace: string,
		) {
			const result = await migrateStore.call(this, namespace);
			order.push(namespace);
			applied.push(result);
			if (firstOpening && namespace !== "audit")
				identityCheckpoints.push({ namespace, row: this.read((db) => db.get(PENDING_IDENTITY)) });
			return result;
		});
		try {
			const firstKey = f.key();
			const first = await f.open({ masterKey: firstKey });
			expectSchemas(first.store);
			expect(order).toEqual(EXPECTED.map(([namespace]) => namespace));
			expect(applied).toEqual(EXPECTED.map(([, migrations]) => migrations));
			expect(identityCheckpoints).toEqual(
				EXPECTED.slice(1).map(([namespace]) => ({
					namespace,
					row: { transport: 1, signing: 1, certificate: 1 },
				})),
			);
			const identity = [first.hubId, first.hid, first.identity.certificate];
			const migrations = first.store.read(bookkeeping);
			const event = {
				id: newId(1),
				at: 1,
				action: "session.schema.ready",
				actor: { kind: "hub" as const, id: null },
				refs: {},
			};
			first.store.write((tx) => first.audit.append(tx, event));
			first.store.read((db) => first.audit.verify(db));
			const audit = first.store.read((db) => first.audit.exportVerifiedJsonl(db));
			expect(audit.count).toBe(1);
			expect(JSON.parse(audit.jsonl).action).toBe("session.schema.ready");
			await first.close();
			expectErased(firstKey);

			firstOpening = false;
			const second = await f.open();
			expectSchemas(second.store);
			expect(order).toEqual([...EXPECTED, ...EXPECTED].map(([namespace]) => namespace));
			expect(applied.slice(EXPECTED.length)).toEqual(EXPECTED.map(() => []));
			expect(second.store.read(bookkeeping)).toEqual(migrations);
			expect([second.hubId, second.hid, second.identity.certificate]).toEqual(identity);
			second.store.read((db) => second.audit.verify(db));
			expect(second.store.read((db) => second.audit.exportVerifiedJsonl(db))).toEqual(audit);
		} finally {
			spy.mockRestore();
		}
	});

	it.each([
		"accounts",
		"pluginregistry",
		"pluginactivation",
		"adminchallenges",
		"pendingadmin",
		"backup",
		"backupops",
		"backupchallenges",
		"providerconsents",
		"hubkeys",
		"content",
		"chatcontent",
	] as const)(
		"closes the real failed store, erases the handed key and recovers after a %s migration fault",
		async (failedNamespace) => {
			let failedStore: HubStore | undefined;
			let pendingIdentity: unknown;
			const order: string[] = [];
			const spy = vi.spyOn(HubStore.prototype, "migrate").mockImplementation(async function (
				this: HubStore,
				namespace: string,
			) {
				order.push(namespace);
				if (namespace === failedNamespace) {
					failedStore = this;
					pendingIdentity = this.read((db) => db.get(PENDING_IDENTITY));
					throw new Error("DYTEST-PRIVATE-SCHEMA-MIGRATION");
				}
				return migrateStore.call(this, namespace);
			});
			try {
				const key = f.key();
				const error = await refusal(f.open({ masterKey: key }));
				expect(error).toMatchObject({ code: "STORE_UNAVAILABLE", message: "STORE_UNAVAILABLE" });
				expect(error.cause).toBeUndefined();
				expect(String(error)).not.toContain("DYTEST-PRIVATE-SCHEMA-MIGRATION");
				expectErased(key);
				const failedIndex = EXPECTED.findIndex(([namespace]) => namespace === failedNamespace);
				expect(failedIndex).toBeGreaterThanOrEqual(0);
				expect(order).toEqual(EXPECTED.slice(0, failedIndex + 1).map(([namespace]) => namespace));
				expect(pendingIdentity).toEqual({ transport: 1, signing: 1, certificate: 1 });
				expect(failedStore).toBeInstanceOf(HubStore);
				expect(() =>
					readStore.call(failedStore as HubStore, (db: SqlReader) => db.get("SELECT 1")),
				).toThrow("unavailable");
				spy.mockRestore();
				const recovered = await f.open();
				expectSchemas(recovered.store);
				recovered.store.read((db) => recovered.audit.verify(db));
				expect(recovered.hubId).toBe(recovered.identity.hubId);
				expect(recovered.store.read((db) => db.get(PENDING_IDENTITY))).toEqual({
					transport: 0,
					signing: 0,
					certificate: 0,
				});
				const identity = [recovered.hubId, recovered.hid, recovered.identity.certificate];
				await recovered.close();
				const reopened = await f.open();
				expect([reopened.hubId, reopened.hid, reopened.identity.certificate]).toEqual(identity);
			} finally {
				spy.mockRestore();
				if (failedStore) closeStore.call(failedStore);
			}
		},
	);
});

describe("a schema file that isn't usable", () => {
	it.each(UNUSABLE)(
		"creates no hub while the %s file %s is %s and opens afterwards",
		async (namespace, file, state) => {
			Object.assign(broken, { file: path.join(FOLDERS[namespace], file), state });
			const key = f.key();
			const error = await refusal(f.open({ masterKey: key }));
			expect(error).toMatchObject({ code: "STORE_UNAVAILABLE", message: "STORE_UNAVAILABLE" });
			expect(inspect(error, { showHidden: true })).not.toContain(file);
			expectErased(key);
			expect(listing(f.folder)).toEqual(["run"]);
			broken.file = "";
			const session = await f.open();
			expectSchemas(session.store);
			session.store.read((db) => session.audit.verify(db));
		},
	);

	it.each(UNUSABLE)(
		"creates no native storage while the %s file %s is %s and opens afterwards",
		async (namespace, file, state) => {
			const options = { filename: f.database, nativeBinding, masterKey: f.key(), create: true };
			Object.assign(broken, { file: path.join(FOLDERS[namespace], file), state });
			await expect(openNativeStorage(options)).rejects.toThrow(
				new Error("Hub schema files are missing or unreadable"),
			);
			expect(listing(f.folder)).toEqual([]);
			broken.file = "";
			const store = await openNativeStorage(options);
			try {
				expectSchemas(store);
			} finally {
				store.close();
			}
		},
	);

	it("adds nothing to a hub that still waits for later schemas", async () => {
		const before = await olderHub();
		const file = path.join(HUB_NAMESPACES.outbox, "0001_proposals.sql");
		Object.assign(broken, { file, state: "missing" });
		const key = f.key();
		expect((await refusal(f.open({ masterKey: key }))).code).toBe("STORE_UNAVAILABLE");
		expectErased(key);
		broken.file = "";
		const check = new HubStore({ filename: f.database, nativeBinding, masterKey: f.key() });
		try {
			const tables = check.read((db) =>
				db.all<{ name: string }>("SELECT name FROM main.sqlite_schema WHERE type='table'"),
			);
			expect(
				tables
					.map(({ name }) => name)
					.filter((name) => name.startsWith("_migrations_"))
					.toSorted(),
			).toEqual([
				"_migrations_audit",
				"_migrations_audit_lock",
				"_migrations_core",
				"_migrations_core_lock",
			]);
		} finally {
			check.close();
		}
		expect(kept(await f.open())).toEqual(before);
	});
});

describe("a hub from before the later schemas", () => {
	it("applies only those schemas and keeps its identity and audit", async () => {
		const before = await olderHub();
		const applied: { namespace: string; names: string[] }[] = [];
		const spy = vi.spyOn(HubStore.prototype, "migrate").mockImplementation(async function (
			this: HubStore,
			namespace: string,
		) {
			const names = await migrateStore.call(this, namespace);
			applied.push({ namespace, names });
			return names;
		});
		try {
			const session = await f.open();
			expect(applied).toEqual(
				EXPECTED.map(([namespace, names]) => ({
					namespace,
					names: namespace === "audit" || namespace === "core" ? [] : names,
				})),
			);
			expectSchemas(session.store);
			expect([session.hubId, session.hid]).toEqual([session.identity.hubId, session.identity.hid]);
			expect(kept(session)).toEqual(before);
		} finally {
			spy.mockRestore();
		}
	});
});
