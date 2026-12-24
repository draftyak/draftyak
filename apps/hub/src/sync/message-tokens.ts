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
const digest = (token: string): string => createHash("sha256").update(token).digest("hex");

/** Each address, without its case and the punctuation around it, and each number of 6 or more digits. */
function tokensOf(text: string): readonly string[] {
	const visible = visibleText(text);
	const found = [
		...[...crossThreadTokens(visible)].filter((token) => !token.includes("@")),
		...addressesIn(visible).map(({ plain }) => (normalizeAddress(plain) ?? plain).toLowerCase()),
	];
	return [
		...new Set(
			found.map((token) => (token.length > MAX_TOKEN ? `sha256:${digest(token)}` : token)),
		),
	];
}

/** Belongs in the transaction that stores the message's cleaned text, or removes a chat message's. */
export function storeMessageTokens(
	sql: SqlTransaction,
	kind: Kind,
	messageId: string,
	text: string,
): void {
	const { tokens } = RECEIVED[kind];
	sql.run(`DELETE FROM main.${tokens} WHERE message_id=?`, [messageId]);
	sql.run(
		`INSERT INTO main.${tokens}(message_id,token) SELECT ?,found.value FROM json_each(?) AS found`,
		[messageId, JSON.stringify(tokensOf(text))],
	);
}

const lookup = ({ tokens, messages, threads, thread }: Received): string =>
	`SELECT 1 FROM json_each(?) AS found
 CROSS JOIN main.${tokens} AS t ON t.token=found.value
 CROSS JOIN main.${messages} AS m ON m.id=t.message_id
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
	const searched = JSON.stringify([UNKNOWN, ...found]);
	return Object.values(RECEIVED).some(
		(kind) => sql.get(lookup(kind), [searched, conversationId, accountId]) !== undefined,
	);
}
