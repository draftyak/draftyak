import type { ParsedMail } from "@draftyak/content";
import type { SqlTransaction } from "../store/store.ts";
import { withDirection } from "./own-mail.ts";
import {
	fittedLists,
	type ParsedEmailDisplayFields,
	projectParsedEmailDisplay,
	storedEmailDisplay,
} from "./projection.ts";

/** The column's limit, which holds the longest subject and at least one entry of every list. */
const MAX_HEAD_BYTES = 32_768;
const TEXT = `SELECT p.parsed_json AS json,m.account_id AS accountId,m.provider_id AS providerId,
 CASE WHEN json_valid(a.account_json) THEN a.account_json->>'$.address' END AS address
 FROM main.content_parsed_messages p JOIN main.content_messages m ON m.id=p.message_id
 LEFT JOIN main.accounts a ON a.id=m.account_id WHERE p.message_id=?`;

interface TextRow {
	readonly json: string;
	readonly accountId: string;
	readonly providerId: string;
	readonly address: string | null;
}

/** Keeps what the lists show of a message whose text is about to be removed. */
export function keepMessageHead(sql: SqlTransaction, messageId: string): void {
	const row = sql.get<TextRow>(TEXT, [messageId]);
	if (row === undefined) return;
	const { json, accountId, providerId, address } = row;
	let head: string;
	try {
		const parsed = JSON.parse(json) as ParsedMail;
		// Nothing can tell later on that the owner sent it: that takes the text.
		const mail =
			address === null ? parsed : withDirection(sql, { accountId, address }, providerId, parsed);
		head = JSON.stringify(fittedLists(projectParsedEmailDisplay(mail), MAX_HEAD_BYTES));
	} catch {
		// Nothing shows a text that can't be read, and it is removed all the same.
		return;
	}
	sql.run("UPDATE main.content_messages SET head_json=? WHERE id=?", [head, messageId]);
}

export function readMessageHead(json: string): ParsedEmailDisplayFields {
	return storedEmailDisplay(JSON.parse(json));
}
