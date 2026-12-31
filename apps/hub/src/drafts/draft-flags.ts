import type { ParsedMail } from "@draftyak/content";
import {
	classifyBodyLinkAndInvisibleFlags,
	classifySubjectInvisibleFlags,
} from "@draftyak/content/body-flags";
import { classifyInstructionSignalFlags } from "@draftyak/content/instruction-signal-flags";
import { classifyMailAuthenticationFlags } from "@draftyak/content/mail-auth-flags";
import { classifyEmailReplyRedirectFlags } from "@draftyak/content/mail-flags";
import { classifySlackMassMentionTokenFlags } from "@draftyak/content/mass-mention-flags";
import { classifyEmailNewRecipientFlags } from "@draftyak/content/recipient-flags";
import { classifySecretPatternFlags } from "@draftyak/content/secret-pattern-flags";
import type { Draft, DraftAuthorKind, DraftContent } from "@draftyak/protocol/entities/draft";
import { type Flag, type FlagCode, Flags } from "@draftyak/protocol/flags";
import { canonicalize } from "@draftyak/protocol/jcs";
import type { SqlTransaction } from "../store/store.ts";
import { heldElsewhere } from "../sync/message-tokens.ts";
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

// A lookup's part in a draft isn't stored, so nothing can compute these flags again.
const UNSTORED: ReadonlySet<FlagCode> = new Set<FlagCode>([
	"TOOL_DATA_IN_BODY",
	"TOOL_CONTEXT_USED",
	"TOOL_INSTRUCTIONS",
]);
// What the answered message and the recipients decide.
const SOURCE: ReadonlySet<FlagCode> = new Set<FlagCode>(["REPLY_TO_REDIRECT", "DMARC_FAIL"]);
const mailInTransaction = NativeReplySourceStore.prototype.mailInTransaction;

type Classified =
	| { readonly status: "classified"; readonly flags: readonly Flag[] }
	| { readonly status: "refused" };

function taken(result: Classified, code: DraftFlagsErrorCode): readonly Flag[] {
	if (result.status === "refused") throw new DraftFlagsError(code);
	return result.flags;
}

/** A revision that is saved already or is about to be. */
interface Classifiable {
	readonly draft: Draft;
	readonly content: DraftContent;
	/** What the message that an e-mail answers says about it. */
	readonly answered: (content: EmailContent) => readonly Flag[];
	/** What an agent brought into the draft. */
	readonly agent?: () => readonly Flag[];
	readonly suspectedInstructions: boolean;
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
	];
	if (heldElsewhere(tx, draft, content.body))
		flags.push({ code: "CROSS_THREAD_DATA", severity: "ack" });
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
 * history says what the agent added. The exception is CROSS_THREAD_DATA: a mail that the hub hasn't
 * read yet isn't searched, so a save can miss the flag and a later check adds it.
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
