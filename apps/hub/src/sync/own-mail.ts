import type { ParsedMail } from "@draftyak/content";
import { normalizeAddress } from "@draftyak/content/mail-parser";
import { isMessageId } from "@draftyak/mime";
import type { BlobRef } from "@draftyak/protocol/normalized-change";
import type { SqlReader, SqlTransaction } from "../store/store.ts";

/**
 * SQL on a message row `m`: no evidence says that the account sent it, so it counts as somebody
 * else's. Its labels are only what a plugin reported, and any sender can write its From line.
 */
export const RECEIVED = `m.direction='inbound' AND NOT EXISTS (SELECT 1 FROM main.content_own_mail o
 WHERE o.account_id=m.account_id AND o.provider_id=m.provider_id)`;

const EVIDENCE = `SELECT kind,proof,message_id AS messageId FROM main.content_own_mail
 WHERE account_id=? AND provider_id=?`;
// An account whose data is being removed gets no new rows.
const SAVE_SEND = `INSERT INTO main.content_own_mail(account_id,provider_id,kind,proof,message_id)
 SELECT id,?,'verified-send',?,? FROM main.accounts
 WHERE id=? AND account_json->>'$.status'<>'disconnecting'
 ON CONFLICT(account_id,provider_id) DO UPDATE
 SET kind=excluded.kind,proof=excluded.proof,message_id=excluded.message_id
 WHERE content_own_mail.kind='provider-sent'`;
// The provider files this very mail as sent, and these are the bytes that it gave for it. What the
// hub knows from its own send stays, as only that says which send it was.
const SAVE_SENT = `INSERT INTO main.content_own_mail(account_id,provider_id,kind,proof,message_id)
 SELECT account_id,sent_id,'provider-sent',sha256,? FROM main.rawcontent_objects
 WHERE id=? AND account_id=? AND sent_id=? AND state='committed' AND sha256=?
 ON CONFLICT(account_id,provider_id) DO UPDATE SET proof=excluded.proof,message_id=excluded.message_id
 WHERE content_own_mail.kind='provider-sent' AND content_own_mail.proof<>excluded.proof`;
const PROVIDER_SENT = `SELECT 1 FROM main.content_own_mail
 WHERE account_id=? AND provider_id=? AND kind='provider-sent'`;
// Another generation of the account can still have the mail.
const FORGET = `DELETE FROM main.content_own_mail
 WHERE account_id=? AND provider_id=? AND kind='provider-sent' AND NOT EXISTS
 (SELECT 1 FROM main.content_checkpoints g JOIN main.content_messages m
  ON m.account_id=g.account_id AND m.generation=g.generation
  WHERE g.account_id=content_own_mail.account_id AND m.provider_id=content_own_mail.provider_id)`;

interface Evidence {
	readonly kind: "verified-send" | "provider-sent";
	readonly proof: string;
	readonly messageId: string | null;
}
export interface VerifiedSend {
	readonly accountId: string;
	readonly attemptId: string;
	/** The provider's id of the sent mail. */
	readonly providerId: string;
	/** Its Message-ID header as the provider kept it. */
	readonly messageIdHeader: string;
}
export interface StoredMail {
	readonly providerId: string;
	/** The stored bytes that it was parsed from. */
	readonly raw: BlobRef;
	readonly mail: ParsedMail;
}
export interface OwnMailbox {
	readonly accountId: string;
	readonly address: string;
}

/** The usable ids in a header, without the comments that may stand between them. */
export const messageIds = (header = ""): readonly string[] =>
	header
		.replace(/\([^()]*\)/g, " ")
		.match(/<[^<>\s]+>/g)
		?.filter(isMessageId) ?? [];

function onlyMessageId(header: string | undefined): string | null {
	const [first, ...more] = messageIds(header);
	return first === undefined || more.length > 0 ? null : first;
}

/** Whether a sender is the account itself. A mail can spell its address in other cases. */
export const isOwnAddress = (sender: string, address: string): boolean =>
	sender.toLowerCase() === normalizeAddress(address)?.toLowerCase();

function isFrom(mail: ParsedMail, address: string): boolean {
	const [from, ...more] = mail.from;
	return (
		from !== undefined &&
		more.length === 0 &&
		mail.auth.reason !== "ambiguous-from" &&
		isOwnAddress(from.address, address)
	);
}

/** Whether the evidence is about these very bytes, or about a sent mail with this Message-ID. */
const fits = ({ kind, proof, messageId }: Evidence, mail: ParsedMail): boolean =>
	kind === "provider-sent"
		? proof === mail.rawSha256
		: messageId !== null && messageId === onlyMessageId(mail.messageId);

/** A stored parse always says that its mail was received. This gives it the direction it has now. */
export function withDirection(
	sql: SqlReader,
	{ accountId, address }: OwnMailbox,
	providerId: string,
	mail: ParsedMail,
): ParsedMail {
	const evidence = sql.get<Evidence>(EVIDENCE, [accountId, providerId]);
	return evidence !== undefined && fits(evidence, mail) && isFrom(mail, address)
		? { ...mail, direction: "outbound" }
		: mail;
}

/** Belongs in the write that stores the send's outcome. Returns whether the hub learned it now. */
export function saveVerifiedSend(tx: SqlTransaction, send: VerifiedSend): boolean {
	const { accountId, attemptId, providerId, messageIdHeader } = send;
	return (
		tx.run(SAVE_SEND, [providerId, attemptId, onlyMessageId(messageIdHeader), accountId])
			.changes === 1
	);
}

/**
 * Belongs in the write that stores the parsed mail, also one that was sent from another client.
 * Returns whether the hub learned it now. A mail sent under another address counts as received.
 */
export function saveProviderSent(
	tx: SqlTransaction,
	{ accountId, address }: OwnMailbox,
	{ providerId, raw, mail }: StoredMail,
): boolean {
	return (
		isFrom(mail, address) &&
		tx.run(SAVE_SENT, [
			onlyMessageId(mail.messageId),
			raw.ref,
			accountId,
			providerId,
			mail.rawSha256,
		]).changes === 1
	);
}

/** Whether it's the provider that says so, and not the receipt of the hub's own send. */
export function isProviderSent(sql: SqlReader, accountId: string, providerId: string): boolean {
	return sql.get(PROVIDER_SENT, [accountId, providerId]) !== undefined;
}

/** Once the provider has deleted the mail. What the hub sent itself stays, as its receipt does. */
export function forgetOwnMail(tx: SqlTransaction, accountId: string, providerId: string): void {
	tx.run(FORGET, [accountId, providerId]);
}

/** Removes one bounded batch of an account's rows. */
export function purgeOwnMail(
	tx: SqlTransaction,
	accountId: string,
	limit: number,
): { readonly deleted: number; readonly more: boolean } {
	const { changes } = tx.run(
		`DELETE FROM main.content_own_mail WHERE account_id=? AND provider_id IN
 (SELECT provider_id FROM main.content_own_mail WHERE account_id=? ORDER BY provider_id LIMIT ?)`,
		[accountId, accountId, limit],
	);
	return {
		deleted: changes,
		more:
			tx.get("SELECT 1 FROM main.content_own_mail WHERE account_id=? LIMIT 1", [accountId]) !==
			undefined,
	};
}
