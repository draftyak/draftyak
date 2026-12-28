import type { ParsedMail } from "@draftyak/content";
import type { SqlTransaction } from "../store/store.ts";
import {
	fittedLists,
	type ParsedEmailDisplayFields,
	projectParsedEmailDisplay,
	storedEmailDisplay,
} from "./projection.ts";

/** The column's limit, which holds the longest subject and at least one entry of every list. */
const MAX_HEAD_BYTES = 32_768;

/** Keeps what the lists show of a message whose text is about to be removed. */
export function keepMessageHead(sql: SqlTransaction, messageId: string): void {
	const row = sql.get<{ json: string }>(
		"SELECT parsed_json AS json FROM main.content_parsed_messages WHERE message_id=?",
		[messageId],
	);
	if (row === undefined) return;
	let head: string;
	try {
		const mail = JSON.parse(row.json) as ParsedMail;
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
