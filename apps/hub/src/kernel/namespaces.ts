import { accessSync, constants } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EVENT_MIGRATIONS } from "../events/log.ts";
import { DEVICE_MIGRATIONS } from "../identity/devices.ts";
import { JOB_MIGRATIONS } from "../jobs/queue.ts";
import { PROVIDER_CONSENT_MIGRATIONS } from "../policy/consent.ts";
import { captureMigrationPlan } from "../store/migrator.ts";
import { HubStore, type StoreOptions } from "../store/store.ts";

// This module is src/kernel/namespaces.ts in source and part of dist/index.mjs in the build.
// These native services supply their own paths because their built migration folders are flattened.
const root = new URL(import.meta.url.endsWith(".ts") ? "../" : "./", import.meta.url);
const bundled = (folder: string): string => fileURLToPath(new URL(folder, root));

type HubNamespace =
	| "audit"
	| "core"
	| "devices"
	| "jobs"
	| "events"
	| "revisions"
	| "credentials"
	| "tickets"
	| "accounts"
	| "pluginregistry"
	| "pluginactivation"
	| "outbox"
	| "challenges"
	| "verifier"
	| "admin"
	| "adminchallenges"
	| "pendingadmin"
	| "backup"
	| "backupops"
	| "backupchallenges"
	| "ownersettings"
	| "replysources"
	| "gmailcredentials"
	| "gmailpoll"
	| "gmailconnections"
	| "gmailretention"
	| "gmailsends"
	| "contacts"
	| "draftruns"
	| "providerconsents"
	| "hubkeys";
type ContentNamespace = "content" | "rawcontent" | "chatcontent" | "gmailsync";

/** The hub's own state, which every backup holds; callers cannot substitute migration folders. */
export const HUB_NAMESPACES: Readonly<Record<HubNamespace, string>> = Object.freeze({
	audit: bundled("store/migrations/audit"),
	core: bundled("store/migrations/core"),
	devices: DEVICE_MIGRATIONS,
	jobs: JOB_MIGRATIONS,
	events: EVENT_MIGRATIONS,
	revisions: bundled("drafts/migrations"),
	credentials: bundled("credentials/migrations"),
	tickets: bundled("outbox/migrations"),
	accounts: bundled("accounts/migrations"),
	pluginregistry: bundled("plugins/registry/migrations"),
	pluginactivation: bundled("plugins/activation/migrations"),
	outbox: bundled("outbox/propose-migrations"),
	challenges: bundled("identity/challenges-migrations"),
	verifier: bundled("outbox/verifier-migrations"),
	admin: bundled("identity/admin-migrations"),
	adminchallenges: bundled("identity/admin-challenge-migrations"),
	pendingadmin: bundled("identity/pending-admin/migrations"),
	backup: bundled("recovery/backup-migrations"),
	backupops: bundled("identity/backup-migrations"),
	backupchallenges: bundled("identity/backup-challenge-migrations"),
	ownersettings: bundled("api/migrations"),
	replysources: bundled("drafts/reply-source-migrations"),
	gmailcredentials: bundled(
		import.meta.url.endsWith(".ts")
			? "channels/gmail/connection/credential-migrations"
			: "credential-migrations",
	),
	gmailpoll: bundled(
		import.meta.url.endsWith(".ts")
			? "channels/gmail/poll-journal-migrations"
			: "poll-journal-migrations",
	),
	gmailconnections: bundled(
		import.meta.url.endsWith(".ts")
			? "channels/gmail/connection/connection-migrations"
			: "connection-migrations",
	),
	gmailsends: bundled(
		import.meta.url.endsWith(".ts")
			? "channels/gmail/sent-evidence-migrations"
			: "sent-evidence-migrations",
	),
	contacts: bundled("contacts/migrations"),
	draftruns: bundled("ai/run-migrations"),
	providerconsents: PROVIDER_CONSENT_MIGRATIONS,
	hubkeys: bundled("identity/hub-key-rotation/migrations"),
	gmailretention: bundled(
		import.meta.url.endsWith(".ts")
			? "channels/gmail/retention-migrations"
			: "gmail-retention-migrations",
	),
});

/** The namespaces added after the first release: only these may be missing from a backup. */
export const LATER_NAMESPACES: readonly string[] = Object.freeze<HubNamespace[]>([]);

/** Synced mail and chat. No backup holds these tables: a restored hub fetches their rows again. */
export const CONTENT_NAMESPACES: Readonly<Record<ContentNamespace, string>> = Object.freeze({
	content: bundled("sync/migrations"),
	rawcontent: bundled("sync/raw-migrations"),
	chatcontent: bundled(
		import.meta.url.endsWith(".ts") ? "sync/chat-migrations" : "chat-migrations",
	),
	gmailsync: bundled(
		import.meta.url.endsWith(".ts") ? "channels/gmail/sync-migrations" : "gmail-sync-migrations",
	),
});

type Namespace = HubNamespace | ContentNamespace;
type SchemaFiles = readonly (readonly [namespace: Namespace, file: string])[];
const NAMESPACES: Readonly<Record<Namespace, string>> = Object.freeze({
	...HUB_NAMESPACES,
	...CONTENT_NAMESPACES,
});

const HUB_SCHEMAS: SchemaFiles = Object.freeze([
	["audit", "0001_chain.sql"],
	["core", "0001_identity.sql"],
	["core", "0002_native_runtime_state.sql"],
	["devices", "0001_devices.sql"],
	["devices", "0002_device_listeners.sql"],
	["devices", "0003_device_recovery.sql"],
	["jobs", "0001_jobs.sql"],
	["events", "0001_events.sql"],
	["revisions", "0001_native_revisions.sql"],
	["revisions", "0002_immutable_revisions.sql"],
	["credentials", "0001_credentials.sql"],
	["credentials", "0002_sealed_credentials.sql"],
	["credentials", "0003_open_credential_kinds.sql"],
	["tickets", "0001_send_attempts.sql"],
	["tickets", "0002_gmail_receipts.sql"],
	["tickets", "0003_slack_receipts.sql"],
	["accounts", "0001_accounts.sql"],
	["pluginregistry", "0001_registry.sql"],
	["pluginregistry", "0002_candidates.sql"],
	["pluginactivation", "0001_instances.sql"],
	["outbox", "0001_proposals.sql"],
	["challenges", "0001_challenges.sql"],
	["verifier", "0001_approvals.sql"],
	["admin", "0001_operations.sql"],
	["adminchallenges", "0001_admin_challenges.sql"],
	["pendingadmin", "0001_pending_operations.sql"],
	["pendingadmin", "0002_challenges.sql"],
	["backup", "0001_backup_recovery.sql"],
	["backupops", "0001_backup_operations.sql"],
	["backupchallenges", "0001_backup_challenges.sql"],
	["ownersettings", "0001_owner_settings.sql"],
	["ownersettings", "0002_scheduling_notice.sql"],
	["replysources", "0001_reply_source.sql"],
	["gmailcredentials", "0001_credentials.sql"],
	["gmailpoll", "0001_poll_journal.sql"],
	["gmailconnections", "0001_connections.sql"],
	["gmailsends", "0001_gmail_sends.sql"],
	["contacts", "0001_known_contacts.sql"],
	["draftruns", "0001_native_draft_runs.sql"],
	["providerconsents", "0001_native_provider_consents.sql"],
	["providerconsents", "0002_policy_approvals.sql"],
	["hubkeys", "0001_rotations.sql"],
	["gmailretention", "0001_disconnect.sql"],
] as const);
const CONTENT_SCHEMAS: SchemaFiles = Object.freeze([
	["content", "0001_content.sql"],
	["content", "0002_parsed.sql"],
	["content", "0003_sync.sql"],
	["content", "0004_sync_anchors.sql"],
	["content", "0005_parsed_search.sql"],
	["content", "0006_metadata_receipt.sql"],
	["content", "0007_keep_parsed.sql"],
	["content", "0008_message_tokens.sql"],
	["content", "0009_search_headers.sql"],
	["content", "0010_removed_texts.sql"],
	["content", "0013_own_mail.sql"],
	["content", "0014_message_heads.sql"],
	["rawcontent", "0001_raw.sql"],
	["rawcontent", "0002_account_purge.sql"],
	["rawcontent", "0003_sent_id.sql"],
	["chatcontent", "0001_chat.sql"],
	["chatcontent", "0002_message_tokens.sql"],
	["gmailsync", "0001_sync_state.sql"],
	["gmailsync", "0002_rescans.sql"],
	["gmailsync", "0003_bodies.sql"],
	["gmailsync", "0004_prefetch.sql"],
] as const);

const assertPresent = (namespace: Namespace, file: string): void =>
	accessSync(path.join(NAMESPACES[namespace], file), constants.R_OK);

/**
 * Reads the delivered schema files. Refuses if a required one is missing, or if any can't be read or
 * holds no statement; a file cut short after its first statement isn't noticed. The fixed error
 * names no path.
 */
export function assertHubSchemaFiles(): void {
	try {
		for (const [namespace, file] of [...HUB_SCHEMAS, ...CONTENT_SCHEMAS])
			assertPresent(namespace, file);
		// Only a read tells: the access check passes for an empty file or a folder and, on Windows, for
		// a file that its permissions or another program keep closed.
		for (const folder of Object.values(NAMESPACES))
			if (captureMigrationPlan(folder).some(({ sql }) => !sql.includes(";")))
				throw new Error("Empty schema file");
	} catch {
		throw new Error("Hub schema files are missing or unreadable");
	}
}

/**
 * Opens or creates the hub's store on the native schema folders. Their files are read first: a
 * first run without the audit schema would leave a database that every later open refuses.
 */
export function openHubStore(options: Omit<StoreOptions, "migrations">): HubStore {
	assertHubSchemaFiles();
	return new HubStore({ ...options, migrations: NAMESPACES });
}

async function migrateSchemas(store: HubStore, schemas: SchemaFiles): Promise<void> {
	for (const [index, [namespace, file]] of schemas.entries()) {
		// An empty directory must not silently omit a required current schema.
		assertPresent(namespace, file);
		// Each namespace applies all pending versions once its last required asset is checked, wherever
		// its rows sit, so a missing earlier asset never lets a later version apply out of order.
		if (schemas.findLastIndex(([name]) => name === namespace) === index)
			await store.migrate(namespace);
	}
}

/** Migrates the hub's own schemas in order; the caller retains store and key cleanup. */
export async function migrateHubSchemas(store: HubStore): Promise<void> {
	await migrateSchemas(store, HUB_SCHEMAS);
}

/** Migrates a store from openHubStore: the hub's own schemas first, then those of synced content. */
export async function migrateHubStore(store: HubStore): Promise<void> {
	await migrateHubSchemas(store);
	await migrateSchemas(store, CONTENT_SCHEMAS);
}
