import { accessSync, constants, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { REPLY_SOURCE_MIGRATIONS } from "../../src/drafts/reply-source.ts";
import {
	assertHubSchemaFiles,
	CONTENT_NAMESPACES,
	HUB_NAMESPACES,
	LATER_NAMESPACES,
	migrateHubSchemas,
	migrateHubStore,
} from "../../src/kernel/namespaces.ts";
import type { HubStore } from "../../src/store/store.ts";
import { CONTENT_MIGRATIONS } from "../../src/sync/apply.ts";
import { CHAT_CONTENT_MIGRATIONS } from "../../src/sync/chat-store.ts";
import { RAW_CONTENT_MIGRATIONS } from "../../src/sync/raw-store.ts";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return { ...actual, accessSync: vi.fn(), readFileSync: vi.fn(actual.readFileSync) };
});

const requiredRevisionAsset = path.join(HUB_NAMESPACES.revisions, "0002_immutable_revisions.sql");
const requiredCredentialAsset = path.join(
	HUB_NAMESPACES.credentials,
	"0002_sealed_credentials.sql",
);
const requiredReceiptAssets = [
	path.join(HUB_NAMESPACES.tickets, "0002_gmail_receipts.sql"),
	path.join(HUB_NAMESPACES.tickets, "0003_slack_receipts.sql"),
];
const requiredAccountAsset = path.join(HUB_NAMESPACES.accounts, "0001_accounts.sql");
const requiredRegistryAsset = path.join(HUB_NAMESPACES.pluginregistry, "0001_registry.sql");
const requiredBackupAsset = path.join(HUB_NAMESPACES.backup, "0001_backup_recovery.sql");
const requiredOwnerSettingsAsset = path.join(
	HUB_NAMESPACES.ownersettings,
	"0001_owner_settings.sql",
);
const requiredJournalAsset = path.join(HUB_NAMESPACES.gmailpoll, "0001_poll_journal.sql");
const requiredContactsAsset = path.join(HUB_NAMESPACES.contacts, "0001_known_contacts.sql");
const source = path.resolve(import.meta.dirname, "../../src");
const expectedFolders = [
	["audit", "store/migrations/audit"],
	["core", "store/migrations/core"],
	["devices", "identity/devices-migrations"],
	["jobs", "jobs/jobs-migrations"],
	["events", "events/events-migrations"],
	["revisions", "drafts/migrations"],
	["credentials", "credentials/migrations"],
	["tickets", "outbox/migrations"],
	["accounts", "accounts/migrations"],
	["pluginregistry", "plugins/registry/migrations"],
	["pluginactivation", "plugins/activation/migrations"],
	["outbox", "outbox/propose-migrations"],
	["challenges", "identity/challenges-migrations"],
	["verifier", "outbox/verifier-migrations"],
	["admin", "identity/admin-migrations"],
	["adminchallenges", "identity/admin-challenge-migrations"],
	["pendingadmin", "identity/pending-admin/migrations"],
	["backup", "recovery/backup-migrations"],
	["backupops", "identity/backup-migrations"],
	["backupchallenges", "identity/backup-challenge-migrations"],
	["ownersettings", "api/migrations"],
	["replysources", "drafts/reply-source-migrations"],
	["gmailcredentials", "channels/gmail/connection/credential-migrations"],
	["gmailpoll", "channels/gmail/poll-journal-migrations"],
	["gmailconnections", "channels/gmail/connection/connection-migrations"],
	["gmailsends", "channels/gmail/sent-evidence-migrations"],
	["contacts", "contacts/migrations"],
	["draftruns", "ai/run-migrations"],
	["providerconsents", "policy/consent-migrations"],
	["hubkeys", "identity/hub-key-rotation/migrations"],
	["gmailretention", "channels/gmail/retention-migrations"],
] as const;
const namespaces = expectedFolders.map(([namespace]) => namespace);
const expectedContentFolders = [
	["content", "sync/migrations"],
	["rawcontent", "sync/raw-migrations"],
	["chatcontent", "sync/chat-migrations"],
	["gmailsync", "channels/gmail/sync-migrations"],
] as const;
const contentNamespaces = expectedContentFolders.map(([namespace]) => namespace);
const FOLDERS: Readonly<Record<string, string>> = { ...HUB_NAMESPACES, ...CONTENT_NAMESPACES };
const requiredAssets = [
	"store/migrations/audit/0001_chain.sql",
	"store/migrations/core/0001_identity.sql",
	"store/migrations/core/0002_native_runtime_state.sql",
	"identity/devices-migrations/0001_devices.sql",
	"identity/devices-migrations/0002_device_listeners.sql",
	"identity/devices-migrations/0003_device_recovery.sql",
	"jobs/jobs-migrations/0001_jobs.sql",
	"events/events-migrations/0001_events.sql",
	"drafts/migrations/0001_native_revisions.sql",
	"drafts/migrations/0002_immutable_revisions.sql",
	"credentials/migrations/0001_credentials.sql",
	"credentials/migrations/0002_sealed_credentials.sql",
	"credentials/migrations/0003_open_credential_kinds.sql",
	"outbox/migrations/0001_send_attempts.sql",
	"outbox/migrations/0002_gmail_receipts.sql",
	"outbox/migrations/0003_slack_receipts.sql",
	"accounts/migrations/0001_accounts.sql",
	"plugins/registry/migrations/0001_registry.sql",
	"plugins/registry/migrations/0002_candidates.sql",
	"plugins/activation/migrations/0001_instances.sql",
	"outbox/propose-migrations/0001_proposals.sql",
	"identity/challenges-migrations/0001_challenges.sql",
	"outbox/verifier-migrations/0001_approvals.sql",
	"identity/admin-migrations/0001_operations.sql",
	"identity/admin-challenge-migrations/0001_admin_challenges.sql",
	"identity/pending-admin/migrations/0001_pending_operations.sql",
	"identity/pending-admin/migrations/0002_challenges.sql",
	"recovery/backup-migrations/0001_backup_recovery.sql",
	"identity/backup-migrations/0001_backup_operations.sql",
	"identity/backup-challenge-migrations/0001_backup_challenges.sql",
	"api/migrations/0001_owner_settings.sql",
	"api/migrations/0002_scheduling_notice.sql",
	"drafts/reply-source-migrations/0001_reply_source.sql",
	"channels/gmail/connection/credential-migrations/0001_credentials.sql",
	"channels/gmail/poll-journal-migrations/0001_poll_journal.sql",
	"channels/gmail/connection/connection-migrations/0001_connections.sql",
	"channels/gmail/sent-evidence-migrations/0001_gmail_sends.sql",
	"contacts/migrations/0001_known_contacts.sql",
	"ai/run-migrations/0001_native_draft_runs.sql",
	"policy/consent-migrations/0001_native_provider_consents.sql",
	"policy/consent-migrations/0002_policy_approvals.sql",
	"identity/hub-key-rotation/migrations/0001_rotations.sql",
	"channels/gmail/retention-migrations/0001_disconnect.sql",
].map((file) => path.join(source, file));
const contentAssets = [
	"sync/migrations/0001_content.sql",
	"sync/migrations/0002_parsed.sql",
	"sync/migrations/0003_sync.sql",
	"sync/migrations/0004_sync_anchors.sql",
	"sync/migrations/0005_parsed_search.sql",
	"sync/migrations/0006_metadata_receipt.sql",
	"sync/migrations/0007_keep_parsed.sql",
	"sync/migrations/0008_message_tokens.sql",
	"sync/migrations/0009_search_headers.sql",
	"sync/migrations/0010_removed_texts.sql",
	"sync/migrations/0013_own_mail.sql",
	"sync/migrations/0014_message_heads.sql",
	"sync/raw-migrations/0001_raw.sql",
	"sync/raw-migrations/0002_account_purge.sql",
	"sync/raw-migrations/0003_sent_id.sql",
	"sync/chat-migrations/0001_chat.sql",
	"sync/chat-migrations/0002_message_tokens.sql",
	"channels/gmail/sync-migrations/0001_sync_state.sql",
	"channels/gmail/sync-migrations/0002_rescans.sql",
	"channels/gmail/sync-migrations/0003_bodies.sql",
	"channels/gmail/sync-migrations/0004_prefetch.sql",
].map((file) => path.join(source, file));
const allAssets = [...requiredAssets, ...contentAssets];
const laterAssets = [
	["outbox", "outbox/propose-migrations/0001_proposals.sql"],
	["challenges", "identity/challenges-migrations/0001_challenges.sql"],
	["verifier", "outbox/verifier-migrations/0001_approvals.sql"],
	["admin", "identity/admin-migrations/0001_operations.sql"],
	["adminchallenges", "identity/admin-challenge-migrations/0001_admin_challenges.sql"],
	["pendingadmin", "identity/pending-admin/migrations/0001_pending_operations.sql"],
	["backupops", "identity/backup-migrations/0001_backup_operations.sql"],
	["backupchallenges", "identity/backup-challenge-migrations/0001_backup_challenges.sql"],
	["replysources", "drafts/reply-source-migrations/0001_reply_source.sql"],
	["draftruns", "ai/run-migrations/0001_native_draft_runs.sql"],
	["providerconsents", "policy/consent-migrations/0002_policy_approvals.sql"],
	["hubkeys", "identity/hub-key-rotation/migrations/0001_rotations.sql"],
] as const;
const access = vi.mocked(accessSync);
const read = vi.mocked(readFileSync);

afterEach(() => {
	access.mockReset();
	read.mockReset();
});

// A recording callback exercises the namespace helper alone, without opening native storage.
function recorder(): { store: HubStore; calls: string[] } {
	const calls: string[] = [];
	const store = {
		async migrate(namespace: string): Promise<string[]> {
			calls.push(namespace);
			return [];
		},
	} as unknown as HubStore;
	return { store, calls };
}

it("checks every required asset and migrates every namespace exactly once", async () => {
	const { store, calls } = recorder();
	await migrateHubSchemas(store);
	expect(Object.keys(HUB_NAMESPACES)).toEqual(namespaces);
	expect(
		Object.fromEntries(
			Object.entries(HUB_NAMESPACES).map(([namespace, folder]) => [
				namespace,
				path.resolve(folder),
			]),
		),
	).toEqual(
		Object.fromEntries(
			expectedFolders.map(([namespace, folder]) => [namespace, path.resolve(source, folder)]),
		),
	);
	expect(access.mock.calls).toEqual(requiredAssets.map((file) => [file, constants.R_OK]));
	expect(access).toHaveBeenCalledWith(requiredRevisionAsset, constants.R_OK);
	expect(access).toHaveBeenCalledWith(requiredCredentialAsset, constants.R_OK);
	expect(access).toHaveBeenCalledWith(requiredAccountAsset, constants.R_OK);
	expect(access).toHaveBeenCalledWith(requiredRegistryAsset, constants.R_OK);
	expect(access).toHaveBeenCalledWith(requiredBackupAsset, constants.R_OK);
	expect(access).toHaveBeenCalledWith(requiredOwnerSettingsAsset, constants.R_OK);
	expect(access).toHaveBeenCalledWith(requiredJournalAsset, constants.R_OK);
	expect(access).toHaveBeenCalledWith(requiredContactsAsset, constants.R_OK);
	expect(calls).toEqual(namespaces);
	expect(new Set(calls).size).toBe(namespaces.length);
});

it("keeps synced content in its own list of four namespaces, which no backup is built from", () => {
	expect(Object.keys(CONTENT_NAMESPACES)).toEqual(contentNamespaces);
	expect(
		Object.entries(CONTENT_NAMESPACES).map(([namespace, folder]) => [
			namespace,
			path.resolve(folder),
		]),
	).toEqual(
		expectedContentFolders.map(([namespace, folder]) => [namespace, path.resolve(source, folder)]),
	);
	expect(contentNamespaces.filter((name) => Object.hasOwn(HUB_NAMESPACES, name))).toEqual([]);
	expect(Object.isFrozen(CONTENT_NAMESPACES)).toBe(true);
});

it("uses the folders that the services themselves name", () => {
	expect(
		[
			HUB_NAMESPACES.replysources,
			CONTENT_NAMESPACES.content,
			CONTENT_NAMESPACES.rawcontent,
			CONTENT_NAMESPACES.chatcontent,
		].map((folder) => path.resolve(folder)),
	).toEqual(
		[
			REPLY_SOURCE_MIGRATIONS,
			CONTENT_MIGRATIONS,
			RAW_CONTENT_MIGRATIONS,
			CHAT_CONTENT_MIGRATIONS,
		].map((folder) => path.resolve(folder)),
	);
});

it("migrates synced content after all of the hub's own schemas, each namespace once", async () => {
	const { store, calls } = recorder();
	await migrateHubStore(store);
	expect(calls).toEqual([...namespaces, ...contentNamespaces]);
	expect(access.mock.calls).toEqual(allAssets.map((file) => [file, constants.R_OK]));
	expect(new Set(allAssets).size).toBe(allAssets.length);
});

it("requires every schema file in the delivered folders", () => {
	assertHubSchemaFiles();
	const delivered = Object.values(FOLDERS).flatMap((folder) =>
		readdirSync(folder).map((file) => path.join(folder, file)),
	);
	expect(
		access.mock.calls.map(([file]) => path.resolve(String(file))).toSorted(),
		"A new migration file must join the required files in kernel/namespaces.ts",
	).toEqual(delivered.map((file) => path.resolve(file)).toSorted());
});

it("lets a backup lack no namespace until a release adds one", () => {
	expect(LATER_NAMESPACES).toEqual([]);
	expect(Object.isFrozen(LATER_NAMESPACES)).toBe(true);
});

it("checks the same required assets before a store exists", () => {
	assertHubSchemaFiles();
	expect(access.mock.calls).toEqual(allAssets.map((file) => [file, constants.R_OK]));
});

/** The check's one error for an asset that isn't usable: fixed, and without its name. */
function expectRefused(asset: string): void {
	let failure: unknown;
	try {
		assertHubSchemaFiles();
	} catch (error) {
		failure = error;
	}
	expect(failure, asset).toEqual(new Error("Hub schema files are missing or unreadable"));
	expect(inspect(failure, { showHidden: true })).not.toContain(path.basename(asset));
}

it.each(allAssets.map((file) => path.relative(source, file)))(
	"refuses a missing %s without naming it",
	(relative) => {
		const asset = path.join(source, relative);
		access.mockImplementation((filename) => {
			if (filename === asset)
				throw Object.assign(new Error(`ENOENT: no such file, access '${asset}'`), {
					code: "ENOENT",
				});
		});
		expectRefused(asset);
	},
);

const unusable: [string, (asset: string) => string][] = [
	[
		"can't be read",
		(asset) => {
			throw Object.assign(new Error(`EPERM: operation not permitted, open '${asset}'`), {
				code: "EPERM",
			});
		},
	],
	["is empty", () => ""],
	["holds only zeros", () => "\0".repeat(512)],
];
it.each(unusable)("refuses every asset that passes the access check but %s", (_, content) => {
	for (const asset of allAssets) {
		read.mockImplementation((filename) => (filename === asset ? content(asset) : "SELECT 1;"));
		expectRefused(asset);
	}
});

it("migrates each namespace right after the last check of its required assets", async () => {
	const events: string[] = [];
	access.mockImplementation((filename) => {
		events.push(`check ${path.dirname(path.resolve(String(filename)))}`);
	});
	const store = {
		async migrate(namespace: string): Promise<string[]> {
			events.push(`migrate ${path.resolve(FOLDERS[namespace] as string)}`);
			return [];
		},
	} as unknown as HubStore;
	await migrateHubStore(store);
	// Judged from the observed checks alone, so it holds wherever a namespace's rows sit.
	const checks = events.filter((event) => event.startsWith("check "));
	expect(new Set(checks).size).toBe(namespaces.length + contentNamespaces.length);
	expect(events).toEqual(
		checks.flatMap((event, index) =>
			checks.lastIndexOf(event) === index ? [event, `migrate ${event.slice(6)}`] : [event],
		),
	);
});

it("refuses a missing middle asset before any version of its namespace migrates", async () => {
	const events: string[] = [];
	const missing = Object.assign(new Error("Required middle asset missing"), { code: "ENOENT" });
	let absent: unknown;
	access.mockImplementation((filename) => {
		events.push(`check ${path.dirname(path.resolve(String(filename)))}`);
		if (filename === absent) throw missing;
	});
	const store = {
		async migrate(namespace: string): Promise<string[]> {
			events.push(
				`migrate ${path.resolve(HUB_NAMESPACES[namespace as keyof typeof HUB_NAMESPACES])}`,
			);
			return [];
		},
	} as unknown as HubStore;
	await migrateHubSchemas(store);
	// Judged from the observed checks alone: a folder's asset checked between its first and last.
	const checks = events.filter((event) => event.startsWith("check "));
	const middle = checks.findIndex(
		(event, index) => checks.indexOf(event) < index && index < checks.lastIndexOf(event),
	);
	const folder = checks[middle]?.slice(6);
	expect(folder).toBeDefined();
	absent = access.mock.calls[middle]?.[0];
	events.length = 0;
	await expect(migrateHubSchemas(store)).rejects.toBe(missing);
	expect(events).not.toContain(`migrate ${folder}`);
	expect(events).toEqual(
		checks
			.slice(0, middle + 1)
			.flatMap((event, index) =>
				checks.lastIndexOf(event) === index ? [event, `migrate ${event.slice(6)}`] : [event],
			),
	);
});

it("refuses a missing revision immutability asset before later namespaces can migrate", async () => {
	const { store, calls } = recorder();
	const missing = Object.assign(new Error("Required revision asset missing"), { code: "ENOENT" });
	access.mockImplementation((filename) => {
		if (filename === requiredRevisionAsset) throw missing;
	});
	await expect(migrateHubSchemas(store)).rejects.toBe(missing);
	expect(access).toHaveBeenCalledWith(requiredRevisionAsset, constants.R_OK);
	expect(calls).not.toContain("revisions");
	expect(calls).not.toContain("credentials");
	expect(calls).not.toContain("tickets");
	expect(calls).not.toContain("accounts");
});

it("refuses a missing credential sealing asset before tickets can migrate", async () => {
	const { store, calls } = recorder();
	const missing = Object.assign(new Error("Required credential asset missing"), { code: "ENOENT" });
	access.mockImplementation((filename) => {
		if (filename === requiredCredentialAsset) throw missing;
	});
	await expect(migrateHubSchemas(store)).rejects.toBe(missing);
	expect(access).toHaveBeenCalledWith(requiredCredentialAsset, constants.R_OK);
	expect(calls).not.toContain("credentials");
	expect(calls).not.toContain("tickets");
	expect(calls).not.toContain("accounts");
});

it.each(requiredReceiptAssets.map((asset) => [path.basename(asset), asset]))(
	"refuses a missing %s asset before tickets can migrate",
	async (_, asset) => {
		const { store, calls } = recorder();
		const missing = Object.assign(new Error("Required receipt asset missing"), { code: "ENOENT" });
		access.mockImplementation((filename) => {
			if (filename === asset) throw missing;
		});
		await expect(migrateHubSchemas(store)).rejects.toBe(missing);
		expect(access).toHaveBeenCalledWith(asset, constants.R_OK);
		expect(calls.filter((namespace) => namespace === "credentials")).toHaveLength(1);
		expect(calls).not.toContain("tickets");
		expect(calls).not.toContain("accounts");
	},
);

it("refuses a missing account asset before its namespace can migrate", async () => {
	const { store, calls } = recorder();
	const missing = Object.assign(new Error("Required account asset missing"), { code: "ENOENT" });
	access.mockImplementation((filename) => {
		if (filename === requiredAccountAsset) throw missing;
	});
	await expect(migrateHubSchemas(store)).rejects.toBe(missing);
	expect(calls).toContain("tickets");
	expect(calls).not.toContain("accounts");
});

it("refuses a missing plugin registry asset before its namespace can migrate", async () => {
	const { store, calls } = recorder();
	const missing = Object.assign(new Error("Required registry asset missing"), { code: "ENOENT" });
	access.mockImplementation((filename) => {
		if (filename === requiredRegistryAsset) throw missing;
	});
	await expect(migrateHubSchemas(store)).rejects.toBe(missing);
	expect(access).toHaveBeenCalledWith(requiredRegistryAsset, constants.R_OK);
	expect(calls).toContain("accounts");
	expect(calls).not.toContain("pluginregistry");
});

it("refuses a missing backup binding asset before its namespace can migrate", async () => {
	const { store, calls } = recorder();
	const missing = Object.assign(new Error("Required backup asset missing"), { code: "ENOENT" });
	access.mockImplementation((filename) => {
		if (filename === requiredBackupAsset) throw missing;
	});
	await expect(migrateHubSchemas(store)).rejects.toBe(missing);
	expect(access.mock.calls).toEqual(
		requiredAssets
			.slice(0, requiredAssets.indexOf(requiredBackupAsset) + 1)
			.map((file) => [file, constants.R_OK]),
	);
	expect(calls).toEqual(namespaces.slice(0, namespaces.indexOf("backup")));
	expect(calls).not.toContain("backup");
});

it("refuses a missing owner settings asset before its namespace can migrate", async () => {
	const { store, calls } = recorder();
	const missing = Object.assign(new Error("Required owner settings asset missing"), {
		code: "ENOENT",
	});
	access.mockImplementation((filename) => {
		if (filename === requiredOwnerSettingsAsset) throw missing;
	});
	await expect(migrateHubSchemas(store)).rejects.toBe(missing);
	expect(access.mock.calls).toEqual(
		requiredAssets
			.slice(0, requiredAssets.indexOf(requiredOwnerSettingsAsset) + 1)
			.map((file) => [file, constants.R_OK]),
	);
	expect(calls).toEqual(namespaces.slice(0, namespaces.indexOf("ownersettings")));
	expect(calls).not.toContain("ownersettings");
});

it("refuses a missing known contacts asset before its namespace can migrate", async () => {
	const { store, calls } = recorder();
	const missing = Object.assign(new Error("Required contacts asset missing"), { code: "ENOENT" });
	access.mockImplementation((filename) => {
		if (filename === requiredContactsAsset) throw missing;
	});
	await expect(migrateHubSchemas(store)).rejects.toBe(missing);
	expect(access.mock.calls).toEqual(
		requiredAssets
			.slice(0, requiredAssets.indexOf(requiredContactsAsset) + 1)
			.map((file) => [file, constants.R_OK]),
	);
	expect(calls).toEqual(namespaces.slice(0, namespaces.indexOf("contacts")));
	expect(calls).not.toContain("contacts");
});

it.each(laterAssets)(
	"refuses a missing %s asset after only the preceding namespaces migrate",
	async (namespace, relative) => {
		const { store, calls } = recorder();
		const asset = path.join(source, relative);
		const missing = Object.assign(new Error("Required asset missing"), { code: "ENOENT" });
		access.mockImplementation((filename) => {
			if (filename === asset) throw missing;
		});
		await expect(migrateHubSchemas(store)).rejects.toBe(missing);
		expect(access.mock.calls).toEqual(
			requiredAssets
				.slice(0, requiredAssets.indexOf(asset) + 1)
				.map((file) => [file, constants.R_OK]),
		);
		expect(calls).toEqual(namespaces.slice(0, namespaces.indexOf(namespace)));
		expect(calls).not.toContain(namespace);
		expect(calls.filter((name) => name === "credentials")).toHaveLength(1);
	},
);

it.each(contentAssets.map((file) => path.relative(source, file)))(
	"refuses a missing %s after only the preceding namespaces migrate",
	async (relative) => {
		const { store, calls } = recorder();
		const asset = path.join(source, relative);
		const missing = Object.assign(new Error("Required asset missing"), { code: "ENOENT" });
		access.mockImplementation((filename) => {
			if (filename === asset) throw missing;
		});
		await expect(migrateHubStore(store)).rejects.toBe(missing);
		const folder = path.dirname(relative).split(path.sep).join("/");
		const stopped = expectedContentFolders.findIndex(([, name]) => name === folder);
		expect(stopped).toBeGreaterThanOrEqual(0);
		expect(calls).toEqual([...namespaces, ...contentNamespaces.slice(0, stopped)]);
	},
);

it("refuses a missing Gmail poll journal asset before its namespace can migrate", async () => {
	const { store, calls } = recorder();
	const missing = Object.assign(new Error("Required journal asset missing"), { code: "ENOENT" });
	access.mockImplementation((filename) => {
		if (filename === requiredJournalAsset) throw missing;
	});
	await expect(migrateHubSchemas(store)).rejects.toBe(missing);
	expect(calls).toContain("gmailcredentials");
	expect(calls).not.toContain("gmailpoll");
});
