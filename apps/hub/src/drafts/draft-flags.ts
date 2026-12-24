import type { ParsedMail } from "@draftyak/content";
import { classifyBodyLinkAndInvisibleFlags } from "@draftyak/content/body-flags";
import {
	classifySuppliedCrossThreadEmailAndNumberFlags,
	crossThreadTokens,
} from "@draftyak/content/cross-thread-flags";
import { classifyInstructionSignalFlags } from "@draftyak/content/instruction-signal-flags";
import { classifyMailAuthenticationFlags } from "@draftyak/content/mail-auth-flags";
import { classifyEmailReplyRedirectFlags } from "@draftyak/content/mail-flags";
import { classifySlackMassMentionTokenFlags } from "@draftyak/content/mass-mention-flags";
import { classifyEmailNewRecipientFlags } from "@draftyak/content/recipient-flags";
import { classifySecretPatternFlags } from "@draftyak/content/secret-pattern-flags";
import type { DraftContent } from "@draftyak/protocol/entities/draft";
import { type Flag, type FlagCode, Flags } from "@draftyak/protocol/flags";
import { canonicalize } from "@draftyak/protocol/jcs";
import type { SqlTransaction } from "../store/store.ts";
import { NativeReplySourceStore } from "./reply-source.ts";
import { immutableDraftData, type NativeRevision } from "./revisions.ts";

export type DraftFlagsErrorCode = "CONTENT_REFUSED" | "UNAVAILABLE";

/** CONTENT_REFUSED: the text itself can't be classified. UNAVAILABLE: a stored fact is missing. */
export class DraftFlagsError extends Error {
	override name = "DraftFlagsError";
	readonly code: DraftFlagsErrorCode;
	constructor(code: DraftFlagsErrorCode) {
		super(code);
		this.code = code;
	}
}

/** The next revision's normalized content, when it isn't the current one's. */
export interface DraftFlagChange {
	readonly content: DraftContent;
	/** What the drafting model reported about the thread, for a revision that it wrote. */
	readonly suspectedInstructions?: boolean;
}

// More candidates than this count as a match, so a search stays short and never misses one.
const SEARCH_TOKENS = 64;
const SEARCH_ROWS = 32;
// An agent's or a lookup's part in a draft isn't stored, so nothing can compute these flags again.
const UNSTORED: ReadonlySet<FlagCode> = new Set<FlagCode>([
	"RECIPIENT_ADDED_BY_AGENT",
	"AGENT_AUTHORED",
	"AGENT_INSERTED_CONTACT",
	"ATTACHMENT_ADDED_BY_AGENT",
	"TOOL_DATA_IN_BODY",
	"TOOL_CONTEXT_USED",
	"TOOL_INSTRUCTIONS",
]);
// What the answered message and the recipients decide.
const SOURCE: ReadonlySet<FlagCode> = new Set<FlagCode>(["REPLY_TO_REDIRECT", "DMARC_FAIL"]);
const mailInTransaction = NativeReplySourceStore.prototype.mailInTransaction;

interface Corpus {
	readonly table: string;
	readonly from: string;
	readonly id: string;
	readonly conversationId: string;
	readonly text: string;
	readonly body: string;
}
// Received messages, each with the cleaned body that the drafting model was shown.
const CORPORA: readonly Corpus[] = [
	{
		table: "content_parsed_messages",
		from: "main.content_parsed_messages AS p JOIN main.content_messages AS m ON m.id=p.message_id WHERE 1",
		id: "p.message_id",
		conversationId: "m.conversation_id",
		text: "coalesce(p.cleaned_body,p.parsed_json)",
		body: "p.parsed_json",
	},
	{
		table: "chatcontent_messages",
		from: "main.chatcontent_messages AS c WHERE c.deleted=0",
		id: "c.id",
		conversationId: "c.conversation_id",
		text: "c.payload_json",
		body: "c.payload_json",
	},
];

type Classified =
	| { readonly status: "classified"; readonly flags: readonly Flag[] }
	| { readonly status: "refused" };

function taken(result: Classified, code: DraftFlagsErrorCode): readonly Flag[] {
	if (result.status === "refused") throw new DraftFlagsError(code);
	return result.flags;
}

interface Candidate {
	readonly id: string;
	readonly conversationId: string;
	readonly body: string | null;
}
function holdsToken(current: NativeRevision, content: DraftContent, row: Candidate): boolean {
	try {
		const body = JSON.parse(row.body ?? "");
		return (
			classifySuppliedCrossThreadEmailAndNumberFlags(current.draft, content, [
				{
					id: row.id,
					conversationId: row.conversationId,
					// Only the stored start of a long message can be compared.
					body: { ...body, removals: { ...body.removals, truncated: 0 } },
					direction: "inbound",
					dmarc: "none",
				},
			]).length > 0
		);
	} catch {
		// It holds the characters, so a message that can't be compared counts as a match.
		return true;
	}
}

/**
 * Addresses and long numbers that another stored conversation holds too. Received links are stored
 * as hosts only, so links aren't compared; EXTERNAL_LINK asks for the same acknowledgement.
 */
function crossThreadFlags(
	tx: SqlTransaction,
	current: NativeRevision,
	content: DraftContent,
): readonly Flag[] {
	const tokens = [...crossThreadTokens(content.body)];
	if (tokens.length === 0) return [];
	const wide = tokens.length > SEARCH_TOKENS;
	const matched = CORPORA.some(({ table, from, id, conversationId, text, body }) => {
		// A hub without the table has stored no such message.
		if (!tx.get("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?", [table]))
			return false;
		const holds = wide ? "1" : tokens.map(() => `instr(${text},?)>0`).join(" OR ");
		const rows = tx.all<Candidate>(
			`SELECT ${id} AS id,${conversationId} AS conversationId,json_extract(${body},'$.body') AS body
 FROM ${from} AND ${conversationId} IS NOT ? AND (${holds}) ORDER BY ${id} LIMIT ?`,
			[current.draft.conversationId, ...(wide ? [] : tokens), SEARCH_ROWS + 1],
		);
		return (
			rows.length > (wide ? 0 : SEARCH_ROWS) ||
			rows.some((row) => holdsToken(current, content, row))
		);
	});
	return matched ? [{ code: "CROSS_THREAD_DATA", severity: "ack" }] : [];
}

type EmailContent = Extract<DraftContent, { channel: "email" }>;
const recipients = ({ to, cc, bcc }: EmailContent): string => canonicalize({ to, cc, bcc });

function sourceFlags(mail: ParsedMail, content: EmailContent): readonly Flag[] {
	return [
		...taken(classifyEmailReplyRedirectFlags(mail, content), "UNAVAILABLE"),
		...taken(classifyMailAuthenticationFlags(mail.auth), "UNAVAILABLE"),
	];
}

/**
 * The answered message was deleted, or its labels changed and it waits to be parsed again. It said
 * the same when the revision was saved, so its flags stay as long as the recipients do.
 */
function savedSourceFlags({ revision }: NativeRevision, content: EmailContent): readonly Flag[] {
	if (revision.content.channel !== "email" || recipients(revision.content) !== recipients(content))
		throw new DraftFlagsError("UNAVAILABLE");
	return revision.flags.filter(({ code }) => SOURCE.has(code));
}

function compute(
	tx: SqlTransaction,
	replies: NativeReplySourceStore,
	current: NativeRevision,
	change: DraftFlagChange,
): readonly Flag[] {
	const { draft, revision, channel, authors } = current;
	const { content } = change;
	if (
		content.channel !== channel ||
		authors.some(({ kind }) => kind !== "owner" && kind !== "ai") ||
		revision.flags.some(({ code }) => UNSTORED.has(code))
	)
		throw new DraftFlagsError("UNAVAILABLE");
	// Only an e-mail that starts a conversation answers nothing. Chat has no stored reply source.
	const answers = channel === "email" && draft.conversationId !== null;
	const mail = answers
		? mailInTransaction.call(replies, tx, {
				draftId: draft.id,
				accountId: draft.accountId,
				conversationId: draft.conversationId,
				channel,
			})
		: undefined;
	const flags: Flag[] = [
		...taken(classifyBodyLinkAndInvisibleFlags(content), "CONTENT_REFUSED"),
		...taken(classifySecretPatternFlags(content), "CONTENT_REFUSED"),
		...crossThreadFlags(tx, current, content),
	];
	if (content.channel === "email") {
		// The hub stores no contacts yet, so it knows none and every recipient counts as new.
		flags.push(
			...taken(classifyEmailNewRecipientFlags(draft.accountId, content, []), "CONTENT_REFUSED"),
			...(mail !== undefined ? sourceFlags(mail, content) : []),
			...(answers && mail === undefined ? savedSourceFlags(current, content) : []),
		);
	} else flags.push(...taken(classifySlackMassMentionTokenFlags(content), "CONTENT_REFUSED"));
	// What was once suspected about the thread stays with the draft, whoever edits it.
	const suspectedInstructions =
		change.suspectedInstructions === true ||
		mail?.body.suspectedInstructions === true ||
		revision.flags.some(({ code }) => code === "SUSPECTED_INSTRUCTIONS");
	flags.push(...taken(classifyInstructionSignalFlags({ suspectedInstructions }), "UNAVAILABLE"));
	return immutableDraftData(Flags.parse(flags));
}

/** True when the owner hasn't seen one of the fresh flags with the saved revision. */
export function addsDraftFlags(saved: readonly Flag[], fresh: readonly Flag[]): boolean {
	const seen = new Set(saved.map((flag) => canonicalize(flag)));
	return fresh.some((flag) => !seen.has(canonicalize(flag)));
}

/**
 * The complete flags of a draft, from what the hub has stored. `current` is the authenticated
 * revision read in this same transaction. Without a change this is a send check: it gets the saved
 * list back, unless the mailbox has since given the text a flag that the owner hasn't seen. A flag
 * that can't be computed throws.
 */
export function computeDraftFlags(
	tx: SqlTransaction,
	replies: NativeReplySourceStore,
	current: NativeRevision,
	change?: DraftFlagChange,
): readonly Flag[] {
	try {
		const { content, flags: saved } = current.revision;
		const fresh = compute(tx, replies, current, change ?? { content });
		return change === undefined && !addsDraftFlags(saved, fresh) ? saved : fresh;
	} catch (error) {
		throw error instanceof DraftFlagsError ? error : new DraftFlagsError("UNAVAILABLE");
	}
}
