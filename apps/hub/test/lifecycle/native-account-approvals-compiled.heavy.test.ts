import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { nativeBinding } from "./session-helpers.ts";

const assets = [
	["store/migrations/audit/0001_chain.sql", "store/migrations/audit/0001_chain.sql"],
	["store/migrations/core/0001_identity.sql", "store/migrations/core/0001_identity.sql"],
	[
		"store/migrations/core/0002_native_runtime_state.sql",
		"store/migrations/core/0002_native_runtime_state.sql",
	],
	["identity/devices-migrations/0001_devices.sql", "devices-migrations/0001_devices.sql"],
	[
		"identity/devices-migrations/0002_device_listeners.sql",
		"devices-migrations/0002_device_listeners.sql",
	],
	[
		"identity/devices-migrations/0003_device_recovery.sql",
		"devices-migrations/0003_device_recovery.sql",
	],
	["jobs/jobs-migrations/0001_jobs.sql", "jobs-migrations/0001_jobs.sql"],
	["events/events-migrations/0001_events.sql", "events-migrations/0001_events.sql"],
	["drafts/migrations/0001_native_revisions.sql", "drafts/migrations/0001_native_revisions.sql"],
	[
		"drafts/migrations/0002_immutable_revisions.sql",
		"drafts/migrations/0002_immutable_revisions.sql",
	],
	["credentials/migrations/0001_credentials.sql", "credentials/migrations/0001_credentials.sql"],
	[
		"credentials/migrations/0002_sealed_credentials.sql",
		"credentials/migrations/0002_sealed_credentials.sql",
	],
	[
		"credentials/migrations/0003_open_credential_kinds.sql",
		"credentials/migrations/0003_open_credential_kinds.sql",
	],
	["outbox/migrations/0001_send_attempts.sql", "outbox/migrations/0001_send_attempts.sql"],
	["outbox/migrations/0002_gmail_receipts.sql", "outbox/migrations/0002_gmail_receipts.sql"],
	["outbox/migrations/0003_slack_receipts.sql", "outbox/migrations/0003_slack_receipts.sql"],
	["accounts/migrations/0001_accounts.sql", "accounts/migrations/0001_accounts.sql"],
	[
		"plugins/registry/migrations/0001_registry.sql",
		"plugins/registry/migrations/0001_registry.sql",
	],
	[
		"plugins/registry/migrations/0002_candidates.sql",
		"plugins/registry/migrations/0002_candidates.sql",
	],
	[
		"plugins/activation/migrations/0001_instances.sql",
		"plugins/activation/migrations/0001_instances.sql",
	],
	["outbox/propose-migrations/0001_proposals.sql", "outbox/propose-migrations/0001_proposals.sql"],
	[
		"identity/challenges-migrations/0001_challenges.sql",
		"identity/challenges-migrations/0001_challenges.sql",
	],
	[
		"outbox/verifier-migrations/0001_approvals.sql",
		"outbox/verifier-migrations/0001_approvals.sql",
	],
	[
		"identity/admin-migrations/0001_operations.sql",
		"identity/admin-migrations/0001_operations.sql",
	],
	[
		"identity/admin-challenge-migrations/0001_admin_challenges.sql",
		"identity/admin-challenge-migrations/0001_admin_challenges.sql",
	],
	[
		"identity/pending-admin/migrations/0001_pending_operations.sql",
		"identity/pending-admin/migrations/0001_pending_operations.sql",
	],
	[
		"identity/pending-admin/migrations/0002_challenges.sql",
		"identity/pending-admin/migrations/0002_challenges.sql",
	],
	[
		"recovery/backup-migrations/0001_backup_recovery.sql",
		"recovery/backup-migrations/0001_backup_recovery.sql",
	],
	[
		"identity/backup-migrations/0001_backup_operations.sql",
		"identity/backup-migrations/0001_backup_operations.sql",
	],
	[
		"identity/backup-challenge-migrations/0001_backup_challenges.sql",
		"identity/backup-challenge-migrations/0001_backup_challenges.sql",
	],
	["api/migrations/0001_owner_settings.sql", "api/migrations/0001_owner_settings.sql"],
	[
		"drafts/reply-source-migrations/0001_reply_source.sql",
		"drafts/reply-source-migrations/0001_reply_source.sql",
	],
	["contacts/migrations/0001_known_contacts.sql", "contacts/migrations/0001_known_contacts.sql"],
	["ai/run-migrations/0001_native_draft_runs.sql", "ai/run-migrations/0001_native_draft_runs.sql"],
	[
		"identity/hub-key-rotation/migrations/0001_rotations.sql",
		"identity/hub-key-rotation/migrations/0001_rotations.sql",
	],
	["sync/migrations/0001_content.sql", "sync/migrations/0001_content.sql"],
	["sync/migrations/0002_parsed.sql", "sync/migrations/0002_parsed.sql"],
	["sync/migrations/0003_sync.sql", "sync/migrations/0003_sync.sql"],
	["sync/migrations/0004_sync_anchors.sql", "sync/migrations/0004_sync_anchors.sql"],
	["sync/migrations/0005_parsed_search.sql", "sync/migrations/0005_parsed_search.sql"],
	["sync/migrations/0006_metadata_receipt.sql", "sync/migrations/0006_metadata_receipt.sql"],
	["sync/migrations/0007_keep_parsed.sql", "sync/migrations/0007_keep_parsed.sql"],
	["sync/migrations/0008_message_tokens.sql", "sync/migrations/0008_message_tokens.sql"],
	["sync/migrations/0009_search_headers.sql", "sync/migrations/0009_search_headers.sql"],
	["sync/migrations/0010_removed_texts.sql", "sync/migrations/0010_removed_texts.sql"],
	["sync/migrations/0013_own_mail.sql", "sync/migrations/0013_own_mail.sql"],
	["sync/migrations/0014_message_heads.sql", "sync/migrations/0014_message_heads.sql"],
	["sync/raw-migrations/0001_raw.sql", "sync/raw-migrations/0001_raw.sql"],
	["sync/raw-migrations/0002_account_purge.sql", "sync/raw-migrations/0002_account_purge.sql"],
	["sync/raw-migrations/0003_sent_id.sql", "sync/raw-migrations/0003_sent_id.sql"],
	["sync/chat-migrations/0001_chat.sql", "chat-migrations/0001_chat.sql"],
	["sync/chat-migrations/0002_message_tokens.sql", "chat-migrations/0002_message_tokens.sql"],
	["api/migrations/0002_scheduling_notice.sql", "api/migrations/0002_scheduling_notice.sql"],
	[
		"policy/consent-migrations/0001_native_provider_consents.sql",
		"consent-migrations/0001_native_provider_consents.sql",
	],
	[
		"policy/consent-migrations/0002_policy_approvals.sql",
		"consent-migrations/0002_policy_approvals.sql",
	],
	[
		"channels/gmail/connection/credential-migrations/0001_credentials.sql",
		"credential-migrations/0001_credentials.sql",
	],
	[
		"channels/gmail/poll-journal-migrations/0001_poll_journal.sql",
		"poll-journal-migrations/0001_poll_journal.sql",
	],
	[
		"channels/gmail/connection/connection-migrations/0001_connections.sql",
		"connection-migrations/0001_connections.sql",
	],
	[
		"channels/gmail/sent-evidence-migrations/0001_gmail_sends.sql",
		"sent-evidence-migrations/0001_gmail_sends.sql",
	],
	[
		"channels/gmail/retention-migrations/0001_disconnect.sql",
		"gmail-retention-migrations/0001_disconnect.sql",
	],
	[
		"channels/gmail/sync-migrations/0001_sync_state.sql",
		"gmail-sync-migrations/0001_sync_state.sql",
	],
	["channels/gmail/sync-migrations/0002_rescans.sql", "gmail-sync-migrations/0002_rescans.sql"],
	["channels/gmail/sync-migrations/0003_bodies.sql", "gmail-sync-migrations/0003_bodies.sql"],
	["channels/gmail/sync-migrations/0004_prefetch.sql", "gmail-sync-migrations/0004_prefetch.sql"],
] as const;

it.each(["cached", "closed-before-use"] as const)(
	"owns the compiled account approval graph through the original session (%s)",
	(mode) => {
		const hub = path.resolve(import.meta.dirname, "../.."),
			workspace = path.resolve(hub, "../..");
		const parent = realpathSync(path.join(hub, "node_modules"));
		const stage = realpathSync(mkdtempSync(path.join(parent, ".account-approvals-compiled-test-")));
		const cleanup = (): void => {
			if (
				path.dirname(stage) !== parent ||
				!path.basename(stage).startsWith(".account-approvals-compiled-test-") ||
				lstatSync(stage).isSymbolicLink() ||
				realpathSync(stage) !== stage
			)
				throw new Error("Compiled account approval cleanup target refused");
			rmSync(stage, { recursive: true, force: true });
			expect(existsSync(stage)).toBe(false);
		};
		try {
			copyFileSync(path.join(hub, "dist/index.mjs"), path.join(stage, "index.mjs"));
			copyFileSync(
				path.join(import.meta.dirname, "fixtures/compiled-account-approvals.mjs"),
				path.join(stage, "smoke.mjs"),
			);
			for (const [source, relative] of assets) {
				const built = path.join(hub, "dist", relative);
				expect(lstatSync(built).isFile()).toBe(true);
				expect(lstatSync(built).isSymbolicLink()).toBe(false);
				expect(readFileSync(built)).toEqual(readFileSync(path.join(hub, "src", source)));
				const target = path.join(stage, relative);
				mkdirSync(path.dirname(target), { recursive: true });
				copyFileSync(built, target);
			}
			const run = spawnSync(
				process.execPath,
				[
					"--disable-sigusr1",
					"--permission",
					"--allow-addons",
					`--allow-fs-read=${path.join(workspace, "node_modules")}`,
					`--allow-fs-read=${path.join(workspace, "packages")}`,
					`--allow-fs-read=${path.join(hub, "node_modules")}`,
					`--allow-fs-read=${path.join(hub, "package.json")}`,
					`--allow-fs-write=${stage}`,
					path.join(stage, "smoke.mjs"),
					nativeBinding,
					mode,
					hub,
				],
				{ cwd: stage, env: {}, encoding: "utf8", timeout: 60_000, windowsHide: true, shell: false },
			);
			expect(run.error).toBeUndefined();
			expect(run.status, run.stderr).toBe(0);
			expect(run.stderr).toMatch(
				/^\(node:\d+\) \[PERM0001\] SecurityWarning: The flag --allow-addons must be used with extreme caution\. It could invalidate the permission model\.\r?\n\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n$/,
			);
			expect(JSON.parse(run.stdout)).toEqual({
				ok: true,
				mode,
				schemas: new Set(assets.map(([source]) => path.posix.dirname(source))).size,
				cached: mode === "cached",
				beforeBootstrap: true,
				closedRefused: true,
				keyErased: true,
				reopened: true,
				runtimeConstructor: false,
			});
		} finally {
			cleanup();
		}
	},
);
