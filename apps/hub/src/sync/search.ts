import { Buffer } from "node:buffer";
import { OUTSIDE_TRASH_AND_SPAM } from "./listing.ts";

export const MAX_SEARCH_QUERY_BYTES = 1024;
export const MAX_SEARCH_QUERY_SCALARS = 256;
/**
 * The index looks up each part of a word. For a word with several, such as an address, it also
 * compares where they stand, so each of those counts twice.
 */
export const MAX_SEARCH_WORDS = 32;

const SEARCHABLE = /[\p{L}\p{N}]/u;
/** The index splits a text at everything else. */
const PART = /[\p{L}\p{N}\p{Co}](?:[\p{L}\p{N}\p{Co}]|[\u0300-\u0331])*/gu;

/** The words of a query. Undefined for one that has none or too many, or isn't plain text. */
export function searchWords(query: unknown): readonly string[] | undefined {
	if (
		typeof query !== "string" ||
		query.length > MAX_SEARCH_QUERY_SCALARS * 2 ||
		!query.isWellFormed() ||
		[...query].length > MAX_SEARCH_QUERY_SCALARS ||
		Buffer.byteLength(query, "utf8") > MAX_SEARCH_QUERY_BYTES ||
		query.normalize("NFC") !== query ||
		/\p{Cc}/u.test(query)
	)
		return undefined;
	const words = query.split(/\s+/u).filter((word) => SEARCHABLE.test(word));
	const count = words.reduce((sum, word) => {
		const parts = word.match(PART)?.length ?? 0;
		return sum + (parts > 1 ? 2 * parts : parts);
	}, 0);
	return words.length > 0 && count <= MAX_SEARCH_WORDS ? words : undefined;
}

const literal = (value: string): string => `"${value.replaceAll('"', '""')}"`;
/**
 * Every word has to occur. A quoted word is text and never an operator. Without the written AND,
 * FTS5 would skip a word in which it knows no letter.
 */
export function searchMatch(token: string, words: readonly string[]): string {
	return `scope_token : ${literal(token)}
 AND {subject addresses cleaned_body} : (${words.map(literal).join(" AND ")})`;
}

// A parsed row holds a whole mail, and a common word has thousands of hits. So this only reads the
// index of the parsed rows, whose scope token stands for the account, its generation and its owner.
// Without a receipt the hub can't say what delivered a message, so no list shows it either.
export const SEARCH: string = `SELECT m.internal_date AS at,m.id AS id
 FROM main.content_parsed_messages p INDEXED BY content_parsed_search_page
 CROSS JOIN main.content_messages m ON m.id=p.message_id
 WHERE p.scope_token=? AND p.seq IN
 (SELECT rowid FROM main.content_parsed_fts WHERE content_parsed_fts MATCH ?)
 AND m.account_id=? AND m.generation=? AND m.user_id=?
 AND m.received_at IS NOT NULL AND ${OUTSIDE_TRASH_AND_SPAM}
 AND (m.internal_date<? OR (m.internal_date=? AND m.id<?))
 ORDER BY m.internal_date DESC,m.id DESC LIMIT ?`;
