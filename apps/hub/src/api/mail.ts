import { createHash } from "node:crypto";
import type { ParsedMail } from "@draftyak/content";
import type { AccountMode } from "@draftyak/protocol/entities/common";
import { MAX_EMAIL_LIST_ITEMS } from "@draftyak/protocol/entities/common";
import type { EmailConversation } from "@draftyak/protocol/entities/conversation";
import type { EmailMessage } from "@draftyak/protocol/entities/message";
import {
	ConversationPage,
	INBOX_PAGE_ITEMS,
	INBOX_RESPONSE_BYTES,
	MessageBody,
	MessagePage,
} from "@draftyak/protocol/inbox-api";
import type { BlobRef } from "@draftyak/protocol/normalized-change";
import { type AccountRecord, NativeAccounts } from "../accounts/records.ts";
import { Authorizer, assertAuthorizerStore } from "../authz/authorizer.ts";
import { deviceApiError } from "../authz/errors.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { EventLog } from "../events/log.ts";
import { DeviceRegistry } from "../identity/devices.ts";
import { WorkDatabase } from "../jobs/database.ts";
import { id } from "../jobs/values.ts";
import { assertHubSessionAdmission, type HubSession } from "../lifecycle/session.ts";
import { HubStore, type SqlReader, type SqlTransaction } from "../store/store.ts";
import type { MetadataAccountRef } from "../sync/account-ref.ts";
import {
	cursorOf,
	NEWEST,
	OUTSIDE_TRASH_AND_SPAM,
	type Position,
	positionOf,
} from "../sync/listing.ts";
import { projectParsedEmailDisplay, untrustedText } from "../sync/projection.ts";
import {
	type MetadataDigestRow,
	messageMetadataDigest,
	readMetadataReceipt,
} from "../sync/receipt.ts";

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

/** A listed attachment and the stored mail that it is taken from. For the hub itself, never for a page. */
export interface MailAttachmentSource {
	readonly messageId: string;
	readonly sha256: string;
	readonly size: number;
	readonly account: MetadataAccountRef;
	readonly raw: BlobRef;
	readonly rawSha256: string;
	readonly rawBytes: number;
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
	getMessageBody(peer: NativeDevicePeer, messageId: string): MessageBody | undefined;
	/** Only for a hash that `getMessageBody` lists with the message. */
	getAttachmentSource(
		peer: NativeDevicePeer,
		messageId: string,
		sha256: string,
	): MailAttachmentSource | undefined;
	/** Whether the hub still has this very mail of this very account. It asks for nobody's right. */
	holdsSource(source: MailAttachmentSource): boolean;
}

interface Thread extends Position {
	readonly threadId: string;
}
/** The account's current record; a stored row that differs in any of it is never shown. */
interface Mailbox {
	readonly accountId: string;
	readonly generation: number;
	readonly userId: string;
	readonly pluginInstanceId: string;
	readonly mode: AccountMode;
}
interface MessageRow extends MetadataDigestRow {
	readonly parsedProviderId: string;
	readonly parsedThreadId: string;
	readonly metadataDigest: string;
	readonly digestLabels: string | null;
	readonly rawRef: string;
	readonly rawSha256: string;
	readonly rawBytes: number;
	readonly parsedDigest: string;
	readonly json: string;
}
interface StoredMessage {
	readonly metadata: MetadataDigestRow;
	readonly mail: ParsedMail;
	readonly raw: Pick<MailAttachmentSource, "raw" | "rawSha256" | "rawBytes">;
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
const registryState = DeviceRegistry.prototype.state;
const nativeNow = Date.now;

const MAX_LABELS = 256;
const LISTS = ["from", "replyTo", "to", "cc", "bcc", "attachments"] as const;

const PARSED = `main.content_parsed_messages p JOIN main.content_messages m
 ON m.id=p.message_id AND m.account_id=p.account_id AND m.generation=p.generation AND m.user_id=p.user_id`;
// Without a receipt the hub can't say what delivered a message, so it isn't shown.
const SHOWN = `p.account_id=? AND p.generation=? AND p.user_id=? AND p.plugin_instance_id=? AND p.mode=?
 AND m.received_at IS NOT NULL`;
// A message that the lists leave out can still be read by its id.
const LISTED = `${SHOWN} AND ${OUTSIDE_TRASH_AND_SPAM}`;
const IN_THREAD = `${LISTED} AND p.thread_id=? AND m.conversation_id=?`;
const CONVERSATIONS = `SELECT at,id,threadId FROM (
 SELECT max(m.internal_date) AS at,m.conversation_id AS id,p.thread_id AS threadId
 FROM ${PARSED} WHERE ${LISTED} GROUP BY p.thread_id,m.conversation_id)
 WHERE at<? OR (at=? AND id<?) ORDER BY at DESC,id DESC LIMIT ${INBOX_PAGE_ITEMS + 1}`;
const MESSAGES = `SELECT m.internal_date AS at,m.id AS id FROM ${PARSED} WHERE ${IN_THREAD}
 AND (m.internal_date<? OR (m.internal_date=? AND m.id<?))
 ORDER BY m.internal_date DESC,m.id DESC LIMIT ${INBOX_PAGE_ITEMS + 1}`;
const OLDEST = `SELECT m.id AS id FROM ${PARSED} WHERE ${IN_THREAD}
 ORDER BY m.internal_date,m.id LIMIT 1`;
// INBOX and UNREAD come first, so that the limit can't hide them.
const LABELS = `SELECT l.value AS label FROM ${PARSED} JOIN json_each(m.label_json) l
 WHERE ${IN_THREAD} GROUP BY l.value
 ORDER BY l.value IN ('INBOX','UNREAD') DESC,l.value LIMIT ${MAX_LABELS + 2}`;
const OWN_MESSAGE =
	"SELECT account_id AS accountId,generation FROM main.content_messages WHERE id=? AND user_id=?";
// The first nine columns have the names and the order that the metadata digest was made with.
const MESSAGE = `SELECT m.id AS messageId,m.provider_id AS providerId,c.provider_id AS threadId,
 m.conversation_id AS conversationId,m.internal_date AS internalDate,m.label_json AS labelJson,
 m.size_bytes AS sizeBytes,m.ingress_source_id AS ingressSourceId,m.received_at AS receivedAt,
 p.provider_id AS parsedProviderId,p.thread_id AS parsedThreadId,p.metadata_digest AS metadataDigest,
 p.digest_labels AS digestLabels,p.raw_ref AS rawRef,p.raw_sha256 AS rawSha256,p.raw_bytes AS rawBytes,
 p.parsed_digest AS parsedDigest,p.parsed_json AS json
 FROM ${PARSED} JOIN main.content_conversations c
 ON c.id=m.conversation_id AND c.account_id=m.account_id AND c.generation=m.generation AND c.user_id=m.user_id
 WHERE ${SHOWN} AND p.message_id=?`;

// Every change of an account's record starts its next generation, also the one that removes it.
const HELD = `SELECT 1 FROM main.content_messages m JOIN main.accounts a
 ON a.id=m.account_id AND a.generation=m.generation AND a.user_id=m.user_id
 WHERE m.id=? AND m.raw_ref=? AND m.account_id=? AND m.generation=? AND a.account_json IS NOT NULL`;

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

/** Undefined for an account whose data is being deleted: none of it is shown any more. */
function mailbox({ account, generation }: AccountRecord): Mailbox | undefined {
	if (account.channel !== "email") return unavailable();
	const { status, deletionDeadline } = account;
	if (status === "disconnecting") return undefined;
	if (deletionDeadline !== null && deletionDeadline <= nativeNow()) return undefined;
	return {
		accountId: account.id,
		generation,
		userId: account.userId,
		pluginInstanceId: account.pluginInstanceId,
		mode: account.mode,
	};
}

/** The digests bind the parsed content to this message as it is stored now. */
function stored(sql: SqlReader, box: Mailbox, messageId: string): StoredMessage | undefined {
	const row = sql.get<MessageRow>(MESSAGE, [...scope(box), messageId]);
	if (row === undefined) return undefined;
	const {
		parsedProviderId,
		parsedThreadId,
		metadataDigest,
		digestLabels,
		rawRef,
		rawSha256,
		rawBytes,
		parsedDigest,
		json,
		...metadata
	} = row;
	if (
		parsedProviderId !== metadata.providerId ||
		parsedThreadId !== metadata.threadId ||
		metadataDigest !== messageMetadataDigest(metadata, digestLabels) ||
		parsedDigest !== createHash("sha256").update(json).digest("hex")
	)
		return unavailable();
	const mail = JSON.parse(json) as ParsedMail;
	if (mail.rawSha256 !== rawSha256) return unavailable();
	return {
		metadata,
		mail,
		raw: { raw: { ref: rawRef }, rawSha256, rawBytes },
		bytes: Buffer.byteLength(json, "utf8"),
	};
}

/** Rows until the page, the answer or the work is full; one row always fits. */
function fill<H extends Position, T>(
	heads: readonly H[],
	envelope: object,
	read: (head: H) => Read<T>,
): { readonly rows: readonly T[]; readonly nextBefore: string | null } {
	const rows: T[] = [];
	let decoded = 0;
	let size = jsonBytes({ ...envelope, nextBefore: cursorOf({ ...NEWEST, id: "0".repeat(26) }) });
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
		nextBefore: last !== undefined && heads.length > rows.length ? cursorOf(last) : null,
	};
}

function conversation(sql: SqlReader, box: Mailbox, head: Thread): Read<EmailConversation> {
	const thread = [...scope(box), head.threadId, head.id];
	const oldest = sql.get<{ id: string }>(OLDEST, thread) ?? unavailable();
	const { mail, bytes } = stored(sql, box, oldest.id) ?? unavailable();
	const labels = sql.all<{ label: string }>(LABELS, thread).map(({ label }) => label);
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
			subject: projectParsedEmailDisplay(mail).subject,
			labelIds: labels.slice(0, MAX_LABELS).sort(),
		},
		bytes,
	};
}

/** The contract lets a smaller budget keep fewer items, as long as the row says so. */
function fitted(full: EmailMessage): EmailMessage {
	let row = full;
	let keep = MAX_EMAIL_LIST_ITEMS;
	while (keep > 0 && jsonBytes(row) > MAIL_ROW_BYTES) {
		keep = Math.floor(keep / 2);
		const cut = LISTS.filter((list) => full[list].length > keep).flatMap((list) => [
			[list, full[list].slice(0, keep)],
			[`${list}Truncated`, true],
		]);
		row = { ...full, ...Object.fromEntries(cut) };
	}
	return row;
}

function message(box: Mailbox, { metadata, mail, bytes }: StoredMessage): Read<EmailMessage> {
	return {
		row: fitted({
			channel: "email",
			id: metadata.messageId,
			accountId: box.accountId,
			conversationId: metadata.conversationId,
			sentAt: metadata.internalDate,
			provenance: readMetadataReceipt(metadata, box.pluginInstanceId) ?? unavailable(),
			providerRef: { messageId: metadata.providerId, threadId: metadata.threadId },
			...projectParsedEmailDisplay(mail),
			snippet: untrustedText(mail.body.text, 500),
			labelIds: JSON.parse(metadata.labelJson),
		}),
		bytes,
	};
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
		function answer<T>(peer: NativeDevicePeer, work: (sql: SqlTransaction, owner: string) => T): T {
			try {
				admitted();
				// The existing record getter requires a genuine write facade, but runs only reads.
				const snapshot = apply(writeStore, store, [
					(sql: SqlTransaction): { ownerUserId: string; value: T } => {
						const grant = currentRead(sql, peer);
						const value = work(sql, grant.ownerUserId);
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
			const box = record === undefined ? undefined : mailbox(record);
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
					const box = mailbox(record);
					if (box === undefined || !hasMail(sql))
						return Object.freeze({ accountId: selected, conversations: [], nextBefore: null });
					const { rows, nextBefore } = fill(
						sql.all<Thread>(CONVERSATIONS, [...scope(box), from.at, from.at, from.id]),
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
					const found = located<{ accountId: string; generation: number; threadId: string }>(
						sql,
						owner,
						"SELECT account_id AS accountId,generation,provider_id AS threadId FROM main.content_conversations WHERE id=? AND user_id=?",
						selected,
					);
					if (found === undefined) return undefined;
					const { row, box } = found;
					const thread = [...scope(box), row.threadId, selected];
					if (sql.get(OLDEST, thread) === undefined) return undefined;
					const { rows, nextBefore } = fill(
						sql.all<Position>(MESSAGES, [...thread, from.at, from.at, from.id]),
						{ conversationId: selected, messages: [] },
						(head) => message(box, stored(sql, box, head.id) ?? unavailable()),
					);
					return Object.freeze(
						MessagePage.parse({ conversationId: selected, messages: rows, nextBefore }),
					);
				});
			},
			getMessageBody(peer, messageId): MessageBody | undefined {
				const selected = requestId(messageId);
				return answer(peer, (sql, owner) => {
					const found = located(sql, owner, OWN_MESSAGE, selected);
					const mail = found && stored(sql, found.box, selected);
					return mail && Object.freeze(MessageBody.parse(body(found.box, mail)));
				});
			},
			getAttachmentSource(peer, messageId, sha256): MailAttachmentSource | undefined {
				const selected = requestId(messageId);
				return answer(peer, (sql, owner) => {
					const found = located(sql, owner, OWN_MESSAGE, selected);
					const message = found && stored(sql, found.box, selected);
					const file = message?.mail.attachments.find((listed) => listed.sha256 === sha256);
					if (found === undefined || message === undefined || file === undefined) return undefined;
					const { accountId, generation, pluginInstanceId, mode } = found.box;
					const ownerEpoch = apply(registryState, devices, [sql]).epoch;
					return Object.freeze({
						messageId: selected,
						sha256,
						size: file.size,
						account: { accountId, generation, pluginInstanceId, ownerEpoch, mode },
						...message.raw,
					});
				});
			},
			holdsSource({ messageId, raw, account }): boolean {
				try {
					admitted();
					return apply(readStore, store, [
						(sql: SqlReader): boolean =>
							sql.get(HELD, [messageId, raw.ref, account.accountId, account.generation]) !==
							undefined,
					]) as boolean;
				} catch {
					return false;
				}
			},
		};
		admitted();
		return Object.freeze(handle);
	} catch (error) {
		throw refused(error);
	}
}
