import type { ParsedMail } from "@draftyak/content";
import {
	classifyBodyLinkAndInvisibleFlags,
	classifySubjectInvisibleFlags,
} from "@draftyak/content/body-flags";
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
import type {
	Draft,
	DraftAuthorKind,
	DraftContent,
	DraftRevision,
} from "@draftyak/protocol/entities/draft";
import { type Flag, type FlagCode, Flags } from "@draftyak/protocol/flags";
import { canonicalize } from "@draftyak/protocol/jcs";
import type { SqlTransaction } from "../store/store.ts";
import { agentFlags } from "./agent-flags.ts";
import { NativeReplySourceStore } from "./reply-source.ts";
import { immutableDraftData, type NativeDraftRevisions, type NativeRevision } from "./revisions.ts";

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
	/** Who writes the revision; the owner when left out. */
	readonly author?: DraftAuthorKind;
}

// More candidates than this count as a match, so a search stays short.
const SEARCH_TOKENS = 64;
const SEARCH_ROWS = 32;
// A lookup's part in a draft isn't stored, so nothing can compute these flags again.
const UNSTORED: ReadonlySet<FlagCode> = new Set<FlagCode>([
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
	/** Every copy of the draft's thread: once its account changed, it is stored again under a new id. */
	readonly own: string;
}
// Received messages, each with the cleaned body that the drafting model was shown. Nothing else of
// them is searched: not the sender or the subject, nor a body's text after 40,000 characters.
const CORPORA: readonly Corpus[] = [
	{
		table: "content_parsed_messages",
		from: "main.content_parsed_messages AS p JOIN main.content_messages AS m ON m.id=p.message_id WHERE 1",
		id: "p.message_id",
		conversationId: "m.conversation_id",
		text: "coalesce(p.cleaned_body,p.parsed_json)",
		body: "p.parsed_json",
		own: "SELECT o.id FROM main.content_conversations AS d JOIN main.content_conversations AS o ON o.account_id=d.account_id AND o.provider_id=d.provider_id WHERE d.id=?",
	},
	{
		table: "chatcontent_messages",
		from: "main.chatcontent_messages AS c WHERE c.deleted=0",
		id: "c.id",
		conversationId: "c.conversation_id",
		text: "c.payload_json",
		body: "c.payload_json",
		own: "SELECT o.id FROM main.chatcontent_threads AS d JOIN main.chatcontent_threads AS o ON o.account_id=d.account_id AND o.channel_id=d.channel_id AND o.thread_ts=d.thread_ts WHERE d.id=?",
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
function holdsToken(draft: Draft, content: DraftContent, row: Candidate): boolean {
	try {
		const body = JSON.parse(row.body ?? "");
		return (
			classifySuppliedCrossThreadEmailAndNumberFlags(draft, content, [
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

const hasTable = (tx: SqlTransaction, name: string): boolean =>
	tx.get("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?", [name]) !== undefined;

/**
 * A mail that moved or got another date can't be searched until it is parsed again. While any mail
 * waits for that, the saved warning stays as long as the text holds one of the saved addresses or
 * numbers.
 */
function keepsCrossThreadFlag(
	tx: SqlTransaction,
	draft: Draft,
	saved: DraftRevision,
	tokens: readonly string[],
): boolean {
	if (!saved.flags.some(({ code }) => code === "CROSS_THREAD_DATA")) return false;
	const savedTokens = crossThreadTokens(saved.content.body);
	return (
		tokens.some((token) => savedTokens.has(token)) &&
		hasTable(tx, "content_messages") &&
		tx.get(
			`SELECT 1 FROM main.content_messages AS m WHERE m.conversation_id IS NOT ?
 AND NOT EXISTS (SELECT 1 FROM main.content_parsed_messages AS p WHERE p.message_id=m.id) LIMIT 1`,
			[draft.conversationId],
		) !== undefined
	);
}

/** A revision that is saved already or is about to be. */
interface Classifiable {
	readonly draft: Draft;
	readonly content: DraftContent;
	/** The saved revision, whose warning about other conversations may have to stay. */
	readonly saved?: DraftRevision;
	/** What the message that an e-mail answers says about it. */
	readonly answered: (content: EmailContent) => readonly Flag[];
	/** What an agent brought into the draft. */
	readonly agent?: () => readonly Flag[];
	readonly suspectedInstructions: boolean;
}

/**
 * Addresses and long numbers that another stored conversation holds too. Received links are stored
 * as hosts only, so links aren't compared; EXTERNAL_LINK asks for the same acknowledgement.
 */
function crossThreadFlags(
	tx: SqlTransaction,
	{ draft, content, saved }: Classifiable,
): readonly Flag[] {
	const tokens = [...crossThreadTokens(content.body)];
	if (tokens.length === 0) return [];
	const wide = tokens.length > SEARCH_TOKENS;
	const draftConversation = draft.conversationId;
	const matched = CORPORA.some(({ table, from, id, conversationId, text, body, own }) => {
		// A hub without the table has stored no such message.
		if (!hasTable(tx, table)) return false;
		const holds = wide ? "1" : tokens.map(() => `instr(${text},?)>0`).join(" OR ");
		const rows = tx.all<Candidate>(
			`SELECT ${id} AS id,${conversationId} AS conversationId,json_extract(${body},'$.body') AS body
 FROM ${from} AND ${conversationId} IS NOT ? AND ${conversationId} NOT IN (${own}) AND (${holds}) ORDER BY ${id} LIMIT ?`,
			[draftConversation, draftConversation, ...(wide ? [] : tokens), SEARCH_ROWS + 1],
		);
		return (
			rows.length > (wide ? 0 : SEARCH_ROWS) || rows.some((row) => holdsToken(draft, content, row))
		);
	});
	return matched || (saved !== undefined && keepsCrossThreadFlag(tx, draft, saved, tokens))
		? [{ code: "CROSS_THREAD_DATA", severity: "ack" }]
		: [];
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
 * The hub doesn't have the answered mail as the draft was started on it: the message was deleted or
 * moved, it waits to be parsed again or got another result then. What it said when the revision was
 * saved stays as long as the recipients do.
 */
function savedSourceFlags({ revision }: NativeRevision, content: EmailContent): readonly Flag[] {
	if (revision.content.channel !== "email" || recipients(revision.content) !== recipients(content))
		throw new DraftFlagsError("UNAVAILABLE");
	return revision.flags.filter(({ code }) => SOURCE.has(code));
}

function classify(tx: SqlTransaction, revision: Classifiable): readonly Flag[] {
	const { draft, content, answered, agent, suspectedInstructions } = revision;
	const flags: Flag[] = [
		...taken(classifyBodyLinkAndInvisibleFlags(content), "CONTENT_REFUSED"),
		...taken(classifySecretPatternFlags(content), "CONTENT_REFUSED"),
		...crossThreadFlags(tx, revision),
	];
	if (content.channel === "email") {
		// The body's warning covers the subject too: a flag without a detail can be there only once.
		if (!flags.some(({ code }) => code === "INVISIBLE_CHARS"))
			flags.push(...taken(classifySubjectInvisibleFlags(content), "CONTENT_REFUSED"));
		// The hub stores no contacts yet, so it knows none and every recipient counts as new.
		flags.push(
			...taken(classifyEmailNewRecipientFlags(draft.accountId, content, []), "CONTENT_REFUSED"),
			...answered(content),
		);
	} else flags.push(...taken(classifySlackMassMentionTokenFlags(content), "CONTENT_REFUSED"));
	if (agent !== undefined) flags.push(...agent());
	flags.push(...taken(classifyInstructionSignalFlags({ suspectedInstructions }), "UNAVAILABLE"));
	return immutableDraftData(Flags.parse(flags));
}

function compute(
	tx: SqlTransaction,
	replies: NativeReplySourceStore,
	current: NativeRevision,
	change: DraftFlagChange,
	revisions: NativeDraftRevisions | undefined,
): readonly Flag[] {
	const { draft, revision, channel, authors } = current;
	const { content, author = "owner" } = change;
	const kinds = new Set<DraftAuthorKind>([author, ...authors.map(({ kind }) => kind)]);
	if (
		content.channel !== channel ||
		// No flag tells the owner what a plugin wrote.
		kinds.has("plugin") ||
		revision.flags.some(({ code }) => UNSTORED.has(code))
	)
		throw new DraftFlagsError("UNAVAILABLE");
	const bound = {
		draftId: draft.id,
		accountId: draft.accountId,
		conversationId: draft.conversationId,
		channel,
	};
	// Only an e-mail that starts a conversation answers nothing. Chat has no stored reply source.
	const answers = channel === "email" && draft.conversationId !== null;
	const mail = answers ? mailInTransaction.call(replies, tx, bound) : undefined;
	return classify(tx, {
		draft,
		content,
		saved: revision,
		answered: (email) => {
			if (!answers) return [];
			return mail === undefined ? savedSourceFlags(current, email) : sourceFlags(mail, email);
		},
		agent: () => {
			if (!kinds.has("agent")) return [];
			if (revisions === undefined) throw new DraftFlagsError("UNAVAILABLE");
			return agentFlags(tx, revisions, bound, { author, content });
		},
		// What was once suspected about the thread stays with the draft, whoever edits it.
		suspectedInstructions:
			change.suspectedInstructions === true ||
			mail?.body.suspectedInstructions === true ||
			revision.flags.some(({ code }) => code === "SUSPECTED_INSTRUCTIONS"),
	});
}

function classified(work: () => readonly Flag[]): readonly Flag[] {
	try {
		return work();
	} catch (error) {
		throw error instanceof DraftFlagsError ? error : new DraftFlagsError("UNAVAILABLE");
	}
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
 * that can't be computed throws, as does an agent's part in the draft without `revisions`, whose
 * history says what the agent added. The exception is CROSS_THREAD_DATA for text that is new in the
 * draft: a mail of another conversation isn't searched before it is parsed, so a first save can miss
 * the flag and a later check adds it.
 */
export function computeDraftFlags(
	tx: SqlTransaction,
	replies: NativeReplySourceStore,
	current: NativeRevision,
	change?: DraftFlagChange,
	revisions?: NativeDraftRevisions,
): readonly Flag[] {
	return classified(() => {
		const { content, flags: saved } = current.revision;
		const fresh = compute(tx, replies, current, change ?? { content }, revisions);
		return change === undefined && !addsDraftFlags(saved, fresh) ? saved : fresh;
	});
}

/** The flags of the owner's new reply to this mail: what computeDraftFlags finds once it's saved. */
export function computeReplyFlags(
	tx: SqlTransaction,
	draft: Draft,
	mail: ParsedMail,
	content: EmailContent,
): readonly Flag[] {
	return classified(() =>
		classify(tx, {
			draft,
			content,
			answered: (email) => sourceFlags(mail, email),
			suspectedInstructions: mail.body.suspectedInstructions,
		}),
	);
}
