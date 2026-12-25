import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import { cleanText, type HygieneResult } from "@draftyak/content/hygiene";
import { Cursor } from "@draftyak/protocol/channel-v1";
import {
	ChatMessageChange,
	MAX_CHANGES,
	NormalizedChange,
} from "@draftyak/protocol/normalized-change";
import { type AccountRecord, NativeAccounts } from "../accounts/records.ts";
import { slackTimestamp, tsKey } from "../channels/slack/validation.ts";
import { EVENT_PAGE_SIZE, EventLog } from "../events/log.ts";
import { DeviceRegistry } from "../identity/devices.ts";
import { WorkDatabase, type WorkScope } from "../jobs/database.ts";
import { type JobLease, JobQueue } from "../jobs/queue.ts";
import { fields, id, integer } from "../jobs/values.ts";
import type { Clock } from "../kernel/clock.ts";
import { newId } from "../kernel/ids.ts";
import type { SqlTransaction } from "../store/store.ts";
import type { MetadataAccountRef } from "./account-ref.ts";

export const CHAT_CONTENT_MIGRATIONS: string = fileURLToPath(
	new URL("./chat-migrations/", import.meta.url),
);
export const CHAT_PAGE_BYTES: number = 4_194_304;
export const CHAT_THREAD_MESSAGES: number = 100;
export const CHAT_THREAD_BYTES: number = 4_194_304;
const MESSAGE_BYTES = 1_048_576;

export interface ChatCheckpoint {
	readonly cursor: string | null;
	readonly revision: number;
}
export interface ChatPageInput extends MetadataAccountRef {
	readonly expectedCursor: string | null;
	readonly expectedRevision: number;
	readonly cursor: string;
	readonly changes: readonly NormalizedChange[];
}
/**
 * One answer to a thread request, as the hub's own connection saw it. Every value comes from the
 * request that left the hub or from Slack's answer, never from what a plugin returned.
 */
export interface SeenThreadPage {
	readonly channelId: string;
	readonly threadTs: string;
	/** The request's time limits. To count, they start before the parent and end after 2099. */
	readonly oldest: string | null;
	readonly latest: string | null;
	/** The page cursor that was sent; null asked for the first page. */
	readonly cursor: string | null;
	/** The answer's cursor for the next page; null when it gave none or an empty one. */
	readonly next: string | null;
	/** Slack's has_more. */
	readonly hasMore: boolean;
	/** Slack's is_limited: the workspace's plan hides some messages. */
	readonly limited: boolean;
	/** Every message in the answer, with the parent Slack gave for it. */
	readonly messages: readonly { readonly ts: string; readonly threadTs: string | null }[];
}
declare const preparedChatPage: unique symbol;
/** Prepared content DATA only; neither source admission nor a job capability. */
export interface PreparedChatPage {
	readonly [preparedChatPage]: true;
}
export interface ChatApplyResult {
	readonly checkpoint: ChatCheckpoint;
	readonly changedMessageIds: readonly string[];
	readonly changedConversationIds: readonly string[];
	readonly lease: JobLease;
}
export interface NativeChatMessage {
	readonly id: string;
	readonly channelId: string;
	readonly ts: string;
	readonly threadTs?: string;
	readonly sentAt: number;
	readonly author: ChatMessageChange["author"];
	readonly body: HygieneResult;
	readonly subtype?: string;
	readonly editedAt?: number;
	readonly files?: ChatMessageChange["files"];
}
/** Something the hub may have missed: every read before it proves nothing. */
export type ChatCoverageGap = "reconnect-gap" | "token-changed" | "disconnected" | "page-refused";
export type ChatCoverageReason =
	| "provider-history-unproven"
	| "read-unfinished"
	| "read-limited"
	| "page-cut"
	| "parent-mismatch"
	| "thread-too-long"
	// The hub saw a message it doesn't hold: left out by the plugin, deleted since, or expired.
	| "message-missing"
	// The hub holds a message the read didn't list: arrived since, or gone at Slack.
	| "message-unconfirmed"
	| "parent-deleted"
	| ChatCoverageGap;
/**
 * Complete: the hub holds exactly the `count` messages it saw, parent included, up to `through`.
 * Only timestamps are compared; what the messages say is still the plugin's word.
 */
export type ChatCoverage =
	| { readonly state: "complete"; readonly through: string; readonly count: number }
	| { readonly state: "unknown"; readonly reason: ChatCoverageReason };
export interface NativeChatThread {
	readonly account: MetadataAccountRef;
	readonly conversationId: string | null;
	readonly channelId: string;
	readonly threadTs: string;
	readonly checkpoint: ChatCheckpoint;
	readonly threadRevision: number;
	readonly messages: readonly NativeChatMessage[];
	readonly availability: "available" | "missing" | "withheld" | "truncated";
	readonly coverage: ChatCoverage;
}
export class NativeChatError extends Error {
	readonly code = "CHAT_STORAGE_UNAVAILABLE";
	constructor() {
		super("Chat storage unavailable");
		this.name = "NativeChatError";
	}
}

const original = Object.freeze({
	sql: WorkDatabase.prototype.sql,
	abort: WorkDatabase.prototype.abort,
	account: NativeAccounts.prototype.getInTransaction,
	state: DeviceRegistry.prototype.state,
	renew: JobQueue.prototype.renew,
	queueDatabase: JobQueue.prototype.assertDatabase,
	append: EventLog.prototype.append,
});
const REF_FIELDS = ["accountId", "generation", "pluginInstanceId", "ownerEpoch", "mode"];
const prepared = new WeakMap<object, Page>();
// Never counted from now: with a slow hub clock such an end would hide the newest messages.
const WINDOW_END = tsKey("4102444800.000000");
const GAPS = ["reconnect-gap", "token-changed", "disconnected", "page-refused"] as const;
const FAILED_READS = [
	"read-unfinished",
	"read-limited",
	"page-cut",
	"parent-mismatch",
	"thread-too-long",
	...GAPS,
] as const;
interface SeenRead {
	readonly seen: readonly string[];
	/** The cursor of the latest page that counted; null for the first one. */
	readonly last: string | null;
	readonly next: string | null;
}
/** What a thread row keeps: the ids the hub saw and the page still to read, or why it can't count. */
type ThreadRead = SeenRead | { readonly reason: (typeof FAILED_READS)[number] };
interface MessageData {
	readonly channelId: string;
	readonly ts: string;
	readonly threadTs?: string;
	readonly sentAt: number;
	readonly author: ChatMessageChange["author"];
	readonly body: HygieneResult;
	readonly subtype?: string;
	readonly editedAt?: number;
	readonly files?: ChatMessageChange["files"];
}
type Change =
	| {
			readonly kind: "chat.message";
			readonly value: MessageData;
			readonly json: string;
			readonly digest: string;
	  }
	| { readonly kind: "chat.deleted"; readonly channelId: string; readonly ts: string }
	| { readonly kind: "chat.conversation"; readonly channelId: string; readonly json: string };
interface Page {
	readonly account: MetadataAccountRef;
	readonly expectedCursor: string | null;
	readonly expectedRevision: number;
	readonly cursor: string;
	readonly changes: readonly Change[];
	readonly seen: SeenThreadPage | null;
}
interface CheckpointRow {
	readonly userId: string;
	readonly pluginInstanceId: string;
	readonly mode: string;
	readonly cursor: string;
	readonly revision: number;
}
interface MessageRow {
	readonly id: string;
	readonly conversationId: string | null;
	readonly threadTs: string | null;
	readonly deleted: number;
	readonly digest: string | null;
	readonly sentAt: number | null;
	readonly editedAt: number | null;
}
function refuse(): never {
	throw new NativeChatError();
}
function digest(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}
function visible(value: unknown, maximum = 256): string {
	if (
		typeof value !== "string" ||
		value.length < 1 ||
		value.length > maximum ||
		!/^[!-~]+$/.test(value)
	)
		refuse();
	return value;
}
function cursor(value: unknown): string {
	const result = visible(value, 4096);
	if (!Cursor.safeParse(result).success) refuse();
	return result;
}
function reference(value: unknown): MetadataAccountRef {
	const row = fields(value, REF_FIELDS);
	if (row.mode !== "full" && row.mode !== "read_only") refuse();
	return Object.freeze({
		accountId: id(row.accountId),
		generation: integer(row.generation, 1),
		pluginInstanceId: id(row.pluginInstanceId),
		ownerEpoch: integer(row.ownerEpoch),
		mode: row.mode,
	});
}
function freeze<T>(value: T): T {
	if (value !== null && typeof value === "object") {
		for (const child of Object.values(value)) freeze(child);
		Object.freeze(value);
	}
	return value;
}

// Materialize only bounded inert DATA before schema validation or text hygiene.
function snapshot(value: unknown): unknown {
	let nodes = 0;
	let bytes = 0;
	const active = new Set<object>();
	const text = (input: string): string => {
		if (!input.isWellFormed()) refuse();
		bytes += Buffer.byteLength(input);
		if (bytes > CHAT_PAGE_BYTES) refuse();
		return input;
	};
	const visit = (input: unknown, depth: number): unknown => {
		if (++nodes > 150_000 || depth > 12) refuse();
		if (input === null || input === undefined || typeof input === "boolean") return input;
		if (typeof input === "string") return text(input);
		if (typeof input === "number") return integer(input);
		if (typeof input !== "object" || types.isProxy(input) || active.has(input)) refuse();
		active.add(input);
		try {
			if (Array.isArray(input)) {
				if (Object.getPrototypeOf(input) !== Array.prototype) refuse();
				const length = integer(
					Object.getOwnPropertyDescriptor(input, "length")?.value,
					0,
					MAX_CHANGES,
				);
				if (Reflect.ownKeys(input).length !== length + 1) refuse();
				return Array.from({ length }, (_, at) => {
					const descriptor = Object.getOwnPropertyDescriptor(input, String(at));
					if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) refuse();
					return visit(descriptor.value, depth + 1);
				});
			}
			const prototype = Object.getPrototypeOf(input);
			if (prototype !== null && prototype !== Object.prototype) refuse();
			const result: Record<string, unknown> = Object.create(null);
			for (const key of Reflect.ownKeys(input)) {
				if (typeof key !== "string") refuse();
				text(key);
				const descriptor = Object.getOwnPropertyDescriptor(input, key);
				if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) refuse();
				result[key] = visit(descriptor.value, depth + 1);
			}
			return result;
		} finally {
			active.delete(input);
		}
	};
	return visit(value, 0);
}

function seenPage(value: unknown): SeenThreadPage {
	const row = fields(snapshot(value), [
		"channelId",
		"threadTs",
		"oldest",
		"latest",
		"cursor",
		"next",
		"hasMore",
		"limited",
		"messages",
	]);
	if (
		typeof row.hasMore !== "boolean" ||
		typeof row.limited !== "boolean" ||
		!Array.isArray(row.messages)
	)
		refuse();
	// A plugin writes the request, and Slack may read a time in any other form differently.
	const stamp = (raw: unknown): string | null => (raw === null ? null : slackTimestamp(raw));
	return freeze({
		channelId: visible(row.channelId),
		threadTs: slackTimestamp(row.threadTs),
		oldest: stamp(row.oldest),
		latest: stamp(row.latest),
		cursor: row.cursor === null ? null : cursor(row.cursor),
		next: row.next === null ? null : cursor(row.next),
		hasMore: row.hasMore,
		limited: row.limited,
		messages: row.messages.map((raw) => {
			const message = fields(raw, ["ts", "threadTs"]);
			return { ts: slackTimestamp(message.ts), threadTs: stamp(message.threadTs) };
		}),
	});
}
function threadRead(json: string | null): ThreadRead | null {
	if (json === null) return null;
	const row = fields(JSON.parse(json), [], ["reason", "seen", "last", "next"]);
	const reason = FAILED_READS.find((known) => known === row.reason);
	if (reason) return { reason };
	if (!Array.isArray(row.seen)) refuse();
	return {
		seen: row.seen.map((ts) => slackTimestamp(ts)),
		last: row.last === null ? null : cursor(row.last),
		next: row.next === null ? null : cursor(row.next),
	};
}
/** Whether a later answer shows that a finished read is out of date. */
function outdated({ seen, last }: SeenRead, page: SeenThreadPage): boolean {
	const listed = page.messages.map((message) => message.ts);
	if (listed.some((ts) => !seen.includes(ts))) return true;
	if (!page.hasMore && !page.limited && page.next === null) return false;
	// More follows each page but the last one. If that was empty, the one before it lists the newest message.
	if (page.cursor === last) return true;
	const beforeLast = page.next !== null && page.next === last;
	return !beforeLast && listed.some((ts) => seen.every((other) => tsKey(other) <= tsKey(ts)));
}
/** The thread's read after one more answer; only the page it waits for continues it. */
function followRead(before: ThreadRead | null, page: SeenThreadPage): ThreadRead | null {
	let earlier: readonly string[] = [];
	if (page.cursor !== null) {
		if (!before || "reason" in before) return before;
		earlier = before.seen;
		if (before.next !== page.cursor)
			return before.next === null && outdated(before, page)
				? { reason: "read-unfinished" }
				: before;
	}
	if (
		(page.oldest !== null && tsKey(page.oldest) >= tsKey(page.threadTs)) ||
		(page.latest !== null && tsKey(page.latest) < WINDOW_END)
	)
		return { reason: "read-limited" };
	// A reply asked for as if it were a parent comes back alone, naming its real parent.
	if (page.messages.some((message) => (message.threadTs ?? message.ts) !== page.threadTs))
		return { reason: "parent-mismatch" };
	if (page.limited || (page.hasMore && page.next === null)) return { reason: "page-cut" };
	const seen = [...new Set([...earlier, ...page.messages.map((message) => message.ts)])];
	if (seen.length > CHAT_THREAD_MESSAGES) return { reason: "thread-too-long" };
	return { seen, last: page.cursor, next: page.next };
}
function coverageOf(
	stored: string | null,
	availability: NativeChatThread["availability"],
	messages: readonly NativeChatMessage[],
	parentDeleted: boolean,
): ChatCoverage {
	const unknown = (reason: ChatCoverageReason): ChatCoverage =>
		Object.freeze({ state: "unknown", reason });
	const read = threadRead(stored);
	if (!read) return unknown("provider-history-unproven");
	if (parentDeleted) return unknown("parent-deleted");
	if (availability === "truncated") return unknown("thread-too-long");
	if ("reason" in read) return unknown(read.reason);
	if (read.next !== null) return unknown("read-unfinished");
	const held = new Set(messages.map((message) => message.ts));
	if (held.size === 0 || read.seen.some((ts) => !held.has(ts))) return unknown("message-missing");
	if (held.size !== read.seen.length) return unknown("message-unconfirmed");
	// The messages are in the order of the plugin's dates, which prove nothing.
	const through = read.seen.reduce((last, ts) => (tsKey(ts) > tsKey(last) ? ts : last));
	return Object.freeze({ state: "complete", through, count: held.size });
}

/**
 * Validate and clean a bounded plugin page before entering any SQL scope. `seen` is the hub's own
 * view of the thread answer behind it; without that the page proves nothing about coverage. Read
 * the expected revision before the request leaves, so that a gap in between refuses the page.
 */
export function prepareChatPage(
	input: ChatPageInput,
	seen: SeenThreadPage | null = null,
): PreparedChatPage {
	try {
		const row = fields(snapshot(input), [
			...REF_FIELDS,
			"expectedCursor",
			"expectedRevision",
			"cursor",
			"changes",
		]);
		if (Buffer.byteLength(JSON.stringify(row)) > CHAT_PAGE_BYTES || !Array.isArray(row.changes))
			refuse();
		const account = reference(Object.fromEntries(REF_FIELDS.map((key) => [key, row[key]])));
		const changes: Change[] = row.changes.map((raw) => {
			const change = NormalizedChange.parse(raw);
			if (change.kind === "chat.deleted")
				return Object.freeze({ kind: change.kind, channelId: change.channelId, ts: change.ts });
			if (change.kind === "chat.conversation") {
				// Channel metadata remains untrusted DATA, never membership/admission authority.
				const metadata = {
					...change,
					...(change.name === undefined ? {} : { name: cleanText(change.name).text }),
				};
				return Object.freeze({
					kind: change.kind,
					channelId: change.channelId,
					json: JSON.stringify(metadata),
				});
			}
			if (change.kind !== "chat.message") refuse();
			if (change.editedAt !== undefined && change.editedAt < change.sentAt) refuse();
			const value: MessageData = freeze({
				channelId: change.channelId,
				ts: change.ts,
				// A provider root may omit threadTs or spell its own ts; these are the same DATA.
				...(change.threadTs === undefined || change.threadTs === change.ts
					? {}
					: { threadTs: change.threadTs }),
				sentAt: change.sentAt,
				author: { ...change.author },
				body: cleanText(change.text),
				...(change.subtype === undefined ? {} : { subtype: change.subtype }),
				...(change.editedAt === undefined ? {} : { editedAt: change.editedAt }),
				...(change.files === undefined ? {} : { files: change.files.map((file) => ({ ...file })) }),
			});
			const json = JSON.stringify(value);
			if (Buffer.byteLength(json) > MESSAGE_BYTES) refuse();
			return Object.freeze({ kind: change.kind, value, json, digest: digest(json) });
		});
		const page: Page = Object.freeze({
			account,
			expectedCursor: row.expectedCursor === null ? null : cursor(row.expectedCursor),
			expectedRevision: integer(row.expectedRevision),
			cursor: cursor(row.cursor),
			changes: Object.freeze(changes),
			seen: seen === null ? null : seenPage(seen),
		});
		const handle = Object.freeze(Object.create(null)) as PreparedChatPage;
		prepared.set(handle, page);
		return handle;
	} catch {
		return refuse();
	}
}

function readBody(value: unknown): HygieneResult {
	const row = fields(value, ["text", "removals", "links", "suspectedInstructions"]);
	if (
		typeof row.text !== "string" ||
		!row.text.isWellFormed() ||
		row.text.length > 40_000 ||
		typeof row.suspectedInstructions !== "boolean" ||
		!Array.isArray(row.links) ||
		row.links.length > 512
	)
		refuse();
	const raw = fields(row.removals, ["hidden", "invisible", "quoted", "truncated", "uris"]);
	const removals = {
		hidden: integer(raw.hidden),
		invisible: integer(raw.invisible),
		quoted: integer(raw.quoted),
		truncated: integer(raw.truncated),
		uris: integer(raw.uris),
	};
	let previous = 0;
	const links = row.links.map((value) => {
		const link = fields(value, ["index", "host"]);
		const index = integer(link.index, previous + 1, 512);
		previous = index;
		return Object.freeze({ index, host: visible(link.host, 40_000) });
	});
	return freeze({
		text: row.text,
		removals,
		links,
		suspectedInstructions: row.suspectedInstructions,
	});
}
function readMessage(json: string, messageId: string): NativeChatMessage {
	const parsed: unknown = JSON.parse(json);
	if (JSON.stringify(parsed) !== json) refuse();
	const row = fields(
		parsed,
		["channelId", "ts", "sentAt", "author", "body"],
		["threadTs", "subtype", "editedAt", "files"],
	);
	// The original protocol validates metadata only. Hygienic body DATA has its own
	// stored representation and is never reparsed as provider text or cleaned twice.
	const metadata = { ...row };
	delete metadata.body;
	const checked = ChatMessageChange.parse({ kind: "chat.message", ...metadata, text: "" });
	return freeze({
		id: id(messageId),
		channelId: checked.channelId,
		ts: checked.ts,
		...(checked.threadTs === undefined ? {} : { threadTs: checked.threadTs }),
		sentAt: checked.sentAt,
		author: checked.author,
		body: readBody(row.body),
		...(checked.subtype === undefined ? {} : { subtype: checked.subtype }),
		...(checked.editedAt === undefined ? {} : { editedAt: checked.editedAt }),
		...(checked.files === undefined ? {} : { files: checked.files }),
	});
}

/** Durable hygienic chat DATA; the native caller separately admits its source and use. */
export class NativeChatStore {
	readonly #database: WorkDatabase;
	readonly #accounts: NativeAccounts;
	readonly #registry: DeviceRegistry;
	readonly #jobs: JobQueue;
	readonly #events: EventLog;
	readonly #clock: Clock;
	#retired = false;
	constructor(
		database: WorkDatabase,
		accounts: NativeAccounts,
		registry: DeviceRegistry,
		jobs: JobQueue,
		events: EventLog,
		clock: Clock,
	) {
		original.queueDatabase.call(jobs, database);
		this.#database = database;
		this.#accounts = accounts;
		this.#registry = registry;
		this.#jobs = jobs;
		this.#events = events;
		this.#clock = clock;
	}
	/** Retires this projection only; borrowed native resources remain with their owner. */
	retire(): void {
		this.#retired = true;
	}
	#work<T>(scope: WorkScope, work: (sql: SqlTransaction) => T): T {
		try {
			if (this.#retired) refuse();
			return work(original.sql.call(this.#database, scope));
		} catch {
			try {
				original.abort.call(this.#database, scope);
			} catch {
				/* Foreign scopes stay refused. */
			}
			return refuse();
		}
	}
	#account(sql: SqlTransaction, ref: MetadataAccountRef): AccountRecord {
		const state = original.state.call(this.#registry, sql);
		if (!state.bootstrapDone || state.ownerUserId === null || state.epoch !== ref.ownerEpoch)
			refuse();
		const record = original.account.call(this.#accounts, sql, state.ownerUserId, ref.accountId);
		const now = integer(this.#clock.wallMs());
		if (
			!record ||
			record.generation !== ref.generation ||
			record.account.userId !== state.ownerUserId ||
			record.account.pluginInstanceId !== ref.pluginInstanceId ||
			record.account.mode !== ref.mode ||
			record.account.channel !== "chat" ||
			record.account.status !== "active" ||
			(record.account.deletionDeadline !== null && record.account.deletionDeadline <= now)
		)
			refuse();
		for (const table of [
			"chatcontent_checkpoints",
			"chatcontent_channels",
			"chatcontent_threads",
			"chatcontent_messages",
		]) {
			if (
				sql.get(`SELECT 1 FROM main.${table} WHERE account_id=? AND user_id<? LIMIT 1`, [
					ref.accountId,
					state.ownerUserId,
				]) ||
				sql.get(`SELECT 1 FROM main.${table} WHERE account_id=? AND user_id>? LIMIT 1`, [
					ref.accountId,
					state.ownerUserId,
				])
			)
				refuse();
		}
		return record;
	}
	#checkpoint(sql: SqlTransaction, ref: MetadataAccountRef, ownerId: string): ChatCheckpoint {
		const row = sql.get<CheckpointRow>(
			"SELECT user_id AS userId,plugin_instance_id AS pluginInstanceId,mode,cursor,revision FROM main.chatcontent_checkpoints WHERE account_id=? AND generation=?",
			[ref.accountId, ref.generation],
		);
		if (!row) return Object.freeze({ cursor: null, revision: 0 });
		if (
			row.userId !== ownerId ||
			row.pluginInstanceId !== ref.pluginInstanceId ||
			row.mode !== ref.mode
		)
			refuse();
		return Object.freeze({ cursor: cursor(row.cursor), revision: integer(row.revision, 1) });
	}
	checkpoint(scope: WorkScope, input: MetadataAccountRef): ChatCheckpoint {
		return this.#work(scope, (sql) => {
			const ref = reference(input),
				record = this.#account(sql, ref);
			return this.#checkpoint(sql, ref, record.account.userId);
		});
	}
	applyPage(scope: WorkScope, lease: JobLease, input: PreparedChatPage): ChatApplyResult {
		return this.#work(scope, () => {
			const page = prepared.get(input);
			if (!page) refuse();
			// The original Queue consumes the genuine handle, including its monotonic deadline.
			// Neither a failed operation nor enclosing rollback revives that handle.
			const renewed = original.renew.call(this.#jobs, scope, lease);
			const sql = original.sql.call(this.#database, scope),
				ref = page.account;
			const record = this.#account(sql, ref),
				ownerId = record.account.userId;
			if (
				renewed.job.kind !== "sync" ||
				renewed.job.state !== "RUNNING" ||
				renewed.job.accountId !== ref.accountId ||
				renewed.job.ownerId !== ownerId
			)
				refuse();
			const checkpoint = this.#checkpoint(sql, ref, ownerId);
			if (
				checkpoint.cursor !== page.expectedCursor ||
				checkpoint.revision !== page.expectedRevision
			)
				refuse();
			const revision = integer(checkpoint.revision + 1, 1);
			const messages = new Set<string>(),
				threads = new Set<string>();
			const at = integer(this.#clock.wallMs(), 0, 0xffffffffffff);
			for (const change of page.changes) {
				if (change.kind === "chat.conversation") {
					sql.run(
						`INSERT INTO main.chatcontent_channels(account_id,generation,user_id,channel_id,metadata_json) VALUES(?,?,?,?,?)
 ON CONFLICT(account_id,generation,channel_id) DO UPDATE SET metadata_json=excluded.metadata_json`,
						[ref.accountId, ref.generation, ownerId, change.channelId, change.json],
					);
					continue;
				}
				const channelId =
					change.kind === "chat.message" ? change.value.channelId : change.channelId;
				const ts = change.kind === "chat.message" ? change.value.ts : change.ts;
				const old = sql.get<MessageRow>(
					"SELECT id,conversation_id AS conversationId,thread_ts AS threadTs,deleted,payload_sha256 AS digest,sent_at AS sentAt,edited_at AS editedAt FROM main.chatcontent_messages WHERE account_id=? AND generation=? AND channel_id=? AND ts=?",
					[ref.accountId, ref.generation, channelId, ts],
				);
				if (old) {
					id(old.id);
					if (old.conversationId !== null) id(old.conversationId);
				}
				if (change.kind === "chat.deleted") {
					if (old?.deleted === 1) continue;
					const messageId = old?.id ?? newId(at);
					sql.run(
						`INSERT INTO main.chatcontent_messages(id,account_id,generation,user_id,channel_id,ts,thread_ts,conversation_id,sent_at,edited_at,deleted,payload_json,payload_sha256)
 VALUES(?,?,?,?,?,?,NULL,NULL,NULL,NULL,1,NULL,NULL) ON CONFLICT(account_id,generation,channel_id,ts) DO UPDATE SET deleted=1,payload_json=NULL,payload_sha256=NULL`,
						[messageId, ref.accountId, ref.generation, ownerId, channelId, ts],
					);
					messages.add(messageId);
					if (old?.conversationId) threads.add(old.conversationId);
					continue;
				}
				// The normalized delete has no restore capability or ordering timestamp.
				// Ordinary history messages cannot resurrect a generation's tombstone.
				if (old?.deleted === 1) continue;
				if (old) {
					if (old.sentAt !== change.value.sentAt) refuse();
					if (
						old.editedAt !== null &&
						(change.value.editedAt === undefined || change.value.editedAt < old.editedAt)
					)
						continue;
					if ((old.editedAt ?? undefined) === change.value.editedAt) {
						if (old.digest === change.digest) continue;
						// Conflicting content with no newer observed edit is unordered.
						refuse();
					}
				}
				const root = change.value.threadTs ?? change.value.ts;
				let thread = sql.get<{ id: string }>(
					"SELECT id FROM main.chatcontent_threads WHERE account_id=? AND generation=? AND channel_id=? AND thread_ts=?",
					[ref.accountId, ref.generation, channelId, root],
				);
				if (!thread) {
					thread = { id: newId(at) };
					sql.run(
						"INSERT INTO main.chatcontent_threads(id,account_id,generation,user_id,channel_id,thread_ts,revision) VALUES(?,?,?,?,?,?,?)",
						[thread.id, ref.accountId, ref.generation, ownerId, channelId, root, revision],
					);
				}
				const conversationId = id(thread.id),
					messageId = old?.id ?? newId(at);
				sql.run(
					`INSERT INTO main.chatcontent_messages(id,account_id,generation,user_id,channel_id,ts,thread_ts,conversation_id,sent_at,edited_at,deleted,payload_json,payload_sha256)
 VALUES(?,?,?,?,?,?,?,?,?,?,0,?,?) ON CONFLICT(account_id,generation,channel_id,ts) DO UPDATE SET thread_ts=excluded.thread_ts,conversation_id=excluded.conversation_id,sent_at=excluded.sent_at,edited_at=excluded.edited_at,deleted=0,payload_json=excluded.payload_json,payload_sha256=excluded.payload_sha256`,
					[
						messageId,
						ref.accountId,
						ref.generation,
						ownerId,
						channelId,
						ts,
						root,
						conversationId,
						change.value.sentAt,
						change.value.editedAt ?? null,
						change.json,
						change.digest,
					],
				);
				messages.add(messageId);
				threads.add(conversationId);
				if (old?.conversationId) threads.add(old.conversationId);
			}
			// A gap before the first accepted page leaves no mark, so that page can't start a read.
			if (page.seen && checkpoint.revision > 0) {
				const thread = sql.get<{ id: string; coverage: string | null }>(
					"SELECT id,coverage_json AS coverage FROM main.chatcontent_threads WHERE account_id=? AND generation=? AND user_id=? AND channel_id=? AND thread_ts=?",
					[ref.accountId, ref.generation, ownerId, page.seen.channelId, page.seen.threadTs],
				);
				const before = thread?.coverage ?? null;
				const read = followRead(threadRead(before), page.seen);
				const json = read && JSON.stringify(read);
				if (thread && json !== before) {
					sql.run("UPDATE main.chatcontent_threads SET coverage_json=? WHERE id=?", [
						json,
						id(thread.id),
					]);
					threads.add(thread.id);
				}
			}
			for (const conversationId of threads) {
				if (
					sql.run(
						"UPDATE main.chatcontent_threads SET revision=? WHERE id=? AND account_id=? AND generation=? AND user_id=?",
						[revision, conversationId, ref.accountId, ref.generation, ownerId],
					).changes !== 1
				)
					refuse();
			}
			sql.run(
				`INSERT INTO main.chatcontent_checkpoints(account_id,generation,user_id,plugin_instance_id,mode,cursor,revision) VALUES(?,?,?,?,?,?,?)
 ON CONFLICT(account_id,generation) DO UPDATE SET cursor=excluded.cursor,revision=excluded.revision`,
				[
					ref.accountId,
					ref.generation,
					ownerId,
					ref.pluginInstanceId,
					ref.mode,
					page.cursor,
					revision,
				],
			);
			this.#announce(scope, record, "messages.changed", [...messages]);
			this.#announce(scope, record, "threads.changed", [...threads]);
			// No external await occurs in this scope. Recheck retirement/account state after writes.
			if (this.#retired) refuse();
			this.#account(original.sql.call(this.#database, scope), ref);
			return Object.freeze({
				checkpoint: Object.freeze({ cursor: page.cursor, revision }),
				changedMessageIds: Object.freeze([...messages]),
				changedConversationIds: Object.freeze([...threads]),
				lease: renewed,
			});
		});
	}
	#announce(
		scope: WorkScope,
		record: AccountRecord,
		kind: "messages.changed" | "threads.changed",
		ids: readonly string[],
	): void {
		for (let start = 0; start < ids.length; start += EVENT_PAGE_SIZE)
			original.append.call(this.#events, scope, {
				userId: record.account.userId,
				accountId: record.account.id,
				dataClass: "slack.content",
				kind,
				ids: ids.slice(start, start + EVENT_PAGE_SIZE),
			});
	}
	/**
	 * Drops every thread read of the account, finished or not, once the hub may have missed something:
	 * its connection was down (each start of the hub included), the token changed or it gave up a page.
	 */
	resetCoverage(scope: WorkScope, input: MetadataAccountRef, reason: ChatCoverageGap): void {
		this.#work(scope, (sql) => {
			const ref = reference(input),
				record = this.#account(sql, ref),
				ownerId = record.account.userId;
			if (!GAPS.includes(reason)) refuse();
			const checkpoint = this.#checkpoint(sql, ref, ownerId);
			if (checkpoint.revision === 0) return;
			const revision = integer(checkpoint.revision + 1, 1);
			sql.run(
				"UPDATE main.chatcontent_checkpoints SET revision=? WHERE account_id=? AND generation=?",
				[revision, ref.accountId, ref.generation],
			);
			const reads =
				"account_id=? AND generation=? AND user_id=? AND json_extract(coverage_json,'$.seen') IS NOT NULL";
			const key = [ref.accountId, ref.generation, ownerId];
			const threads = sql.all<{ id: string }>(
				`SELECT id FROM main.chatcontent_threads WHERE ${reads} ORDER BY id`,
				key,
			);
			sql.run(`UPDATE main.chatcontent_threads SET coverage_json=?,revision=? WHERE ${reads}`, [
				JSON.stringify({ reason }),
				revision,
				...key,
			]);
			this.#announce(
				scope,
				record,
				"threads.changed",
				threads.map((thread) => id(thread.id)),
			);
		});
	}
	readThread(
		scope: WorkScope,
		input: MetadataAccountRef,
		selection: { readonly channelId: string; readonly threadTs: string },
	): NativeChatThread {
		return this.#work(scope, (sql) => {
			const ref = reference(input),
				record = this.#account(sql, ref);
			const selected = fields(selection, ["channelId", "threadTs"]);
			const channelId = visible(selected.channelId),
				threadTs = visible(selected.threadTs);
			const checkpoint = this.#checkpoint(sql, ref, record.account.userId);
			const thread = sql.get<{ id: string; revision: number; coverage: string | null }>(
				"SELECT id,revision,coverage_json AS coverage FROM main.chatcontent_threads WHERE account_id=? AND generation=? AND user_id=? AND channel_id=? AND thread_ts=?",
				[ref.accountId, ref.generation, record.account.userId, channelId, threadTs],
			);
			const result = (
				availability: NativeChatThread["availability"],
				messages: readonly NativeChatMessage[] = [],
				parentDeleted = false,
			): NativeChatThread =>
				Object.freeze({
					account: ref,
					conversationId: thread ? id(thread.id) : null,
					channelId,
					threadTs,
					checkpoint,
					threadRevision: thread ? integer(thread.revision, 1, checkpoint.revision) : 0,
					messages: Object.freeze([...messages]),
					availability,
					coverage: coverageOf(thread?.coverage ?? null, availability, messages, parentDeleted),
				});
			if (!thread) return result("missing");
			const root = sql.get<MessageRow>(
				"SELECT id,conversation_id AS conversationId,thread_ts AS threadTs,deleted,payload_sha256 AS digest,sent_at AS sentAt,edited_at AS editedAt FROM main.chatcontent_messages WHERE account_id=? AND generation=? AND user_id=? AND channel_id=? AND ts=?",
				[ref.accountId, ref.generation, record.account.userId, channelId, threadTs],
			);
			if (root?.deleted !== 0 || root.conversationId !== thread.id || root.threadTs !== threadTs)
				return result("withheld", [], root?.deleted === 1);
			const rows = sql.all<{ id: string; ts: string; bytes: number }>(
				"SELECT id,ts,length(CAST(payload_json AS BLOB)) AS bytes FROM main.chatcontent_messages WHERE account_id=? AND generation=? AND user_id=? AND conversation_id=? AND deleted=0 ORDER BY sent_at,ts LIMIT ?",
				[ref.accountId, ref.generation, record.account.userId, thread.id, CHAT_THREAD_MESSAGES + 1],
			);
			if (rows.length > CHAT_THREAD_MESSAGES) return result("truncated");
			let bytes = 0;
			const messages: NativeChatMessage[] = [];
			for (const row of rows) {
				bytes += integer(row.bytes, 1, MESSAGE_BYTES);
				if (bytes > CHAT_THREAD_BYTES) return result("truncated");
				const stored = sql.get<{ json: string | null; digest: string | null }>(
					`SELECT CASE WHEN length(CAST(payload_json AS BLOB)) BETWEEN 1 AND ${MESSAGE_BYTES} THEN payload_json END AS json,payload_sha256 AS digest FROM main.chatcontent_messages WHERE id=? AND account_id=? AND generation=? AND user_id=? AND conversation_id=? AND deleted=0`,
					[id(row.id), ref.accountId, ref.generation, record.account.userId, thread.id],
				);
				if (!stored || typeof stored.json !== "string" || digest(stored.json) !== stored.digest)
					refuse();
				const message = readMessage(stored.json, row.id);
				if (
					message.channelId !== channelId ||
					message.ts !== row.ts ||
					(message.ts === threadTs
						? message.threadTs !== undefined && message.threadTs !== threadTs
						: message.threadTs !== threadTs)
				)
					refuse();
				messages.push(message);
			}
			if (!messages.some((message) => message.ts === threadTs)) refuse();
			return result("available", messages);
		});
	}
}
