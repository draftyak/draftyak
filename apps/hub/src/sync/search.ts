import { Buffer } from "node:buffer";
import type { AccountMode } from "@draftyak/protocol/entities/common";
import { OUTSIDE_TRASH_AND_SPAM } from "./listing.ts";

export const MAX_SEARCH_QUERY_BYTES = 1024;
export const MAX_SEARCH_QUERY_SCALARS = 256;
/**
 * The index looks up each part of a word. For a word with several, such as an address, it also
 * compares where they stand, so each of those counts twice.
 */
export const MAX_SEARCH_WORDS = 32;

const SEARCHABLE = /[\p{L}\p{N}]/u;
/** What the index reads as part of a word, and the marks that it drops from one. It splits at all else. */
export const LETTER: string = String.raw`\p{L}\p{N}\p{Co}`;
export const MARK: string = String.raw`\u0300-\u0331`;
const PART = new RegExp(`[${LETTER}][${LETTER}${MARK}]*`, "gu");
// These are written without a space between two words, so even one character says enough.
const UNSPACED =
	/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;

export const partsOf = (word: string): readonly string[] => word.match(PART) ?? [];

/**
 * True for a word that may still be typed on. One or two letters begin too many words for that,
 * and a sign at the end closes a word.
 */
export function isBeginning(word: string): boolean {
	const part = partsOf(word).at(-1);
	return part !== undefined && word.endsWith(part) && ([...part].length > 2 || UNSPACED.test(part));
}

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
		const parts = partsOf(word).length;
		return sum + (parts > 1 ? 2 * parts : parts);
	}, 0);
	return words.length > 0 && count <= MAX_SEARCH_WORDS ? words : undefined;
}

export interface SearchScope {
	readonly userId: string;
	readonly accountId: string;
	readonly generation: number;
	readonly pluginInstanceId: string;
	readonly mode: AccountMode;
}
/** The scope tokens of an account's parsed rows begin with this. A digest of its record follows. */
export function scopeStart(scope: SearchScope): string {
	const hex = (value: string): string => Buffer.from(value, "utf8").toString("hex");
	return `dyparsedv1z${[
		hex(scope.userId),
		hex(scope.accountId),
		String(scope.generation),
		hex(scope.pluginInstanceId),
		hex(scope.mode),
	].join("z")}z`;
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
/** Finds what the owner is typing: the last word may go on, and the scope takes in all its rows. */
export function typedMatch(start: string, words: readonly string[]): string {
	const open = isBeginning(words.at(-1) ?? "") ? " *" : "";
	return `scope_token : ${literal(start)} *
 AND {subject addresses cleaned_body} : (${words.map(literal).join(" AND ")}${open})`;
}

// A parsed row holds a whole mail, and a common word has thousands of hits. So this only reads the
// index of the parsed rows, whose scope token stands for the account, its generation and its owner.
// Without a receipt the hub can't say what delivered a message, so no list shows it either.
const searched = (scope: string): string => `SELECT m.internal_date AS at,m.id AS id
 FROM main.content_parsed_messages p INDEXED BY content_parsed_search_page
 CROSS JOIN main.content_messages m ON m.id=p.message_id
 WHERE ${scope} AND p.seq IN
 (SELECT rowid FROM main.content_parsed_fts WHERE content_parsed_fts MATCH ?)
 AND m.account_id=? AND m.generation=? AND m.user_id=?
 AND m.received_at IS NOT NULL AND ${OUTSIDE_TRASH_AND_SPAM}
 AND (m.internal_date<? OR (m.internal_date=? AND m.id<?))
 ORDER BY m.internal_date DESC,m.id DESC LIMIT ?`;
export const SEARCH: string = searched("p.scope_token=?");
const IN_SCOPE = "p.scope_token>=? AND p.scope_token<?||'{'";
/** Takes the start of the scope tokens twice where the other takes one token. */
export const TYPED_SEARCH: string = searched(IN_SCOPE);
/** The oldest mail that a search looks at. */
export const OLDEST_SEARCHED: string = `SELECT min(m.internal_date) AS at
 FROM main.content_parsed_messages p INDEXED BY content_parsed_search_page
 CROSS JOIN main.content_messages m ON m.id=p.message_id WHERE ${IN_SCOPE}`;
