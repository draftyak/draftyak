import { expect, it } from "vitest";
import { assertHubMigrations } from "../src/hub-migrations.ts";

const validInventory = [
	"accounts/migrations/0001_accounts.sql",
	"ai/instances/migrations/0001_ai_instances.sql",
	"ai/run-migrations/0001_native_draft_runs.sql",
	"api/migrations/0001_owner_settings.sql",
	"api/migrations/0002_scheduling_notice.sql",
	"chat-migrations/0001_chat.sql",
	"chat-migrations/0002_message_tokens.sql",
	"connection-migrations/0001_connections.sql",
	"consent-migrations/0001_native_provider_consents.sql",
	"consent-migrations/0002_policy_approvals.sql",
	"contacts/migrations/0001_known_contacts.sql",
	"credential-migrations/0001_credentials.sql",
	"credentials/migrations/0001_credentials.sql",
	"credentials/migrations/0002_sealed_credentials.sql",
	"credentials/migrations/0003_open_credential_kinds.sql",
	"devices-migrations/0001_devices.sql",
	"devices-migrations/0002_device_listeners.sql",
	"devices-migrations/0003_device_recovery.sql",
	"drafts/migrations/0001_native_revisions.sql",
	"drafts/migrations/0002_immutable_revisions.sql",
	"drafts/reply-source-migrations/0001_reply_source.sql",
	"events-migrations/0001_events.sql",
	"identity/admin-challenge-migrations/0001_admin_challenges.sql",
	"identity/admin-migrations/0001_operations.sql",
	"identity/backup-challenge-migrations/0001_backup_challenges.sql",
	"identity/backup-migrations/0001_backup_operations.sql",
	"identity/challenges-migrations/0001_challenges.sql",
	"identity/hub-key-rotation/migrations/0001_rotations.sql",
	"identity/pending-admin/migrations/0001_pending_operations.sql",
	"identity/pending-admin/migrations/0002_challenges.sql",
	"jobs-migrations/0001_jobs.sql",
	"outbox/migrations/0001_send_attempts.sql",
	"outbox/migrations/0002_gmail_receipts.sql",
	"outbox/migrations/0003_slack_receipts.sql",
	"outbox/propose-migrations/0001_proposals.sql",
	"outbox/verifier-migrations/0001_approvals.sql",
	"plugins/activation/migrations/0001_instances.sql",
	"plugins/registry/migrations/0001_registry.sql",
	"plugins/registry/migrations/0002_candidates.sql",
	"poll-journal-migrations/0001_poll_journal.sql",
	"recovery/backup-migrations/0001_backup_recovery.sql",
	"store/migrations/audit/0001_chain.sql",
	"store/migrations/core/0001_identity.sql",
	"store/migrations/core/0002_native_runtime_state.sql",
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
	"sync/raw-migrations/0001_raw.sql",
	"sync/raw-migrations/0002_account_purge.sql",
].map((path) => ({ path, bytes: 1 }));

it("admits the current migration catalogue with unrelated non-SQL bundle assets", () => {
	expect(() =>
		assertHubMigrations([
			...validInventory,
			{ path: "hub.mjs", bytes: 1 },
			{ path: "spa/index.html", bytes: 1 },
			{ path: "plugins/fixture.mjs", bytes: 1 },
		]),
	).not.toThrow();
});

it.each([
	"unexpected.sql",
	"future/migrations/9999_unexpected.sql",
	"future-migrations/9999_unexpected.sql",
	"store/migrations/core/9999_unexpected.sql",
])("refuses an undeclared SQL asset: %s", (path) => {
	expect(() => assertHubMigrations([...validInventory, { path, bytes: 1 }])).toThrow(
		"hub migration inventory",
	);
});

it("keeps refusing flattened migration assets without relying on their extension", () => {
	expect(() =>
		assertHubMigrations([...validInventory, { path: "migrations/catalogue.json", bytes: 1 }]),
	).toThrow("hub migration inventory");
});
