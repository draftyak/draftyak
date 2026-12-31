import { createHash } from "node:crypto";
import type { ParsedMail } from "@draftyak/content";
import type { AccountMode } from "@draftyak/protocol/entities/common";
import { EmailConversation } from "@draftyak/protocol/entities/conversation";
import type { EmailMessage } from "@draftyak/protocol/entities/message";
import {
	ConversationPage,
	INBOX_PAGE_ITEMS,
	INBOX_RESPONSE_BYTES,
	MessageBody,
	MessagePage,
} from "@draftyak/protocol/inbox-api";
import { type AccountRecord, NativeAccounts } from "../accounts/records.ts";
import { Authorizer, assertAuthorizerStore } from "../authz/authorizer.ts";
import { deviceApiError } from "../authz/errors.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { EventLog } from "../events/log.ts";
import { WorkDatabase } from "../jobs/database.ts";
import { id } from "../jobs/values.ts";
import { assertHubSessionAdmission, type HubSession } from "../lifecycle/session.ts";
import { HubStore, type SqlReader, type SqlTransaction } from "../store/store.ts";
import {
	cursorOf,
	NEWEST,
	OUTSIDE_TRASH_AND_SPAM,
	type Position,
	positionOf,
} from "../sync/listing.ts";
import { readMessageHead } from "../sync/message-head.ts";
import { type OwnMailbox, withDirection } from "../sync/own-mail.ts";
import {
	fittedLists,
	type ParsedEmailDisplayFields,
	projectParsedEmailDisplay,
	untrustedText,
} from "../sync/projection.ts";
import {
	type MetadataDigestRow,
	messageMetadataDigest,
	readMetadataReceipt,
} from "../sync/receipt.ts";
import {
	OLDEST_SEARCHED,
	scopeStart,
	searchWords,
	TYPED_SEARCH,
	typedMatch,
} from "../sync/search.ts";
import { placeFinder, type SearchedTexts } from "../sync/search-place.ts";
import { storedAs } from "../sync/stored-as.ts";
import {
	type MailSearchHit,
	type MailSearchPage,
	type MailSearchPosition,
	mailSearchPosition,
	mailSearchSeal,
} from "./mail-search.ts";

/** A page ends after the row that reaches this much stored JSON; one message has at most 4 MiB. */
export const MAIL_PAGE_DECODED_BYTES = 8_388_608;
/** One listed message; a longer one keeps fewer mailboxes and attachments, and says so. */
export const MAIL_ROW_BYTES = 262_144;

export type MailReadErrorCode = "INVALID_REQUEST" | "FORBIDDEN" | "UNAVAILABLE";

const refusalCodes = new WeakMap<object, MailReadErrorCode>();

export class MailReadError extends Error {
	readonly code: MailReadErrorCode;
	constructor(code: MailReadErrorCode) {
		const fixed = code === "INVALID_REQUEST" || code === "FORBIDDEN" ? code : "UNAVAILABLE";
		super(fixed);
		this.name = "MailReadError";
		this.code = fixed;
		refusalCodes.set(this, fixed);
		Object.freeze(this);
	}
}

/** Undefined never says why: unknown, foreign, outdated and unparsed ids look the same. */
export interface NativeMailReads {
	pageConversations(
		peer: NativeDevicePeer,
		accountId: string,
		before: string | null,
	): ConversationPage | undefined;
	pageMessages(
		peer: NativeDevicePeer,
		conversationId: string,
		before: string | null,
	): MessagePage | undefined;
	/** Null for a message that is stored while its text isn't. */
	getMessageBody(peer: NativeDevicePeer, messageId: string): MessageBody | null | undefined;
	/** The query and what it finds are the owner's alone: no error, log or event may hold them. */
	searchMail(
		peer: NativeDevicePeer,
		accountId: string,
		query: string,
		before: string | null,
	): MailSearchPage | undefined;
}

interface Thread extends Position {
	readonly threadId: string;
}
/** The account as its stored mail names it; a row that differs in any of it is never shown. */
interface Mailbox extends OwnMailbox {
	readonly generation: number;
	readonly userId: string;
	readonly pluginInstanceId: string;
	readonly mode: AccountMode;
}
interface FactsRow extends MetadataDigestRow {
	readonly parsedProviderId: string;
	readonly parsedThreadId: string;
	readonly metadataDigest: string;
	readonly digestLabels: string | null;
}
interface MessageRow extends FactsRow {
	readonly rawSha256: string;
	readonly parsedDigest: string;
	readonly json: string;
}
interface HeadRow extends MetadataDigestRow {
	readonly json: string;
}
interface StoredMessage {
	readonly metadata: MetadataDigestRow;
	readonly mail: ParsedMail;
	readonly bytes: number;
}
interface ListedMessage {
	readonly metadata: MetadataDigestRow;
	readonly display: ParsedEmailDisplayFields;
	/** Empty for a message of which only the head is left. */
	readonly text: string;
	readonly bytes: number;
}
interface Read<T> {
	readonly row: T;
	readonly bytes: number;
}

const apply = Reflect.apply;
const writeStore = HubStore.prototype.write;
const readStore = HubStore.prototype.read;
const getAccount = NativeAccounts.prototype.getInTransaction;
const requirePeer = Authorizer.prototype.requirePeerDevice;
const assertGrant = Authorizer.prototype.assertCurrentGrant;
const nativeNow = Date.now;

const MAX_LABELS = 256;

const MAILBOX = `main.content_checkpoints k JOIN main.content_messages m
 ON m.account_id=k.account_id AND m.generation=k.generation AND m.user_id=k.user_id
 JOIN main.content_conversations c
 ON c.id=m.conversation_id AND c.account_id=m.account_id AND c.generation=m.generation AND c.user_id=m.user_id
 LEFT JOIN main.content_parsed_messages p ON p.message_id=m.id`;
// Without a receipt the hub can't say what delivered a message, so it isn't shown.
const RECEIVED = `k.account_id=? AND k.generation=? AND k.user_id=? AND k.plugin_instance_id=? AND k.mode=?
 AND m.received_at IS NOT NULL`;
const WITH_TEXT = `p.account_id=k.account_id AND p.generation=k.generation AND p.user_id=k.user_id
 AND p.plugin_instance_id=k.plugin_instance_id AND p.mode=k.mode`;
// A mail whose text was removed again keeps its head.
const HEAD_ONLY = "p.message_id IS NULL AND m.head_json IS NOT NULL";
// A message that the lists leave out can still be read by its id.
const LISTED = `WITH listed AS NOT MATERIALIZED (
 SELECT m.id AS id,m.internal_date AS at,m.conversation_id AS conversation,c.provider_id AS thread,
 m.label_json AS labels FROM ${MAILBOX}
 WHERE ${RECEIVED} AND (${WITH_TEXT} OR ${HEAD_ONLY}) AND ${OUTSIDE_TRASH_AND_SPAM})`;
// Reads the newest messages only, however large the mailbox is.
const CONVERSATIONS = `${LISTED} SELECT at,conversation AS id,thread AS threadId FROM listed AS newest
 WHERE (at,conversation)<(?,?) AND NOT EXISTS(SELECT 1 FROM listed AS other
 WHERE other.conversation=newest.conversation AND (other.at,other.id)>(newest.at,newest.id))
 ORDER BY at DESC,conversation DESC LIMIT ${INBOX_PAGE_ITEMS + 1}`;
const MESSAGES = `${LISTED} SELECT at,id FROM listed WHERE conversation=? AND (at,id)<(?,?)
 ORDER BY at DESC,id DESC LIMIT ${INBOX_PAGE_ITEMS + 1}`;
const OLDEST = `${LISTED} SELECT id FROM listed WHERE conversation=? ORDER BY at,id LIMIT 1`;
// INBOX and UNREAD come first, so that the limit can't hide them.
const LABELS = `${LISTED} SELECT l.value AS label FROM listed JOIN json_each(labels) l
 WHERE conversation=? GROUP BY l.value
 ORDER BY l.value IN ('INBOX','UNREAD') DESC,l.value LIMIT ${MAX_LABELS + 2}`;
const NEWEST_AT = `${LISTED} SELECT max(at) AS at FROM listed WHERE conversation=?`;
const METADATA = `m.id AS messageId,m.provider_id AS providerId,c.provider_id AS threadId,
 m.conversation_id AS conversationId,m.internal_date AS internalDate,m.label_json AS labelJson,
 m.size_bytes AS sizeBytes,m.ingress_source_id AS ingressSourceId,m.received_at AS receivedAt`;
const FACTS = `${METADATA},
 p.provider_id AS parsedProviderId,p.thread_id AS parsedThreadId,p.metadata_digest AS metadataDigest,
 p.digest_labels AS digestLabels`;
const BY_ID = `${MAILBOX} WHERE ${RECEIVED} AND ${WITH_TEXT} AND m.id=?`;
const MESSAGE = `SELECT ${FACTS},p.raw_sha256 AS rawSha256,p.parsed_digest AS parsedDigest,
 p.parsed_json AS json FROM ${BY_ID}`;
const FOUND = `SELECT ${FACTS},p.subject AS subject,p.addresses AS addresses,p.cleaned_body AS text
 FROM ${BY_ID}`;
const HEAD = `SELECT ${METADATA},m.head_json AS json FROM ${MAILBOX}
 WHERE ${RECEIVED} AND ${HEAD_ONLY} AND m.id=?`;
const WITHOUT_TEXT = `SELECT 1 FROM ${MAILBOX} WHERE ${RECEIVED} AND p.message_id IS NULL AND m.id=?`;
// A first listing that is done waits for what comes next, and everything later only adds to it.
const LISTED_ONCE = `SELECT request_mode='delta' OR status='waiting' AS done FROM main.sync_scans
 WHERE account_id=? AND user_id=? AND generation>=? ORDER BY generation DESC,id DESC LIMIT 1`;

function unavailable(): never {
	throw new MailReadError("UNAVAILABLE");
}
function requestId(value: unknown): string {
	if (typeof value !== "string") throw new MailReadError("INVALID_REQUEST");
	try {
		return id(value);
	} catch {
		throw new MailReadError("INVALID_REQUEST");
	}
}
function position(value: unknown): Position {
	const found = positionOf(value);
	if (found === undefined) throw new MailReadError("INVALID_REQUEST");
	return found;
}
function searchPosition(value: unknown): MailSearchPosition {
	const found = mailSearchPosition(value);
	if (found === undefined) throw new MailReadError("INVALID_REQUEST");
	return found;
}
function refused(error: unknown): MailReadError {
	const own = typeof error === "object" && error !== null ? refusalCodes.get(error) : undefined;
	if (own !== undefined) return new MailReadError(own);
	return new MailReadError(deviceApiError(error) === "FORBIDDEN" ? "FORBIDDEN" : "UNAVAILABLE");
}
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");
const scope = (box: Mailbox): readonly (string | number)[] => [
	box.accountId,
	box.generation,
	box.userId,
	box.pluginInstanceId,
	box.mode,
];

/** The first sync creates the mail tables; until then the hub holds no mail. */
function hasMail(sql: SqlReader): boolean {
	return (
		sql.get(
			"SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='content_parsed_messages'",
		) !== undefined
	);
}

/** Undefined without any mail, or while the account's data is being deleted: none is shown then. */
function mailbox(sql: SqlReader, { account, generation }: AccountRecord): Mailbox | undefined {
	if (account.channel !== "email") return unavailable();
	const { status, deletionDeadline } = account;
	if (status === "disconnecting") return undefined;
	if (deletionDeadline !== null && deletionDeadline <= nativeNow()) return undefined;
	if (!hasMail(sql)) return undefined;
	return storedAs(sql, {
		accountId: account.id,
		generation,
		userId: account.userId,
		pluginInstanceId: account.pluginInstanceId,
		mode: account.mode,
		address: account.address,
	});
}

/** The digest binds the parsed copy to this message as it is stored now. */
function metadataOf(row: FactsRow): MetadataDigestRow {
	// These have the names and the order that the digest was made with.
	const metadata: MetadataDigestRow = {
		messageId: row.messageId,
		providerId: row.providerId,
		threadId: row.threadId,
		conversationId: row.conversationId,
		internalDate: row.internalDate,
		labelJson: row.labelJson,
		sizeBytes: row.sizeBytes,
		ingressSourceId: row.ingressSourceId,
		receivedAt: row.receivedAt,
	};
	return row.parsedProviderId === metadata.providerId &&
		row.parsedThreadId === metadata.threadId &&
		row.metadataDigest === messageMetadataDigest(metadata, row.digestLabels)
		? metadata
		: unavailable();
}

function stored(sql: SqlReader, box: Mailbox, messageId: string): StoredMessage | undefined {
	const row = sql.get<MessageRow>(MESSAGE, [...scope(box), messageId]);
	if (row === undefined) return undefined;
	const metadata = metadataOf(row);
	const { rawSha256, parsedDigest, json } = row;
	if (parsedDigest !== createHash("sha256").update(json).digest("hex")) return unavailable();
	const mail = JSON.parse(json) as ParsedMail;
	if (mail.rawSha256 !== rawSha256) return unavailable();
	return {
		metadata,
		mail: withDirection(sql, box, metadata.providerId, mail),
		bytes: Buffer.byteLength(json, "utf8"),
	};
}

/** A message as the lists show it, also once its text was removed. */
function listed(sql: SqlReader, box: Mailbox, messageId: string): ListedMessage | undefined {
	const full = stored(sql, box, messageId);
	if (full !== undefined) {
		const { metadata, mail, bytes } = full;
		return { metadata, display: projectParsedEmailDisplay(mail), text: mail.body.text, bytes };
	}
	const row = sql.get<HeadRow>(HEAD, [...scope(box), messageId]);
	if (row === undefined) return undefined;
	const { json, ...metadata } = row;
	const bytes = Buffer.byteLength(json, "utf8");
	return { metadata, display: readMessageHead(json), text: "", bytes };
}

/** Rows until the page, the answer or the work is full; one row always fits. */
function fill<H extends Position, T>(
	heads: readonly H[],
	envelope: object,
	read: (head: H) => Read<T>,
	cursor: (head: Position) => string = cursorOf,
): { readonly rows: readonly T[]; readonly nextBefore: string | null } {
	const rows: T[] = [];
	let decoded = 0;
	let size = jsonBytes({ ...envelope, nextBefore: cursor({ ...NEWEST, id: "0".repeat(26) }) });
	for (const head of heads.slice(0, INBOX_PAGE_ITEMS)) {
		if (decoded >= MAIL_PAGE_DECODED_BYTES) break;
		const { row, bytes } = read(head);
		decoded += bytes;
		size += jsonBytes(row) + 1;
		if (size > INBOX_RESPONSE_BYTES) break;
		rows.push(row);
	}
	const last = heads[rows.length - 1];
	if (last === undefined && heads.length > 0) return unavailable();
	return {
		rows,
		nextBefore: last !== undefined && heads.length > rows.length ? cursor(last) : null,
	};
}

function conversation(sql: SqlReader, box: Mailbox, head: Thread): Read<EmailConversation> {
	const values = [...scope(box), head.id];
	const oldest = sql.get<{ id: string }>(OLDEST, values) ?? unavailable();
	const { display, bytes } = listed(sql, box, oldest.id) ?? unavailable();
	const labels = sql.all<{ label: string }>(LABELS, values).map(({ label }) => label);
	return {
		row: {
			channel: "email",
			id: head.id,
			accountId: box.accountId,
			workspaceId: null,
			assigneeUserId: null,
			archived: !labels.includes("INBOX"),
			read: !labels.includes("UNREAD"),
			lastMessageAt: head.at,
			threadId: head.threadId,
			subject: display.subject,
			labelIds: labels.slice(0, MAX_LABELS).sort(),
		},
		bytes,
	};
}

/** Reads each conversation once, however many of its mails are on the page. */
function hits(
	sql: SqlReader,
	box: Mailbox,
	words: readonly string[],
): (found: Position) => Read<MailSearchHit> {
	const placeIn = placeFinder(words);
	const conversations = new Map<string, EmailConversation>();
	return ({ id: messageId }) => {
		const row =
			sql.get<FactsRow & SearchedTexts>(FOUND, [...scope(box), messageId]) ?? unavailable();
		const { conversationId, threadId, internalDate } = metadataOf(row);
		let bytes = 0;
		let known = conversations.get(conversationId);
		if (known === undefined) {
			const { at } =
				sql.get<{ at: number }>(NEWEST_AT, [...scope(box), conversationId]) ?? unavailable();
			const read = conversation(sql, box, { at, id: conversationId, threadId });
			known = EmailConversation.parse(read.row);
			conversations.set(conversationId, known);
			bytes = read.bytes;
		}
		const place = placeIn(row);
		return {
			row: {
				messageId,
				sentAt: internalDate,
				conversation: known,
				place: place && { ...place, untrusted: true },
			},
			bytes,
		};
	};
}

function message(box: Mailbox, { metadata, display, text, bytes }: ListedMessage) {
	const full: EmailMessage = {
		channel: "email",
		id: metadata.messageId,
		accountId: box.accountId,
		conversationId: metadata.conversationId,
		sentAt: metadata.internalDate,
		provenance: readMetadataReceipt(metadata, box.pluginInstanceId) ?? unavailable(),
		providerRef: { messageId: metadata.providerId, threadId: metadata.threadId },
		...display,
		snippet: untrustedText(text, 500),
		labelIds: JSON.parse(metadata.labelJson),
	};
	return { row: fittedLists(full, MAIL_ROW_BYTES), bytes };
}

/** Too large an answer first gets shorter file names, then it withholds the text. */
function body(box: Mailbox, { metadata, mail }: StoredMessage): MessageBody {
	const { attachments } = projectParsedEmailDisplay(mail);
	const full: MessageBody = {
		messageId: metadata.messageId,
		conversationId: metadata.conversationId,
		accountId: box.accountId,
		body: mail.body,
		bodyRefusal: mail.bodyRefusal ?? null,
		attachments: mail.attachments.map(({ filename, size, sha256 }, index) => ({
			filename: filename ?? null,
			mimeType: attachments[index]?.contentType ?? unavailable(),
			size,
			sha256,
		})),
	};
	if (jsonBytes(full) <= INBOX_RESPONSE_BYTES) return full;
	const short: MessageBody = {
		...full,
		attachments: full.attachments.map((file, index) => ({
			...file,
			filename: file.filename === null ? null : (attachments[index]?.filename.text ?? null),
		})),
	};
	if (jsonBytes(short) <= INBOX_RESPONSE_BYTES) return short;
	return {
		...short,
		body: { ...mail.body, text: "", links: [] },
		bodyRefusal: mail.bodyRefusal ?? "OUTPUT_LIMIT",
	};
}

/** The owner's stored mail as DATA; nothing here fetches, parses, marks, organizes or sends. */
export function createNativeMailReads(session: HubSession): NativeMailReads {
	try {
		assertHubSessionAdmission(session);
		const { store, audit, devices } = session;
		const authorizer = new Authorizer(devices);
		assertAuthorizerStore(authorizer, store);
		const database = new WorkDatabase(store);
		const events = new EventLog(database, nativeNow);
		const accounts = new NativeAccounts(database, events, audit, nativeNow);

		function admitted(): void {
			assertHubSessionAdmission(session);
			assertAuthorizerStore(authorizer, store);
		}

		function currentRead(
			sql: SqlReader,
			peer: NativeDevicePeer,
		): ReturnType<Authorizer["requirePeerDevice"]> {
			admitted();
			const grant = apply(requirePeer, authorizer, [sql, peer, "read"]) as ReturnType<
				Authorizer["requirePeerDevice"]
			>;
			apply(assertGrant, authorizer, [sql, grant]);
			if (grant.userId !== grant.ownerUserId) throw new MailReadError("FORBIDDEN");
			admitted();
			return grant;
		}

		/** One snapshot for the right, the account and the mail; the right again before it leaves. */
		function answer<T>(
			peer: NativeDevicePeer,
			work: (sql: SqlTransaction, owner: string, epoch: number) => T,
		): T {
			try {
				admitted();
				// The existing record getter requires a genuine write facade, but runs only reads.
				const snapshot = apply(writeStore, store, [
					(sql: SqlTransaction): { ownerUserId: string; value: T } => {
						const grant = currentRead(sql, peer);
						const value = work(sql, grant.ownerUserId, grant.epoch);
						apply(assertGrant, authorizer, [sql, grant]);
						admitted();
						return { ownerUserId: grant.ownerUserId, value };
					},
				]) as { ownerUserId: string; value: T };
				admitted();
				const value = apply(readStore, store, [
					(sql: SqlReader): T => {
						const grant = currentRead(sql, peer);
						if (grant.ownerUserId !== snapshot.ownerUserId) return unavailable();
						apply(assertGrant, authorizer, [sql, grant]);
						admitted();
						return snapshot.value;
					},
				]) as T;
				admitted();
				return value;
			} catch (error) {
				throw refused(error);
			}
		}

		function account(
			sql: SqlTransaction,
			owner: string,
			accountId: string,
		): AccountRecord | undefined {
			const record = apply(getAccount, accounts, [sql, owner, accountId]) as
				| AccountRecord
				| undefined;
			if (record !== undefined && record.account.userId !== owner) return unavailable();
			return record;
		}

		/** Finds a requested id's row and the mailbox it still belongs to. */
		function located<R extends { readonly accountId: string; readonly generation: number }>(
			sql: SqlTransaction,
			owner: string,
			query: string,
			requested: string,
		): { readonly row: R; readonly box: Mailbox } | undefined {
			const row = hasMail(sql) ? sql.get<R>(query, [requested, owner]) : undefined;
			const record = row === undefined ? undefined : account(sql, owner, row.accountId);
			const box = record === undefined ? undefined : mailbox(sql, record);
			if (row === undefined || box?.generation !== row.generation) return undefined;
			return { row, box };
		}

		const handle: NativeMailReads = {
			pageConversations(peer, accountId, before): ConversationPage | undefined {
				const selected = requestId(accountId);
				const from = position(before);
				return answer(peer, (sql, owner) => {
					const record = account(sql, owner, selected);
					if (record === undefined) return undefined;
					const box = mailbox(sql, record);
					if (box === undefined)
						return Object.freeze({ accountId: selected, conversations: [], nextBefore: null });
					const { rows, nextBefore } = fill(
						sql.all<Thread>(CONVERSATIONS, [...scope(box), from.at, from.id]),
						{ accountId: selected, conversations: [] },
						(head) => conversation(sql, box, head),
					);
					return Object.freeze(
						ConversationPage.parse({ accountId: selected, conversations: rows, nextBefore }),
					);
				});
			},
			pageMessages(peer, conversationId, before): MessagePage | undefined {
				const selected = requestId(conversationId);
				const from = position(before);
				return answer(peer, (sql, owner) => {
					const found = located(
						sql,
						owner,
						"SELECT account_id AS accountId,generation FROM main.content_conversations WHERE id=? AND user_id=?",
						selected,
					);
					if (found === undefined) return undefined;
					const { box } = found;
					const values = [...scope(box), selected];
					if (sql.get(OLDEST, values) === undefined) return undefined;
					const { rows, nextBefore } = fill(
						sql.all<Position>(MESSAGES, [...values, from.at, from.id]),
						{ conversationId: selected, messages: [] },
						(head) => message(box, listed(sql, box, head.id) ?? unavailable()),
					);
					return Object.freeze(
						MessagePage.parse({ conversationId: selected, messages: rows, nextBefore }),
					);
				});
			},
			getMessageBody(peer, messageId): MessageBody | null | undefined {
				const selected = requestId(messageId);
				return answer(peer, (sql, owner) => {
					const found = located(
						sql,
						owner,
						"SELECT account_id AS accountId,generation FROM main.content_messages WHERE id=? AND user_id=?",
						selected,
					);
					if (found === undefined) return undefined;
					const mail = stored(sql, found.box, selected);
					if (mail !== undefined) return Object.freeze(MessageBody.parse(body(found.box, mail)));
					return sql.get(WITHOUT_TEXT, [...scope(found.box), selected]) ? null : undefined;
				});
			},
			searchMail(peer, accountId, query, before): MailSearchPage | undefined {
				const selected = requestId(accountId);
				const from = searchPosition(before);
				const words = searchWords(query);
				if (words === undefined) throw new MailReadError("INVALID_REQUEST");
				return answer(peer, (sql, owner, epoch) => {
					const record = account(sql, owner, selected);
					if (record === undefined) return undefined;
					const box = mailbox(sql, record);
					const nothing = { accountId: selected, hits: [], oldestAt: null, complete: false };
					if (box === undefined) return Object.freeze({ ...nothing, nextBefore: null });
					const seal = mailSearchSeal([epoch, ...scope(box), ...words]);
					if (from.seal !== null && from.seal !== seal) throw new MailReadError("INVALID_REQUEST");
					const start = scopeStart(box);
					const { rows, nextBefore } = fill(
						sql.all<Position>(TYPED_SEARCH, [
							start,
							start,
							typedMatch(start, words),
							box.accountId,
							box.generation,
							box.userId,
							from.at,
							from.at,
							from.id,
							INBOX_PAGE_ITEMS + 1,
						]),
						{ ...nothing, oldestAt: NEWEST.at },
						hits(sql, box, words),
						(head) => `${cursorOf(head)}.${seal}`,
					);
					const oldest = sql.get<{ at: number | null }>(OLDEST_SEARCHED, [start, start]);
					const listing = sql.get<{ done: number }>(LISTED_ONCE, [
						box.accountId,
						box.userId,
						box.generation,
					]);
					return Object.freeze({
						accountId: selected,
						hits: rows,
						nextBefore,
						oldestAt: oldest?.at ?? null,
						complete: listing?.done === 1,
					});
				});
			},
		};
		admitted();
		return Object.freeze(handle);
	} catch (error) {
		throw refused(error);
	}
}
