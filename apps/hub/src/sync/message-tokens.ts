import { createHash } from "node:crypto";
import { addressesIn } from "@draftyak/content/addresses";
import { crossThreadTokens } from "@draftyak/content/cross-thread-flags";
import { visibleText } from "@draftyak/content/hygiene";
import { normalizeAddress } from "@draftyak/content/mail-parser";
import type { Draft } from "@draftyak/protocol/entities/draft";
import type { SqlReader, SqlTransaction } from "../store/store.ts";

interface Received {
	readonly tokens: string;
	readonly messages: string;
	readonly threads: string;
	/** What stays of a thread when its account changes and the hub stores it again under a new id. */
	readonly thread: readonly string[];
}
type Kind = "mail" | "chat";
const RECEIVED: Readonly<Record<Kind, Received>> = {
	mail: {
		tokens: "content_message_tokens",
		messages: "content_messages",
		threads: "content_conversations",
		thread: ["account_id", "provider_id"],
	},
	chat: {
		tokens: "chatcontent_message_tokens",
		messages: "chatcontent_messages",
		threads: "chatcontent_threads",
		thread: ["account_id", "channel_id", "thread_ts"],
	},
};

/** The migrations gave it to every message stored before them: its text may hold any token. */
const UNKNOWN = "?";
const MAX_TOKEN = 320;
/** A message with more tokens lists them in this many rows, so that no message slows a page down. */
const MAX_ROWS = 64;
/** A token, or the key of a row that lists several of them in `held`. */
export type TokenRow = readonly [token: string, held: string | null];

const digest = (token: string): string => createHash("sha256").update(token).digest("hex");
const listed = (tokens: readonly string[]): string => `\n${tokens.join("\n")}\n`;
/** Which rows a token can be in, besides one of its own. */
const listOf = (token: string): string =>
	`#${Number.parseInt(digest(token).slice(0, 8), 16) % MAX_ROWS}`;

// Card and account numbers are often written in groups of four digits.
const GROUPED =
	/(?<!\p{Nd})(?:\p{Nd}{1,3}[\p{Zs}-])?\p{Nd}{4}(?:[\p{Zs}-]\p{Nd}{4}){2,}(?:[\p{Zs}-]\p{Nd}{1,3})?(?!\p{Nd})/gu;
const YEARS = /^(?:(?:19|20)\d\d)+$/;
/** What such a row says as one number, and what each four groups in it say. */
function groupedNumbers(text: string): readonly string[] {
	return (text.match(GROUPED) ?? [])
		.flatMap((row) => {
			const groups = row.split(/\P{Nd}/u);
			const fours = groups.filter((group) => [...group].length === 4);
			const cards = fours.slice(3).map((_, index) => fours.slice(index, index + 4).join(""));
			return [groups.join(""), ...cards];
		})
		.filter((digits) => [...digits].length >= 13 && !YEARS.test(digits));
}

/**
 * Each address, without its case and the punctuation around it, each number of 6 or more digits,
 * and each longer one that is written in groups of four.
 */
function tokensOf(text: string): readonly string[] {
	const visible = visibleText(text);
	const found = [
		...[...crossThreadTokens(visible)].filter((token) => !token.includes("@")),
		...groupedNumbers(visible),
		...addressesIn(visible).map(({ plain }) => (normalizeAddress(plain) ?? plain).toLowerCase()),
	];
	return [
		...new Set(
			found.map((token) => (token.length > MAX_TOKEN ? `sha256:${digest(token)}` : token)),
		),
	];
}

/** The rows for a message's cleaned text. It takes a while for a long one, so work it out first. */
export function tokenRows(text: string): readonly TokenRow[] {
	const tokens = tokensOf(text);
	return tokens.length <= MAX_ROWS
		? tokens.map((token) => [token, null])
		: [...Map.groupBy(tokens, listOf)].map(([list, held]) => [list, listed(held)]);
}

/** Belongs in the transaction that stores the message's text, or removes a chat message's. */
export function storeMessageTokens(
	sql: SqlTransaction,
	kind: Kind,
	messageId: string,
	rows: readonly TokenRow[],
): void {
	const { tokens } = RECEIVED[kind];
	sql.run(`DELETE FROM main.${tokens} WHERE message_id=?`, [messageId]);
	sql.run(
		`INSERT INTO main.${tokens}(token,message_id,held)
 SELECT row.value->>0,?,row.value->>1 FROM json_each(?) AS row`,
		[messageId, JSON.stringify(rows)],
	);
}

const elsewhere = ({ messages, threads, thread }: Received, source: string, id: string): string =>
	`SELECT 1 FROM json_each(?) AS found ${source}
 CROSS JOIN main.${messages} AS m ON m.id=${id}
 CROSS JOIN main.${threads} AS c ON c.id=m.conversation_id
 LEFT JOIN main.${threads} AS own ON own.id=?
 LEFT JOIN main.accounts AS a ON a.id=?
 WHERE (a.id IS NULL OR a.user_id=m.user_id)
 AND (own.id IS NULL OR ${thread.map((column) => `c.${column}<>own.${column}`).join(" OR ")}) LIMIT 1`;

/**
 * Whether a message in another conversation of the draft's user holds an address or a long number of
 * this text. Only a message's cleaned text counts, up to 40,000 characters: not its sender, its
 * subject or its links, which are stored as hosts only. A mail counts once the hub has read it;
 * before that, nothing in the hub can take anything from it.
 */
export function heldElsewhere(
	sql: SqlReader,
	{ accountId, conversationId }: Pick<Draft, "accountId" | "conversationId">,
	text: string,
): boolean {
	const found = tokensOf(text);
	if (found.length === 0) return false;
	const lists = Map.groupBy(found, listOf);
	return Object.values(RECEIVED).some((kind) => {
		const any = (query: string, values: readonly string[]): boolean =>
			sql.get(query, [JSON.stringify(values), conversationId, accountId]) !== undefined;
		const own = `CROSS JOIN main.${kind.tokens} AS t ON t.token=found.value`;
		if (any(elsewhere(kind, own, "t.message_id"), [UNKNOWN, ...found])) return true;
		for (const [list, tokens] of lists) {
			const wanted = tokens.map((token) => listed([token]));
			const holding = sql
				.all<{ id: string; held: string }>(
					`SELECT message_id AS id,held FROM main.${kind.tokens} WHERE token=?`,
					[list],
				)
				.filter(({ held }) => wanted.some((token) => held.includes(token)));
			if (
				holding.length > 0 &&
				any(
					elsewhere(kind, "", "found.value"),
					holding.map(({ id }) => id),
				)
			)
				return true;
		}
		return false;
	});
}
