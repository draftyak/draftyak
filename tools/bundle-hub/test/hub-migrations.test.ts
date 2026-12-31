import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { NATIVE_REQUIRED, parseSpec } from "../src/bundle.ts";
import { digest, type FileRecord } from "../src/inventory.ts";
import { pilotPluginFixture } from "./helpers/pilot-plugins-fixture.ts";

const workspace = path.resolve(import.meta.dirname, "../../..");
const hub = path.join(workspace, "apps/hub");
const temporary = realpathSync.native(tmpdir());
const root = mkdtempSync(path.join(temporary, "draftyak-hub-migrations-"));
const built = path.join(root, "built-hub");
const expected = [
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
] as const;
// The hub's build moves these folders up. Every other SQL file keeps its path under src.
const movedFolders: Readonly<Record<string, string>> = {
	"chat-migrations": "sync",
	"connection-migrations": "channels/gmail/connection",
	"consent-migrations": "policy",
	"credential-migrations": "channels/gmail/connection",
	"devices-migrations": "identity",
	"events-migrations": "events",
	"jobs-migrations": "jobs",
	"poll-journal-migrations": "channels/gmail",
};
let actual: FileRecord[] = [];

beforeAll(() => {
	const script = `import path from "node:path";
const { build } = await import("tsdown");
const { default: config } = await import(${JSON.stringify(pathToFileURL(path.join(hub, "tsdown.config.ts")).href)});
if (!Array.isArray(config.copy)) throw new Error("Hub copy configuration is missing");
const copy = config.copy.map(item => {
  if (typeof item.to !== "string" || !item.to.startsWith("dist/")) throw new Error("Unexpected Hub output root");
  return { ...item, to: path.join(${JSON.stringify(built)}, item.to.slice(5)) };
});
await build({ ...config, outDir: ${JSON.stringify(built)}, copy });`;
	const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
		cwd: hub,
		encoding: "utf8",
		windowsHide: true,
		timeout: 60_000,
		maxBuffer: 1024 * 1024,
	});
	expect(result.error).toBeUndefined();
	expect(result.status, "the actual Hub producer must build before migration admission").toBe(0);
	expect(readFileSync(path.join(built, "index.mjs")).length).toBeGreaterThan(0);
	const files: string[] = [];
	const visit = (relative: string): void => {
		for (const item of readdirSync(path.join(built, relative), { withFileTypes: true })) {
			const child = relative ? `${relative}/${item.name}` : item.name;
			if (item.isDirectory()) visit(child);
			else if (item.isFile() && child.endsWith(".sql")) files.push(child);
		}
	};
	visit("");
	actual = files.sort().map((file) => {
		const bytes = readFileSync(path.join(built, file));
		return { path: file, sha256: digest(bytes), bytes: bytes.length };
	});
});

afterAll(() => {
	if (
		path.dirname(root) !== temporary ||
		!path.basename(root).startsWith("draftyak-hub-migrations-")
	)
		throw new Error("Unexpected migration test cleanup root");
	rmSync(root, { recursive: true, force: true });
});

function spec(migrations: readonly FileRecord[] = actual) {
	const structural = (file: string): FileRecord => ({
		path: file,
		sha256: "a".repeat(64),
		bytes: 1,
	});
	return {
		schemaVersion: 1,
		version: "0.1.0",
		target: { platform: "linux", arch: "x64" },
		hub: {
			root: built,
			// Only SQL is real producer output; these other sections remain structural unit inputs.
			files: ["hub.mjs", "spa/index.html", ...Object.keys(pilotPluginFixture())]
				.map(structural)
				.concat(migrations),
		},
		native: { archive: "native.tgz", files: NATIVE_REQUIRED.map(structural) },
		node: { root: "node-input" },
	};
}

it("admits the actual built hub SQL inventory without flattening its runtime paths", () => {
	expect(
		actual.map((file) => file.path),
		"current Hub migration output drifted",
	).toEqual(expected);
	for (const file of actual) {
		const parent = movedFolders[file.path.slice(0, file.path.indexOf("/"))];
		const source = parent === undefined ? file.path : `${parent}/${file.path}`;
		expect(readFileSync(path.join(built, file.path))).toEqual(
			readFileSync(path.join(hub, "src", source)),
		);
	}
	expect(parseSpec(spec(), root).hub.files.filter((file) => file.path.endsWith(".sql"))).toEqual(
		actual,
	);
});

it.each(expected)("refuses omission of current Hub SQL %s", (missing) => {
	expect(() => parseSpec(spec(actual.filter((file) => file.path !== missing)), root)).toThrow(
		"hub migration inventory",
	);
});

it.each(expected)("refuses mislocation of current Hub SQL %s", (misplaced) => {
	const files = actual.map((file) =>
		file.path === misplaced
			? { ...file, path: `migrations/${file.path.replaceAll("/", "_")}` }
			: file,
	);
	expect(() => parseSpec(spec(files), root)).toThrow("hub migration inventory");
});

it.each(expected)("refuses empty current Hub SQL %s", (empty) => {
	const files = actual.map((file) => (file.path === empty ? { ...file, bytes: 0 } : file));
	expect(() => parseSpec(spec(files), root)).toThrow("hub migration inventory");
});
