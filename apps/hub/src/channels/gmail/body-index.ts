import { types } from "node:util";
import { fields, id, integer } from "../../jobs/values.ts";
import type { SqlTransaction } from "../../store/store.ts";

export const GMAIL_BODY_PAGE = 100;

export interface GmailMailbox {
	readonly accountId: string;
	readonly userId: string;
}
export interface StoredGmailBody {
	readonly messageId: string;
	/** The raw object that holds the message. A draft's attachment is a raw object too, never a body. */
	readonly rawRef: string;
	readonly lastUsedAt: number;
}
/** What the component that stores and serves bodies knows about them, read in the caller's transaction. */
export interface GmailBodyIndex {
	/** Up to `limit` stored bodies of the account, in message id order, starting after `afterId`. */
	page(
		sql: SqlTransaction,
		mailbox: GmailMailbox,
		afterId: string | null,
		limit: number,
	): readonly StoredGmailBody[];
}

/** One checked page of the index. The position has to move on, or a caller would never end. */
export function gmailBodyPage(
	sql: SqlTransaction,
	mailbox: GmailMailbox,
	bodies: GmailBodyIndex,
	afterId: string | null,
): readonly StoredGmailBody[] {
	const raw: unknown = bodies.page(sql, mailbox, afterId, GMAIL_BODY_PAGE);
	if (types.isProxy(raw) || !Array.isArray(raw) || raw.length > GMAIL_BODY_PAGE)
		throw new TypeError("Gmail body index page is invalid");
	let last = afterId ?? "";
	return raw.map((entry: unknown) => {
		const row = fields(entry, ["messageId", "rawRef", "lastUsedAt"]),
			messageId = id(row.messageId);
		if (messageId <= last) throw new TypeError("Gmail body index page is out of order");
		last = messageId;
		return { messageId, rawRef: id(row.rawRef), lastUsedAt: integer(row.lastUsedAt) };
	});
}
