import assert from "node:assert/strict";
import { createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

// These expectations are independent of the production namespace inventory.
const migrations = [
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
	["content", ["0001_content", "0002_parsed", "0003_sync", "0004_sync_anchors", "0005_parsed_search", "0006_metadata_receipt", "0007_keep_parsed", "0008_message_tokens", "0009_search_headers", "0010_removed_texts", "0013_own_mail", "0014_message_heads"]],
	["rawcontent", ["0001_raw", "0002_account_purge", "0003_sent_id"]],
	["chatcontent", ["0001_chat", "0002_message_tokens"]],
	["gmailsync", ["0001_sync_state", "0002_rescans", "0003_bodies", "0004_prefetch"]],
];
const businessTables = [
	"audit_meta", "audit_events", "hub_meta", "hub_identity_rotations", "users", "approval_pins", "jobs", "jobs_meta",
	"events", "event_meta", "native_drafts", "native_draft_revisions", "native_draft_locks",
	"credentials", "native_send_attempts", "native_gmail_send_receipts", "native_slack_send_receipts", "device_authority", "device_recovery", "devices", "accounts",
	"plugin_generations", "plugin_versions", "plugin_registry_identities", "plugin_candidates", "plugin_instances",
	"outbox", "approval_challenges", "pair_confirm_operations", "approvals",
	"native_admin_operations", "native_admin_challenges", "pending_admin_operations", "pending_admin_challenges", "native_backup_recovery",
	"native_backup_operations", "native_backup_challenges",
	"native_runtime_settings", "owner_settings", "native_reply_sources", "known_contacts", "draft_runs", "scheduling_notices", "device_listener_binds", "device_listener_advertised",
	"native_provider_consents", "native_auto_drafts",
	"content_checkpoints", "content_conversations", "content_messages", "content_message_tokens", "content_own_mail", "content_pages", "content_parsed_messages", "content_parsed_removed",
	"content_parsed_fts", "content_parsed_fts_config", "content_parsed_fts_data", "content_parsed_fts_docsize",
	"content_parsed_fts_idx", "sync_scans", "sync_scan_pages", "sync_page_observations", "sync_scan_anchors",
	"rawcontent_objects", "rawcontent_chunks",
	"chatcontent_checkpoints", "chatcontent_channels", "chatcontent_threads", "chatcontent_messages",
	"chatcontent_message_tokens",
	"gmail_credentials", "gmail_poll_journal", "gmail_connection_flows", "gmail_account_clients", "gmail_disconnects", "gmail_sync_state", "gmail_rescans", "gmail_rescan_checks", "gmail_bodies", "committed_body_evictions", "gmail_prefetch", "native_gmail_sends",
].sort();
let phase = "admission";

async function main() {
	assert.equal(process.permission?.has("net"), false);
	const [nativeBinding, mode, hub] = process.argv.slice(2);
	assert.equal(typeof nativeBinding, "string");
	assert.ok(["positive", "missing-audit", "missing-credentials", "missing-sealed-credentials", "invalid-credentials", "missing-revision-immutability", "missing-devices", "invalid-devices", "missing-gmail-receipts", "missing-slack-receipts", "missing-accounts", "missing-pluginregistry", "missing-pluginactivation", "missing-outbox", "missing-challenges", "missing-verifier", "missing-admin", "missing-adminchallenges", "missing-pendingadmin", "missing-backup", "missing-backupops", "missing-backupchallenges", "missing-ownersettings", "missing-replysources", "missing-contacts", "missing-draftruns", "missing-providerconsents", "missing-hubkeys", "missing-content", "invalid-content", "missing-rawcontent", "missing-chatcontent", "missing-gmailsync"].includes(mode));
	assert.equal(typeof hub, "string");
	for (const denied of ["src/store/migrations/audit/0001_chain.sql", "dist/index.mjs"]) {
		assert.throws(() => readFileSync(path.join(hub, denied)), { code: "ERR_ACCESS_DENIED" });
	}
	mkdirSync(path.join(import.meta.dirname, "data"));
	const folder = realpathSync.native(path.join(import.meta.dirname, "data"));
	const filename = path.join(folder, "draftyak.db");
	const Database = createRequire(import.meta.url)("better-sqlite3-multiple-ciphers");
	const nativeClose = Database.prototype.close;
	const bytes = randomBytes(32);
	const keys = [];
	const sessions = [];
	const stores = new Set();
	let closed = 0;
	let recoveryCapsule = false;
	// Install before importing the bundle: the store captures the actual native close once.
	Database.prototype.close = function (...args) {
		const owned = this.name === filename;
		const wasOpen = this.open;
		const result = Reflect.apply(nativeClose, this, args);
		if (owned && wasOpen && this.open === false) closed++;
		return result;
	};
	let HubStore, HubIdentity, migrate, loadIdentity, closeStore;
	const requiredAsset = path.join(import.meta.dirname, mode === "missing-revision-immutability"
		? "drafts/migrations/0002_immutable_revisions.sql"
		: mode === "missing-sealed-credentials" ? "credentials/migrations/0002_sealed_credentials.sql"
			: mode === "missing-gmail-receipts" ? "outbox/migrations/0002_gmail_receipts.sql"
			: mode === "missing-slack-receipts" ? "outbox/migrations/0003_slack_receipts.sql"
			: mode === "missing-audit" ? "store/migrations/audit/0001_chain.sql"
			: mode === "missing-accounts" ? "accounts/migrations/0001_accounts.sql"
				: mode === "missing-pluginregistry" ? "plugins/registry/migrations/0001_registry.sql"
				: mode === "missing-pluginactivation" ? "plugins/activation/migrations/0001_instances.sql"
				: mode === "missing-outbox" ? "outbox/propose-migrations/0001_proposals.sql"
				: mode === "missing-challenges" ? "identity/challenges-migrations/0001_challenges.sql"
				: mode === "missing-verifier" ? "outbox/verifier-migrations/0001_approvals.sql"
				: mode === "missing-admin" ? "identity/admin-migrations/0001_operations.sql"
				: mode === "missing-adminchallenges" ? "identity/admin-challenge-migrations/0001_admin_challenges.sql"
				: mode === "missing-pendingadmin" ? "identity/pending-admin/migrations/0001_pending_operations.sql"
				: mode === "missing-backup" ? "recovery/backup-migrations/0001_backup_recovery.sql"
				: mode === "missing-backupops" ? "identity/backup-migrations/0001_backup_operations.sql"
				: mode === "missing-backupchallenges" ? "identity/backup-challenge-migrations/0001_backup_challenges.sql"
				: mode === "missing-ownersettings" ? "api/migrations/0001_owner_settings.sql"
				: mode === "missing-replysources" ? "drafts/reply-source-migrations/0001_reply_source.sql"
				: mode === "missing-contacts" ? "contacts/migrations/0001_known_contacts.sql"
				: mode === "missing-draftruns" ? "ai/run-migrations/0001_native_draft_runs.sql"
				: mode === "missing-providerconsents" ? "consent-migrations/0002_policy_approvals.sql"
				: mode === "missing-hubkeys" ? "identity/hub-key-rotation/migrations/0001_rotations.sql"
				: mode === "missing-content" ? "sync/migrations/0005_parsed_search.sql"
				: mode === "invalid-content" ? "sync/migrations/0006_metadata_receipt.sql"
				: mode === "missing-rawcontent" ? "sync/raw-migrations/0002_account_purge.sql"
				: mode === "missing-chatcontent" ? "chat-migrations/0001_chat.sql"
				: mode === "missing-gmailsync" ? "gmail-sync-migrations/0001_sync_state.sql"
				: mode.endsWith("devices") ? "devices-migrations/0001_devices.sql"
					: "credentials/migrations/0001_credentials.sql");
	const heldAsset = path.join(import.meta.dirname, "held-schema.sql");
	let savedAsset;
	let assetMissing = false;
	let assetInvalid = false;
	try {
		phase = "import";
		const api = await import("./index.mjs");
		({ HubStore, HubIdentity } = api);
		closeStore = HubStore.prototype.close;
		const { MasterKey, HubSessionError, openHubSession } = api;
		const order = [];
		let identities = 0;
		let bookkeepingTables = 0;
		const inspectSchemas = (store) => store.read((db) => {
			const actual = db.all("SELECT name FROM main.sqlite_schema WHERE type='table'")
				.map((row) => row.name);
			assert.deepEqual(actual.filter((name) => !name.startsWith("_migrations_") && !name.startsWith("sqlite_")).sort(), businessTables);
			bookkeepingTables = actual.filter((name) => name.startsWith("_migrations_")).length;
			for (const [namespace, names] of migrations) {
				assert.ok(actual.includes(`_migrations_${namespace}`));
				assert.ok(actual.includes(`_migrations_${namespace}_lock`));
				assert.deepEqual(db.all(`SELECT name FROM main._migrations_${namespace} ORDER BY name`),
					names.map((name) => ({ name })));
			}
			assert.equal(db.get("SELECT count(*) AS n FROM main.native_backup_recovery").n, 0);
			assert.deepEqual(db.get("SELECT singleton, sync_paused FROM main.native_runtime_settings"),
				{ singleton: 1, sync_paused: 0 });
		});
		migrate = HubStore.prototype.migrate;
		HubStore.prototype.migrate = function (namespace) {
			stores.add(this);
			order.push(namespace);
			return Reflect.apply(migrate, this, [namespace]);
		};
		loadIdentity = HubIdentity.loadOrCreate;
		HubIdentity.loadOrCreate = function (store, key) {
			// Count entry attempts even when schema assertions refuse before the genuine loader.
			identities++;
			// This runs before the real identity loader can create any identity.
			inspectSchemas(store);
			return Reflect.apply(loadIdentity, this, [store, key]);
		};
		const key = () => {
			const value = new MasterKey(bytes);
			keys.push(value);
			return value;
		};
		const erased = (value) => {
			let derived;
			try {
				derived = value.derive("audit");
				assert.fail("Session key was retained");
			} catch (error) {
				assert.equal(error instanceof Error && error.message === "Hub is locked", true);
			} finally {
				derived?.fill(0);
			}
		};
		const open = async (ownedKey = key()) => {
			const session = await openHubSession({ folder, nativeBinding, masterKey: ownedKey });
			sessions.push(session);
			if (mode === "positive") {
				session.store.assertMasterKey(ownedKey);
				const code = randomBytes(20);
				let capsule, wrapping, plain, tail, decipher;
				try {
					capsule = ownedKey.wrapRecovery(code);
					assert.equal(capsule.length, 94);
					assert.equal(capsule.subarray(0, 18).equals(Buffer.concat([
						Buffer.from("draftyak-recovery"), Buffer.of(1),
					])), true);
					wrapping = Buffer.from(hkdfSync("sha256", code, capsule.subarray(18, 34),
						"draftyak/v1/recovery", 32));
					decipher = createDecipheriv("aes-256-gcm", wrapping, capsule.subarray(34, 46),
						{ authTagLength: 16 });
					decipher.setAAD(capsule.subarray(0, 18));
					decipher.setAuthTag(capsule.subarray(78));
					plain = decipher.update(capsule.subarray(46, 78));
					tail = decipher.final();
					assert.equal(tail.length, 0);
					assert.equal(plain.equals(bytes), true);
					recoveryCapsule = true;
				} finally {
					try { decipher?.destroy(); } finally {
						for (const secret of [code, capsule, wrapping, plain, tail]) secret?.fill(0);
					}
				}
			}
			return { session, ownedKey };
		};
		const restoreAsset = () => {
			if (assetMissing) {
				renameSync(heldAsset, requiredAsset);
				assetMissing = false;
			}
			if (assetInvalid) {
				writeFileSync(requiredAsset, savedAsset);
				assetInvalid = false;
			}
		};
		let refused = null;
		if (mode !== "positive") {
			phase = "damaged-asset";
			if (mode.startsWith("missing-")) {
				renameSync(requiredAsset, heldAsset);
				assetMissing = true;
			} else {
				savedAsset = readFileSync(requiredAsset);
				writeFileSync(requiredAsset,
					"CREATE TABLE compiled_rollback_marker (singleton INTEGER PRIMARY KEY) STRICT;\nSELECT * FROM compiled_missing_relation;\n");
				assetInvalid = true;
			}
			const failedKey = key();
			const beforeClose = closed;
			await assert.rejects(open(failedKey), (error) => {
				assert.equal(error instanceof HubSessionError, true);
				assert.equal(error.code, "STORE_UNAVAILABLE");
				assert.equal(error.message, "STORE_UNAVAILABLE");
				assert.equal(Object.hasOwn(error, "cause"), false);
				return true;
			});
			refused = "STORE_UNAVAILABLE";
			assert.equal(identities, 0);
			erased(failedKey);
			if (assetMissing) {
				// Every asset is checked first, so no database is created, opened or migrated.
				assert.equal(closed, beforeClose);
				assert.deepEqual(order, []);
				assert.deepEqual(readdirSync(folder), ["run"]);
			} else {
				assert.equal(closed, beforeClose + 1);
				const failed = migrations.findIndex(([namespace]) => mode === `invalid-${namespace}`);
				assert.ok(failed >= 0);
				assert.deepEqual(order, migrations.slice(0, failed + 1).map(([namespace]) => namespace));
				// Inspect the encrypted file after the failed session closed its actual connection.
				const probeKey = key();
				const probe = new HubStore({ filename, nativeBinding, masterKey: probeKey, create: false });
				stores.add(probe);
				try {
					probe.read((db) => {
						assert.equal(db.get("SELECT 1 FROM main.sqlite_schema WHERE name='compiled_rollback_marker'"), undefined);
						assert.deepEqual(db.get("SELECT identity_wrapped,statement_wrapped,identity_cert FROM main.hub_meta WHERE singleton=1"),
							{ identity_wrapped: null, statement_wrapped: null, identity_cert: null });
					});
				} finally {
					probe.close();
					probeKey.destroy();
				}
			}
			restoreAsset();
		}
		phase = "healthy-open";
		const beforeHealthy = order.length;
		const first = await open();
		const identity = [first.session.hubId, first.session.hid];
		const account = {
			id: "00000000000000000000000001", userId: "00000000000000000000000002",
			pluginInstanceId: "00000000000000000000000003", channel: "email", alias: "dytest-mailbox",
			mode: "read_only", status: "active", deletionDeadline: null, historyLimitDays: 30,
			disclosureVersion: 1, createdAt: 1000, address: "dytest@example.invalid",
		};
		const services = (session) => {
			const database = new api.WorkDatabase(session.store);
			const events = new api.EventLog(database, () => 2000);
			return { database, events, accounts: new api.NativeAccounts(database, events, session.audit, () => 2000) };
		};
		let modules;
		try {
			inspectSchemas(first.session.store);
			first.session.store.read((db) => first.session.audit.verify(db));
			const native = services(first.session);
			native.database.write((scope) => native.accounts.create(scope, account));
			modules = first.session.extensions.modules.length;
		} finally {
			await first.session.close();
		}
		erased(first.ownedKey);
		phase = "healthy-reopen";
		const second = await open();
		try {
			assert.equal(second.session.hubId === identity[0] && second.session.hid === identity[1], true);
			inspectSchemas(second.session.store);
			second.session.store.read((db) => second.session.audit.verify(db));
			const native = services(second.session);
			native.database.write((scope) => {
				assert.deepEqual(native.accounts.get(scope, account.userId, account.id), { account, generation: 1 });
				const page = native.events.page(scope, { userId: account.userId, afterSeq: 0 });
				assert.equal(page.events.length, 1);
				assert.equal(page.events[0].kind, "accounts.changed");
				assert.deepEqual(page.events[0].ids, [account.id]);
			});
			assert.equal(second.session.extensions.modules.length, modules);
		} finally {
			await second.session.close();
		}
		erased(second.ownedKey);
		assert.equal(identities, 2);
		assert.deepEqual(order.slice(beforeHealthy), [...migrations, ...migrations].map(([namespace]) => namespace));
		assert.equal(modules, 0);
		process.stdout.write(`${JSON.stringify({
			ok: true, mode, schemas: migrations.length, businessTables: businessTables.length, bookkeepingTables, recoveryCapsule,
			beforeIdentity: true, refused, failedOpenClosed: mode !== "positive",
			failedKeyErased: mode !== "positive", reopened: true, auditVerified: true, accountsRoundTrip: true, modules,
		})}\n`);
	} finally {
		let cleanupFailed = false;
		for (const session of sessions) {
			try { await session.close(); } catch { cleanupFailed = true; }
		}
		for (const store of stores) {
			try { Reflect.apply(closeStore, store, []); } catch { cleanupFailed = true; }
		}
		try {
			for (const value of keys) value.destroy();
		} finally {
			bytes.fill(0);
			try {
				if (assetMissing) renameSync(heldAsset, requiredAsset);
				if (assetInvalid) writeFileSync(requiredAsset, savedAsset);
			} finally {
				savedAsset?.fill(0);
				if (migrate) HubStore.prototype.migrate = migrate;
				if (loadIdentity) HubIdentity.loadOrCreate = loadIdentity;
				Database.prototype.close = nativeClose;
			}
		}
		if (cleanupFailed) throw new Error("Compiled session cleanup failed");
	}
}

await main().catch(() => {
	process.stderr.write(`Compiled session control failed (${phase})\n`);
	process.exitCode = 1;
});
