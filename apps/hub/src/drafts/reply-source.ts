import { createHmac, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ParsedMail } from "@draftyak/content";
import { jcsSha256 } from "@draftyak/protocol/hash";
import { canonicalize } from "@draftyak/protocol/jcs";
import { WorkDatabase, type WorkScope } from "../jobs/database.ts";
import { id, integer } from "../jobs/values.ts";
import { MasterKey } from "../kernel/master-key.ts";
import { assertStoreTransaction, HubStore, type SqlTransaction } from "../store/store.ts";
import type { MetadataAccountRef } from "../sync/apply.ts";
import { RECEIVED } from "../sync/own-mail.ts";
import {
	MAX_PARSED_JSON_BYTES,
	type NativeParsedRecord,
	NativeParsedStore,
	TEXT_FAILED,
} from "../sync/parsed.ts";
import {
	captureDraftBinding,
	type DraftBinding,
	type DraftCreation,
	draftRecord,
	immutableDraftData,
	NativeDraftRevisions,
	type NativeRevision,
} from "./revisions.ts";

export const REPLY_SOURCE_NAMESPACE = "replysources";
export const REPLY_SOURCE_MIGRATIONS: string = fileURLToPath(
	new URL(
		import.meta.url.endsWith(".ts")
			? "./reply-source-migrations/"
			: "./drafts/reply-source-migrations/",
		import.meta.url,
	),
);

const MAX_PAYLOAD_BYTES = 1_048_576;
const MAC_DOMAIN = "draftyak/native-reply-source/v1\0";
const BINDING_FIELDS = ["draftId", "accountId", "conversationId", "channel"];
const CREATION_FIELDS = [...BINDING_FIELDS, "author", "content", "flags"];
const ACCOUNT_FIELDS = ["accountId", "generation", "pluginInstanceId", "ownerEpoch", "mode"];
const SOURCE_FIELDS = [
	"account",
	"messageId",
	"providerId",
	"threadId",
	"conversationId",
	"raw",
	"rawSha256",
	"rawBytes",
	"sourceCheckpoint",
	"mailSha256",
];
const MAIL_SQL = `SELECT CASE WHEN typeof(p.parsed_json)='text' AND length(CAST(p.parsed_json AS BLOB)) BETWEEN 1 AND ${MAX_PARSED_JSON_BYTES} THEN p.parsed_json END AS json
 FROM main.content_parsed_messages p JOIN main.content_messages m ON m.id=p.message_id
 WHERE p.message_id=? AND m.conversation_id=?`;
// These row fields choose ids only; the draft and its link are then authenticated. An account change
// or a move to another thread gives a message new ids in the hub, but never at its provider.
const OPEN_REPLY_SQL = `SELECT d.id AS draftId,
  json_extract(d.payload,'$.draft.conversationId') AS conversationId
 FROM main.native_reply_sources AS s JOIN main.native_drafts AS d ON d.id=s.draft_id
 WHERE json_extract(s.payload,'$.source.providerId')=?
  AND json_extract(d.payload,'$.draft.accountId')=?
  AND json_extract(d.payload,'$.draft.state')='open'
 ORDER BY json_extract(d.payload,'$.draft.createdAt') DESC,d.id DESC LIMIT 1`;
// Every copy of the thread: each generation of the account that stores mail has a checkpoint and a
// copy of its own.
const NEWEST_SQL = `SELECT max(m.internal_date) AS newest FROM main.content_checkpoints g
 CROSS JOIN main.content_conversations c ON c.account_id=g.account_id AND c.generation=g.generation
 CROSS JOIN main.content_messages m ON m.conversation_id=c.id AND ${RECEIVED}
 WHERE g.account_id=? AND c.provider_id=?`;
/** As many as a mail can refer to. */
const MAX_LATER = 100;
const LATER_OWN_SQL = `SELECT o.message_id AS id FROM main.content_checkpoints g
 CROSS JOIN main.content_conversations c ON c.account_id=g.account_id AND c.generation=g.generation
 CROSS JOIN main.content_messages m ON m.conversation_id=c.id
 CROSS JOIN main.content_own_mail o ON o.account_id=m.account_id AND o.provider_id=m.provider_id
 WHERE g.account_id=? AND c.provider_id=? AND o.message_id IS NOT NULL
 AND m.internal_date>(SELECT internal_date FROM main.content_messages WHERE id=?)
 GROUP BY o.message_id ORDER BY max(m.internal_date) DESC,o.message_id LIMIT ${MAX_LATER}`;
// A mail gets no text any more once its last job failed for good, or once its account changed: then
// it is stored again under a new id.
const WAITING_SQL = `SELECT 1 FROM main.content_messages m
 JOIN main.accounts a ON a.id=m.account_id AND a.generation=m.generation
 WHERE m.id=? AND m.conversation_id=?
 AND NOT EXISTS (SELECT 1 FROM main.content_parsed_messages p WHERE p.message_id=m.id)
 AND NOT (${TEXT_FAILED})`;
// The account's present generation has the thread, or all mail since before this one, but not the
// mail: it was deleted at the provider, or moved, while the account was paused.
const GONE_SQL = `SELECT 1 FROM main.content_messages old JOIN main.accounts a ON a.id=old.account_id
 WHERE old.id=? AND NOT EXISTS(SELECT 1 FROM main.content_messages m JOIN main.content_conversations c ON c.id=m.conversation_id
  WHERE m.account_id=a.id AND m.generation=a.generation AND m.provider_id=old.provider_id AND c.provider_id=?)
 AND (EXISTS(SELECT 1 FROM main.content_conversations c WHERE c.account_id=a.id AND c.generation=a.generation AND c.provider_id=?)
  OR EXISTS(SELECT 1 FROM main.sync_scans s WHERE s.account_id=a.id AND s.generation=a.generation
   AND s.status='waiting' AND s.request_mode<>'delta' AND s.since<=old.internal_date))`;
const original = Object.freeze({
	sql: WorkDatabase.prototype.sql,
	abort: WorkDatabase.prototype.abort,
	assertStoreKey: HubStore.prototype.assertMasterKey,
	assertRevisionStore: NativeDraftRevisions.prototype.assertStore,
	assertRevisionTransaction: NativeDraftRevisions.prototype.assertTransaction,
	create: NativeDraftRevisions.prototype.createInTransaction,
	created: NativeDraftRevisions.prototype.createdInTransaction,
	current: NativeDraftRevisions.prototype.currentInTransaction,
	history: NativeDraftRevisions.prototype.historyInTransaction,
	readParsed: NativeParsedStore.prototype.read,
	derive: MasterKey.prototype.derive,
});

export interface EmailReplySourceSelection {
	readonly account: MetadataAccountRef;
	readonly messageId: string;
}
export interface AnsweredMessage {
	readonly accountId: string;
	readonly providerId: string;
}
export interface EmailReplySourceAnchor {
	readonly account: Readonly<MetadataAccountRef>;
	readonly messageId: string;
	readonly providerId: string;
	readonly threadId: string;
	readonly conversationId: string;
	readonly raw: { readonly ref: string };
	readonly rawSha256: string;
	readonly rawBytes: number;
	readonly sourceCheckpoint: { readonly cursor: string; readonly revision: number };
	readonly mailSha256: string;
}
export interface ReplySourceAssociation {
	readonly binding: Readonly<DraftBinding>;
	readonly initialRev: 1;
	readonly initialRevisionSha256: string;
	readonly currentRev: number;
	readonly source: EmailReplySourceAnchor;
	readonly association: "unverified";
}
export interface AnsweredMail {
	readonly threadId: string;
	readonly mail: ParsedMail;
	/** The provider's time, in milliseconds, of the newest mail that others sent to the thread. */
	readonly newestInbound: number | null;
	/** The Message-IDs of the mail that the owner sent to the thread after this one, oldest first. */
	readonly laterOwn: readonly string[];
}
interface Payload {
	readonly version: 1;
	readonly binding: DraftBinding;
	readonly initialRev: 1;
	readonly initialRevisionSha256: string;
	readonly auditEventMac: string;
	readonly source: EmailReplySourceAnchor;
}
interface StoredAssociation {
	readonly initialRev: number;
	readonly payload: string | null;
	readonly mac: string | null;
}

export class ReplySourceError extends Error {
	readonly code = "REPLY_SOURCE_UNAVAILABLE";
	constructor() {
		super("Reply source unavailable");
		this.name = "ReplySourceError";
	}
}
function refuse(): never {
	throw new ReplySourceError();
}
function text(value: unknown, maximum: number): string {
	if (
		typeof value !== "string" ||
		!value.isWellFormed() ||
		value.length < 1 ||
		value.length > maximum ||
		Buffer.byteLength(value, "utf8") > maximum
	)
		refuse();
	return value;
}
function sha(value: unknown): string {
	if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) refuse();
	return value;
}
function emailBinding(input: DraftBinding): DraftBinding {
	const bound = captureDraftBinding(input);
	if (bound.channel !== "email" || bound.conversationId === null) refuse();
	return bound;
}
function account(input: unknown): MetadataAccountRef {
	const value = draftRecord(input, ACCOUNT_FIELDS);
	if (value.mode !== "full" && value.mode !== "read_only") refuse();
	return Object.freeze({
		accountId: id(value.accountId),
		generation: integer(value.generation, 1),
		pluginInstanceId: id(value.pluginInstanceId),
		ownerEpoch: integer(value.ownerEpoch),
		mode: value.mode,
	});
}
function selection(input: EmailReplySourceSelection): EmailReplySourceSelection {
	const value = draftRecord(input, ["account", "messageId"]);
	return Object.freeze({ account: account(value.account), messageId: id(value.messageId) });
}
function anchor(input: unknown): EmailReplySourceAnchor {
	const value = draftRecord(input, SOURCE_FIELDS);
	const raw = draftRecord(value.raw, ["ref"]);
	const checkpoint = draftRecord(value.sourceCheckpoint, ["cursor", "revision"]);
	return immutableDraftData({
		account: account(value.account),
		messageId: id(value.messageId),
		providerId: text(value.providerId, 256),
		threadId: text(value.threadId, 256),
		conversationId: id(value.conversationId),
		raw: { ref: id(raw.ref) },
		rawSha256: sha(value.rawSha256),
		rawBytes: integer(value.rawBytes, 1),
		sourceCheckpoint: {
			cursor: text(checkpoint.cursor, 4096),
			revision: integer(checkpoint.revision, 1),
		},
		mailSha256: sha(value.mailSha256),
	});
}
function payload(input: unknown): Payload {
	const value = draftRecord(input, [
		"version",
		"binding",
		"initialRev",
		"initialRevisionSha256",
		"auditEventMac",
		"source",
	]);
	if (value.version !== 1 || value.initialRev !== 1) refuse();
	const bound = emailBinding(value.binding as DraftBinding);
	const source = anchor(value.source);
	if (
		bound.accountId !== source.account.accountId ||
		bound.conversationId !== source.conversationId
	)
		refuse();
	return immutableDraftData({
		version: 1,
		binding: bound,
		initialRev: 1,
		initialRevisionSha256: sha(value.initialRevisionSha256),
		auditEventMac: sha(value.auditEventMac),
		source,
	});
}
function sameBinding(left: DraftBinding, right: DraftBinding): boolean {
	return BINDING_FIELDS.every((field) => Reflect.get(left, field) === Reflect.get(right, field));
}

/**
 * Immutable email reply-source DATA tied to the original native store transaction.
 * The caller still owns envelope/flags/authorization; every hub creates the table when it opens.
 * No incoming chat producer or verified MAIL/class/approval authority is supplied here.
 */
export class NativeReplySourceStore {
	readonly #database: WorkDatabase;
	readonly #store: HubStore;
	readonly #revisions: NativeDraftRevisions;
	readonly #parsed: NativeParsedStore;
	#key: Buffer | undefined;
	constructor(
		database: WorkDatabase,
		store: HubStore,
		revisions: NativeDraftRevisions,
		parsed: NativeParsedStore,
		masterKey: MasterKey,
	) {
		this.#database = database;
		this.#store = store;
		this.#revisions = revisions;
		this.#parsed = parsed;
		let derived: Buffer | undefined;
		try {
			original.assertStoreKey.call(store, masterKey);
			original.assertRevisionStore.call(revisions, store);
			derived = original.derive.call(masterKey, "drafts");
			if (derived.length !== 32) refuse();
			this.#key = derived;
		} catch {
			derived?.fill(0);
			throw new ReplySourceError();
		}
	}
	#live(): Buffer {
		if (!this.#key) refuse();
		return this.#key;
	}
	#work<T>(scope: WorkScope, work: (tx: SqlTransaction) => T): T {
		try {
			this.#live();
			const tx = original.sql.call(this.#database, scope);
			assertStoreTransaction(this.#store, tx);
			original.assertRevisionTransaction.call(this.#revisions, tx);
			return work(tx);
		} catch {
			try {
				original.abort.call(this.#database, scope);
			} catch {
				/* A foreign or retired scope cannot be adopted or repaired. */
			}
			throw new ReplySourceError();
		}
	}
	#mac(bytes: string): Buffer {
		return createHmac("sha256", this.#live()).update(MAC_DOMAIN).update(bytes, "utf8").digest();
	}
	#source(scope: WorkScope, chosen: EmailReplySourceSelection): EmailReplySourceAnchor {
		const record: NativeParsedRecord | undefined = original.readParsed.call(
			this.#parsed,
			scope,
			chosen.account,
			chosen.messageId,
		);
		if (record?.association !== "unverified" || record.messageId !== chosen.messageId) refuse();
		return anchor({
			account: chosen.account,
			messageId: record.messageId,
			providerId: record.providerId,
			threadId: record.threadId,
			conversationId: record.conversationId,
			raw: record.raw,
			rawSha256: record.rawSha256,
			rawBytes: record.rawBytes,
			sourceCheckpoint: record.sourceCheckpoint,
			// As it is stored. Evidence that the owner sent the mail can come later.
			mailSha256: jcsSha256({ ...record.mail, direction: "inbound" }),
		});
	}
	/** MAC of the draft's committed creation event; a rolled-back one for the same ID differs. */
	#createdMac(tx: SqlTransaction, draftId: string): string {
		const event = original.created.call(this.#revisions, tx, draftId);
		if (!event) refuse();
		original.assertRevisionTransaction.call(this.#revisions, tx, integer(event.seq, 1));
		return sha(event.mac);
	}
	#stored(tx: SqlTransaction, bound: DraftBinding): Payload {
		const row = tx.get<StoredAssociation>(
			`SELECT initial_rev AS initialRev,
 CASE WHEN typeof(payload)='text' AND length(CAST(payload AS BLOB)) BETWEEN 1 AND ${MAX_PAYLOAD_BYTES} THEN payload END AS payload,
 CASE WHEN typeof(mac)='text' AND length(CAST(mac AS BLOB))=64 THEN mac END AS mac
 FROM main.native_reply_sources WHERE draft_id=?`,
			[bound.draftId],
		);
		if (row?.initialRev !== 1 || row.payload === null || row.mac === null) refuse();
		const supplied = Buffer.from(sha(row.mac), "hex");
		const expected = this.#mac(row.payload);
		try {
			if (!timingSafeEqual(supplied, expected)) refuse();
		} finally {
			supplied.fill(0);
			expected.fill(0);
		}
		const captured = payload(JSON.parse(row.payload));
		if (canonicalize(captured) !== row.payload || !sameBinding(captured.binding, bound)) refuse();
		return captured;
	}
	/** The link's MAC, the revision it was made with and that creation's audit event. */
	#linked(tx: SqlTransaction, bound: DraftBinding): { stored: Payload; current: NativeRevision } {
		const stored = this.#stored(tx, bound);
		const current = original.current.call(this.#revisions, tx, bound);
		const [initial] = original.history.call(this.#revisions, tx, bound, 0, 1);
		if (
			current.channel !== "email" ||
			current.draft.id !== bound.draftId ||
			current.revision.draftId !== bound.draftId ||
			current.draft.rev !== current.revision.rev ||
			current.revision.rev < 1 ||
			initial?.rev !== 1 ||
			jcsSha256(initial) !== stored.initialRevisionSha256 ||
			this.#createdMac(tx, bound.draftId) !== stored.auditEventMac
		)
			refuse();
		return { stored, current };
	}
	#read(scope: WorkScope, tx: SqlTransaction, bound: DraftBinding): ReplySourceAssociation {
		const { stored, current } = this.#linked(tx, bound);
		const live = this.#source(scope, {
			account: stored.source.account,
			messageId: stored.source.messageId,
		});
		if (canonicalize(live) !== canonicalize(stored.source)) refuse();
		return immutableDraftData({
			binding: stored.binding,
			initialRev: 1,
			initialRevisionSha256: stored.initialRevisionSha256,
			currentRev: current.revision.rev,
			source: stored.source,
			association: "unverified",
		});
	}
	/** Creates the initial revision and its original source link in this exact live scope/tx. */
	create(
		scope: WorkScope,
		input: DraftCreation,
		selected: EmailReplySourceSelection,
	): ReplySourceAssociation {
		return this.#work(scope, (tx) => {
			const captured = draftRecord(input, CREATION_FIELDS);
			const bound = emailBinding({
				draftId: captured.draftId as string,
				accountId: captured.accountId as string,
				conversationId: captured.conversationId as string | null,
				channel: captured.channel as DraftBinding["channel"],
			});
			const chosen = selection(selected);
			if (chosen.account.accountId !== bound.accountId) refuse();
			const source = this.#source(scope, chosen);
			if (source.conversationId !== bound.conversationId) refuse();
			const created: NativeRevision = original.create.call(
				this.#revisions,
				tx,
				captured as unknown as DraftCreation,
			);
			if (
				created.channel !== "email" ||
				created.draft.id !== bound.draftId ||
				created.revision.draftId !== bound.draftId ||
				created.draft.rev !== 1 ||
				created.revision.rev !== 1
			)
				refuse();
			const value = payload({
				version: 1,
				binding: bound,
				initialRev: 1,
				initialRevisionSha256: jcsSha256(created.revision),
				auditEventMac: this.#createdMac(tx, bound.draftId),
				source,
			});
			const bytes = canonicalize(value);
			if (Buffer.byteLength(bytes, "utf8") > MAX_PAYLOAD_BYTES) refuse();
			const macBytes = this.#mac(bytes);
			try {
				if (
					tx.run(
						"INSERT INTO main.native_reply_sources(draft_id,initial_rev,payload,mac) VALUES(?,1,?,?)",
						[bound.draftId, bytes, macBytes.toString("hex")],
					).changes !== 1
				)
					refuse();
			} finally {
				macBytes.fill(0);
			}
			// Re-read after the final write as well: a late trigger/error cannot leave a ready link.
			const result = this.#read(scope, tx, bound);
			if (result.currentRev !== 1) refuse();
			return result;
		});
	}
	/**
	 * Revalidates the stored original ID/anchor; never selects a newer message or checkpoint, so a
	 * move to another conversation, a re-parse at a newer checkpoint, an account change or a new
	 * owner epoch retires the link. A label change doesn't. A missing link is refused like an invalid
	 * one. Every refusal aborts the caller's whole write, even when caught, so read in a write of its
	 * own.
	 */
	read(scope: WorkScope, input: DraftBinding): ReplySourceAssociation {
		return this.#work(scope, (tx) => this.#read(scope, tx, emailBinding(input)));
	}
	/**
	 * The mail this draft answers, as its flags need it. The link authenticates the mail's digest, so
	 * unlike read() this outlives a re-parse with the same result and an account change. Undefined
	 * while the draft's conversation has no such mail: the message was deleted or moved, it waits to
	 * be parsed again or got another result then.
	 */
	mailInTransaction(tx: SqlTransaction, input: DraftBinding): ParsedMail | undefined {
		return this.#answered(tx, input)?.mail;
	}
	/** The id of the message this draft answers, stored or not. Refused without an intact link. */
	answeredIdInTransaction(tx: SqlTransaction, input: DraftBinding): string {
		try {
			this.#live();
			assertStoreTransaction(this.#store, tx);
			return this.#linked(tx, emailBinding(input)).stored.source.messageId;
		} catch {
			throw new ReplySourceError();
		}
	}
	/** Whether that mail is stored and still waits for its parser. Refused without an intact link. */
	mailWaitsInTransaction(tx: SqlTransaction, input: DraftBinding): boolean {
		try {
			this.#live();
			assertStoreTransaction(this.#store, tx);
			const { messageId, conversationId } = this.#linked(tx, emailBinding(input)).stored.source;
			return tx.get(WAITING_SQL, [messageId, conversationId]) !== undefined;
		} catch {
			throw new ReplySourceError();
		}
	}
	/**
	 * The same mail with what sending the reply needs of its thread. Refused without a mail, and once
	 * a resumed account's new copy of the mailbox shows that the mail is gone.
	 */
	answeredInTransaction(tx: SqlTransaction, input: DraftBinding): AnsweredMail {
		const { source, mail } = this.#answered(tx, input) ?? refuse();
		try {
			const { threadId, messageId } = source;
			if (tx.get(GONE_SQL, [messageId, threadId, threadId])) refuse();
			const thread = [source.account.accountId, threadId];
			const newest = tx.get<{ newest: number | null }>(NEWEST_SQL, thread)?.newest;
			const later = tx.all<{ id: string }>(LATER_OWN_SQL, [...thread, messageId]);
			return immutableDraftData({
				threadId,
				mail,
				newestInbound: newest === null ? null : integer(newest),
				laterOwn: later.map(({ id }) => id).reverse(),
			});
		} catch {
			throw new ReplySourceError();
		}
	}
	#answered(
		tx: SqlTransaction,
		input: DraftBinding,
	): { readonly source: EmailReplySourceAnchor; readonly mail: ParsedMail } | undefined {
		try {
			this.#live();
			assertStoreTransaction(this.#store, tx);
			const { stored } = this.#linked(tx, emailBinding(input));
			const row = tx.get<{ json: string | null }>(MAIL_SQL, [
				stored.source.messageId,
				stored.source.conversationId,
			]);
			if (row === undefined) return undefined;
			if (typeof row.json !== "string") refuse();
			const mail = JSON.parse(row.json) as ParsedMail;
			if (jcsSha256(mail) !== stored.source.mailSha256) return undefined;
			return immutableDraftData({ source: stored.source, mail });
		} catch {
			throw new ReplySourceError();
		}
	}
	/**
	 * The newest open draft that answers this message, as long as its stored link proves it. It can
	 * be in a conversation that the message was in before.
	 */
	openReplyInTransaction(
		tx: SqlTransaction,
		answered: AnsweredMessage,
	): NativeRevision | undefined {
		try {
			this.#live();
			assertStoreTransaction(this.#store, tx);
			const value = draftRecord(answered, ["accountId", "providerId"]);
			const accountId = id(value.accountId);
			const providerId = text(value.providerId, 256);
			const row = tx.get<Pick<DraftBinding, "draftId" | "conversationId">>(OPEN_REPLY_SQL, [
				providerId,
				accountId,
			]);
			if (row === undefined) return undefined;
			const bound = emailBinding({ ...row, accountId, channel: "email" });
			const { stored, current } = this.#linked(tx, bound);
			if (stored.source.providerId !== providerId || current.draft.state !== "open") refuse();
			return current;
		} catch {
			throw new ReplySourceError();
		}
	}
	/** Terminal and idempotent; destroys only this service's derived key. */
	destroy(): void {
		const key = this.#key;
		this.#key = undefined;
		key?.fill(0);
	}
}
