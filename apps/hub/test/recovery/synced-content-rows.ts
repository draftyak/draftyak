import { newId } from "../../src/kernel/ids.ts";
import type { SqlTransaction, SqlValue } from "../../src/store/store.ts";

/** Every table of synced content that holds rows of its own; triggers fill the search index. */
export const CONTENT_ROW_TABLES = [
	"content_checkpoints",
	"content_conversations",
	"content_messages",
	"content_message_tokens",
	"content_own_mail",
	"content_pages",
	"content_parsed_messages",
	"content_parsed_removed",
	"content_parsed_fts",
	"sync_scans",
	"sync_scan_pages",
	"sync_page_observations",
	"sync_scan_anchors",
	"rawcontent_objects",
	"rawcontent_chunks",
	"chatcontent_checkpoints",
	"chatcontent_channels",
	"chatcontent_threads",
	"chatcontent_messages",
	"chatcontent_message_tokens",
	"gmail_sync_state",
	"gmail_rescans",
	"gmail_rescan_checks",
	"gmail_bodies",
	"committed_body_evictions",
	"gmail_prefetch",
] as const;

const DIGEST = "a".repeat(64);
const hex = (text: string): string => Buffer.from(text).toString("hex");

/** SQL DATA of a hub that has synced: one row in each content table, with the marker in all that hold text. */
export function insertSyncedContent(sql: SqlTransaction, marker: string): void {
	const put = (name: string, row: Readonly<Record<string, SqlValue>>): void => {
		const columns = Object.keys(row);
		sql.run(
			`INSERT INTO main.${name}(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`,
			Object.values(row),
		);
	};
	const account = { account_id: newId(), generation: 1 };
	const user = { user_id: newId() };
	const plugin = { plugin_instance_id: newId(), mode: "read_only" };
	const checkpoint = { ...account, ...user, ...plugin, cursor: marker, revision: 1 };
	const [conversation, message, job, scan, raw, thread, chatMessage] = [
		newId(),
		newId(),
		newId(),
		newId(),
		newId(),
		newId(),
		newId(),
	];

	put("content_checkpoints", checkpoint);
	put("content_conversations", { id: conversation, ...user, ...account, provider_id: marker });
	put("content_messages", {
		id: message,
		...user,
		...account,
		provider_id: marker,
		conversation_id: conversation,
		internal_date: 1000,
		label_json: JSON.stringify([marker]),
		head_json: JSON.stringify([marker]),
	});
	put("content_message_tokens", { message_id: message, token: marker });
	put("content_own_mail", {
		account_id: account.account_id,
		provider_id: marker,
		kind: "provider-sent",
		proof: DIGEST,
		message_id: `<${marker}@example.invalid>`,
	});
	put("content_pages", {
		...account,
		job_id: job,
		payload_digest: DIGEST,
		cursor: marker,
		revision: 1,
	});
	put("content_parsed_messages", {
		seq: 1,
		message_id: message,
		...account,
		...user,
		...plugin,
		provider_id: marker,
		thread_id: marker,
		account_digest: DIGEST,
		metadata_digest: DIGEST,
		source_cursor: marker,
		source_revision: 1,
		raw_ref: raw,
		raw_sha256: DIGEST,
		raw_bytes: marker.length,
		parsed_json: JSON.stringify({ body: { text: marker } }),
		parsed_digest: DIGEST,
		association: "unverified",
		scope_token: [
			"dyparsedv1",
			hex(user.user_id),
			hex(account.account_id),
			account.generation,
			hex(plugin.plugin_instance_id),
			hex(plugin.mode),
			DIGEST,
		].join("z"),
		cleaned_body: marker,
	});
	put("content_parsed_removed", {
		seq: 2,
		account_id: account.account_id,
		scope_token: marker,
		subject: marker,
		addresses: marker,
		cleaned_body: marker,
	});

	put("sync_scans", {
		id: scan,
		...account,
		...user,
		...plugin,
		owner_epoch: 1,
		job_id: job,
		status: "active",
		version: 1,
		ordinal: 1,
		resync_count: 0,
		request_mode: "initial",
		since: 1,
		cursor: marker,
		revision: 1,
		origin_revision: 0,
	});
	put("sync_scan_pages", {
		scan_id: scan,
		ordinal: 0,
		...account,
		job_id: job,
		previous_cursor: marker,
		previous_revision: 1,
		reported_more: 0,
		resync_count: 0,
		continuation_digest: DIGEST,
	});
	put("sync_page_observations", {
		scan_id: scan,
		page_ordinal: 0,
		change_index: 0,
		...account,
		kind: "email.message",
		provider_id: marker,
		thread_id: marker,
		message_id: message,
	});
	put("sync_scan_anchors", {
		scan_id: scan,
		anchor_version: 1,
		sampled_at: 1000,
		history_days: 30,
		anchor_job_id: job,
		job_created_at: 1000,
	});

	put("rawcontent_objects", {
		id: raw,
		...user,
		...account,
		...plugin,
		owner_epoch: 1,
		state: "committed",
		created_at: 1000,
		expires_at: 2000,
		max_bytes: 65_536,
		byte_count: marker.length,
		chunk_count: 1,
		sha256: DIGEST,
		sent_id: marker,
	});
	put("rawcontent_chunks", { object_id: raw, seq: 0, bytes: Buffer.from(marker), sha256: DIGEST });

	put("chatcontent_checkpoints", checkpoint);
	put("chatcontent_channels", {
		...account,
		...user,
		channel_id: marker,
		metadata_json: JSON.stringify([marker]),
	});
	put("chatcontent_threads", {
		id: thread,
		...account,
		...user,
		channel_id: marker,
		thread_ts: marker,
		revision: 1,
	});
	put("chatcontent_messages", {
		id: chatMessage,
		...account,
		...user,
		channel_id: marker,
		ts: marker,
		thread_ts: marker,
		conversation_id: thread,
		sent_at: 1000,
		deleted: 0,
		payload_json: JSON.stringify([marker]),
		payload_sha256: DIGEST,
	});
	put("chatcontent_message_tokens", { message_id: chatMessage, token: marker });

	put("gmail_sync_state", {
		...account,
		...user,
		history_id: "18446744073709551615",
		synced_at: 1000,
	});
	put("gmail_rescans", {
		...account,
		...user,
		...plugin,
		owner_epoch: 1,
		scan_id: scan,
		since: 1000,
		scanned_at: 2000,
		attempts: 1,
		next_at: 3000,
		removed: 0,
		kept: 0,
	});
	put("gmail_rescan_checks", { account_id: account.account_id, message_id: message });
	put("gmail_bodies", {
		message_id: message,
		...account,
		raw_ref: raw,
		fetched_at: 1000,
		accessed_at: 2000,
		eviction_id: thread,
	});
	put("committed_body_evictions", {
		eviction_id: thread,
		message_id: message,
		raw_ref: raw,
		...account,
		...user,
		...plugin,
		owner_epoch: 1,
		raw_sha256: DIGEST,
		raw_bytes: marker.length,
		chunk_count: 1,
		raw_created_at: 1000,
		raw_expires_at: 2000,
		raw_max_bytes: 65_536,
		phase: "discarding",
		refetch_state: "pending",
	});
	put("gmail_prefetch", { message_id: message, ...account, internal_date: 1000, attempts: 1 });
}

/** SQL DATA of the record of what this draft answers; its first revision must exist. */
export function insertReplySource(sql: SqlTransaction, draftId: string, marker: string): void {
	sql.run("INSERT INTO main.native_reply_sources VALUES(?,1,?,?)", [
		draftId,
		JSON.stringify({ source: marker }),
		"0".repeat(64),
	]);
}
