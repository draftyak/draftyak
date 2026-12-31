import type { ParsedMail, ParsedMailbox } from "@draftyak/content";
import {
	type EmailReplyMode,
	type EmailReplySelection,
	selectEmailReplyTargets,
} from "@draftyak/content/reply-targets";
import type { CurrentDraft } from "@draftyak/protocol/draft-read";
import { Draft, type DraftContent } from "@draftyak/protocol/entities/draft";
import { flagsHash } from "@draftyak/protocol/flags";
import type {
	DraftDiscardRequest,
	DraftDiscardResult,
	ReplyDraftRequest,
	ReplyDraftResult,
} from "@draftyak/protocol/inbox-api";
import { canonicalize } from "@draftyak/protocol/jcs";
import { NativeAccounts } from "../accounts/records.ts";
import { EventLog } from "../events/log.ts";
import { DeviceRegistry } from "../identity/devices.ts";
import { WorkDatabase, type WorkScope } from "../jobs/database.ts";
import { fields, id, integer } from "../jobs/values.ts";
import { newId } from "../kernel/ids.ts";
import type { SqlTransaction } from "../store/store.ts";
import type { MetadataAccountRef } from "../sync/apply.ts";
import { OUTSIDE_TRASH_AND_SPAM } from "../sync/listing.ts";
import { RECEIVED } from "../sync/own-mail.ts";
import { NativeParsedStore } from "../sync/parsed.ts";
import { computeDraftFlags, computeReplyFlags } from "./draft-flags.ts";
import { normalizeDraftContent } from "./normalize.ts";
import { NativeReplySourceStore } from "./reply-source.ts";
import {
	captureDraftBinding,
	type DraftBinding,
	NativeDraftRevisions,
	type NativeRevision,
} from "./revisions.ts";

export interface ReplyStart extends ReplyDraftRequest {
	readonly messageId: string;
}
export interface OwnerDiscard extends DraftDiscardRequest {
	readonly draftId: string;
}
/** All of one hub store. The caller's scope has to come from this same database. */
export interface DraftServiceStores {
	readonly database: WorkDatabase;
	readonly devices: DeviceRegistry;
	readonly accounts: NativeAccounts;
	readonly events: EventLog;
	readonly parsed: NativeParsedStore;
	readonly revisions: NativeDraftRevisions;
	readonly replies: NativeReplySourceStore;
}
export class DraftServiceError extends Error {
	readonly code = "DRAFT_SERVICE_UNAVAILABLE";
	constructor() {
		super("Draft service unavailable");
		this.name = "DraftServiceError";
	}
}

interface Owner {
	readonly userId: string;
	readonly epoch: number;
}
interface Stored {
	readonly messageId: string;
	readonly providerId: string;
	readonly conversationId: string;
	readonly account: MetadataAccountRef;
	readonly ownAddress: string;
	/**
	 * Set when this mail is answered in place of the owner's own: those whom that one went to.
	 * A new reply goes to nobody else.
	 */
	readonly sentTo?: ReadonlySet<string>;
}
type EmailContent = Extract<DraftContent, { channel: "email" }>;
interface OwnedDraft {
	readonly bound: DraftBinding;
	readonly current: NativeRevision;
}

const original = Object.freeze({
	sql: WorkDatabase.prototype.sql,
	abort: WorkDatabase.prototype.abort,
	authority: DeviceRegistry.prototype.state,
	account: NativeAccounts.prototype.getInTransaction,
	appendEvent: EventLog.prototype.append,
	readParsed: NativeParsedStore.prototype.read,
	now: NativeDraftRevisions.prototype.now,
	current: NativeDraftRevisions.prototype.currentInTransaction,
	discard: NativeDraftRevisions.prototype.discardInTransaction,
	createReply: NativeReplySourceStore.prototype.create,
	openReply: NativeReplySourceStore.prototype.openReplyInTransaction,
	answeredMail: NativeReplySourceStore.prototype.mailInTransaction,
});
const MESSAGE = `SELECT account_id AS accountId,generation,provider_id AS providerId,
 conversation_id AS conversationId FROM main.content_messages WHERE id=? AND user_id=?`;
// Among the mail that the owner is shown.
const NEWEST_RECEIVED = `SELECT m.id FROM main.content_messages m
 JOIN main.content_parsed_messages p ON p.message_id=m.id
 WHERE m.conversation_id=? AND m.account_id=? AND m.generation=? AND ${RECEIVED} AND ${OUTSIDE_TRASH_AND_SPAM}
 ORDER BY m.internal_date DESC,m.id DESC LIMIT 1`;
// Ids and a channel to look for; the draft that they lead to is then authenticated.
const DRAFT = `SELECT json_extract(payload,'$.draft.accountId') AS accountId,
 json_extract(payload,'$.draft.conversationId') AS conversationId,
 json_extract(payload,'$.channel') AS channel FROM main.native_drafts WHERE id=?`;
// The draft's lock refuses either way; this only says what to do about it.
const PENDING = "SELECT 1 FROM main.outbox WHERE draft_id=? AND state='PENDING_APPROVAL' LIMIT 1";
const MAX_SUBJECT = 2000;

function refuse(): never {
	throw new DraftServiceError();
}
const shown = ({ draft, revision }: NativeRevision): CurrentDraft =>
	Object.freeze({ draft, revision });
const bindingOf = ({ draft, channel }: NativeRevision): DraftBinding => ({
	draftId: draft.id,
	accountId: draft.accountId,
	conversationId: draft.conversationId,
	channel,
});
/** Nobody has written in it and no send holds it, so nothing is lost with it. */
const untouched = ({ draft, revision: { content }, lockId }: NativeRevision): boolean =>
	draft.rev === 1 &&
	lockId === null &&
	content.channel === "email" &&
	content.body === "" &&
	content.attachments.length === 0;

/** The received subject on one line, as the mail will carry it, with a single "Re: " in front. */
function replySubject(received: string): string {
	const line = received.replace(/[\p{Cc}\s]+/gu, " ").trim();
	const text = [...line.replace(/^(?:re ?: ?)+/i, "")].slice(0, MAX_SUBJECT - 4).join("");
	return `Re: ${text}`.trimEnd();
}

function replyContent(
	subject: string,
	{ to, cc }: { readonly to: readonly string[]; readonly cc: readonly string[] },
): EmailContent {
	return {
		channel: "email",
		to: [...to],
		cc: [...cc],
		bcc: [],
		subject: replySubject(subject),
		body: "",
		attachments: [],
	};
}

/** The choice of recipients compares exactly, but a mail can spell this mailbox in other cases. */
function ownAddresses({ from, replyTo, to, cc }: ParsedMail, own: string): readonly string[] {
	const spelled = [...from, ...replyTo, ...to, ...cc]
		.map(({ address }) => address)
		.filter((address) => address.toLowerCase() === own.toLowerCase());
	return [...new Set([own, ...spelled])];
}

/** More than one Reply-To, or one without an address: a reply to such a mail can't get its flags. */
const unclear = ({ replyTo, replyToHeaderCount }: ParsedMail): boolean =>
	replyToHeaderCount !== (replyTo.length > 0 ? 1 : 0);

/** The owner's own mail is followed up to whom it went, never to the owner. */
const addressed = (mail: ParsedMail): ParsedMail =>
	mail.direction === "inbound" || unclear(mail)
		? mail
		: { ...mail, replyTo: mail.to, replyToHeaderCount: mail.to.length > 0 ? 1 : 0 };

const chooseTargets = (mail: ParsedMail, mode: EmailReplyMode, own: string): EmailReplySelection =>
	selectEmailReplyTargets(addressed(mail), mode, ownAddresses(mail, own));

/** Only A to Z: the Kelvin sign becomes a "k" in lower case as well, but it's another letter. */
const asciiLower = (address: string): string =>
	address.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** The mail with only those in To and Cc whom the owner's own mail went to as well. */
function sharedWith(mail: ParsedMail, sentTo: ReadonlySet<string>): ParsedMail {
	const shared = ({ address }: ParsedMailbox): boolean => sentTo.has(asciiLower(address));
	return { ...mail, to: mail.to.filter(shared), cc: mail.cc.filter(shared) };
}

/** Starts and discards the owner's drafts. Nothing here proposes, approves or sends one. */
export class NativeDraftService {
	readonly #stores: DraftServiceStores;
	constructor(stores: DraftServiceStores) {
		this.#stores = Object.freeze({ ...stores });
	}
	/** Every failure takes the caller's whole write with it, even when the caller catches it. */
	#work<T>(scope: WorkScope, work: (tx: SqlTransaction, owner: Owner) => T): T {
		const { database, devices } = this.#stores;
		try {
			const tx = original.sql.call(database, scope);
			const { bootstrapDone, ownerUserId, epoch } = original.authority.call(devices, tx);
			if (!bootstrapDone || ownerUserId === null) refuse();
			return work(tx, { userId: ownerUserId, epoch });
		} catch {
			try {
				original.abort.call(database, scope);
			} catch {
				/* A foreign or retired scope stays refused. */
			}
			throw new DraftServiceError();
		}
	}
	/** Undefined for a message that isn't in one of the owner's mailboxes as they are now. */
	#stored(tx: SqlTransaction, owner: Owner, messageId: string): Stored | undefined {
		const row = tx.get<{
			accountId: string;
			generation: number;
			providerId: string;
			conversationId: string;
		}>(MESSAGE, [messageId, owner.userId]);
		if (row === undefined) return undefined;
		const { accountId, generation, providerId, conversationId } = row;
		const record = original.account.call(this.#stores.accounts, tx, owner.userId, accountId);
		if (record === undefined || record.generation !== generation) return undefined;
		const { account } = record;
		if (account.channel !== "email") refuse();
		const { pluginInstanceId, mode, address } = account;
		return {
			messageId,
			providerId,
			conversationId,
			account: { accountId, generation, pluginInstanceId, ownerEpoch: owner.epoch, mode },
			ownAddress: address,
		};
	}
	#mail(scope: WorkScope, { account, messageId }: Stored): ParsedMail | undefined {
		return original.readParsed.call(this.#stores.parsed, scope, account, messageId)?.mail;
	}
	#open(tx: SqlTransaction, { account, providerId }: Stored): NativeRevision | undefined {
		const { accountId } = account;
		return original.openReply.call(this.#stores.replies, tx, { accountId, providerId });
	}
	/**
	 * A reply to the owner's own mail answers the thread's newest received mail, if that leads to
	 * nobody but those whom the owner's mail went to: anybody can write into a thread, in any name.
	 * Otherwise it follows up on the owner's mail, also when such a follow-up has been begun.
	 */
	#answering(scope: WorkScope, tx: SqlTransaction, owner: Owner, named: Stored): Stored {
		const sent = this.#mail(scope, named);
		if (sent?.direction !== "outbound") return named;
		const begun = this.#open(tx, named);
		if (begun !== undefined && !untouched(begun)) return named;
		const { account, conversationId, ownAddress } = named;
		const { accountId, generation } = account;
		const row = tx.get<{ id: string }>(NEWEST_RECEIVED, [conversationId, accountId, generation]);
		const newest = row && this.#stored(tx, owner, row.id);
		const mail = newest && this.#mail(scope, newest);
		if (newest === undefined || mail === undefined) return named;
		const sentTo = new Set([...sent.to, ...sent.cc].map(({ address }) => asciiLower(address)));
		const reply = chooseTargets(mail, "reply", ownAddress);
		return reply.status === "selected" && reply.to.every((to) => sentTo.has(asciiLower(to)))
			? { ...newest, sentTo }
			: named;
	}
	#changed(scope: WorkScope, owner: Owner, { accountId, channel, draftId }: DraftBinding): void {
		original.appendEvent.call(this.#stores.events, scope, {
			userId: owner.userId,
			accountId,
			dataClass: channel === "email" ? "gmail.content" : "slack.content",
			kind: "drafts.changed",
			ids: [draftId],
		});
	}
	#discard(
		scope: WorkScope,
		tx: SqlTransaction,
		owner: Owner,
		bound: DraftBinding,
		expectedRev: number,
	): NativeRevision {
		const { revisions } = this.#stores;
		const discarded = original.discard.call(revisions, tx, { ...bound, expectedRev });
		this.#changed(scope, owner, bound);
		return discarded;
	}
	#create(
		scope: WorkScope,
		tx: SqlTransaction,
		owner: Owner,
		{ account, conversationId, messageId }: Stored,
		mail: ParsedMail,
		content: EmailContent,
	): NativeRevision {
		const { revisions, replies } = this.#stores;
		const { accountId } = account;
		const at = original.now.call(revisions, tx);
		const bound = { draftId: newId(at), accountId, conversationId, channel: "email" } as const;
		const draft = Draft.parse({
			id: bound.draftId,
			accountId,
			conversationId,
			rev: 1,
			state: "open",
			createdAt: at,
			updatedAt: at,
		});
		original.createReply.call(
			replies,
			scope,
			{
				...bound,
				author: { kind: "owner", id: owner.userId },
				content,
				flags: computeReplyFlags(tx, draft, mail, content),
			},
			{ account, messageId },
		);
		const created = original.current.call(revisions, tx, bound);
		// Later checks compare with the saved flags, so they must agree with them from the start.
		if (flagsHash(computeDraftFlags(tx, replies, created, { content })) !== created.flagsHash)
			refuse();
		this.#changed(scope, owner, bound);
		return created;
	}
	/** Whether a new reply with this content would be the same as this open one. */
	#fits(
		tx: SqlTransaction,
		open: NativeRevision,
		conversationId: string,
		content: EmailContent,
	): boolean {
		return (
			open.draft.conversationId === conversationId &&
			original.answeredMail.call(this.#stores.replies, tx, bindingOf(open)) !== undefined &&
			canonicalize(open.revision.content) === canonicalize(normalizeDraftContent(content))
		);
	}
	/**
	 * Undefined for an unknown message, whatever the reason that the hub doesn't have it. An open
	 * reply to the same message is returned as it is, whatever mode was asked for. Only one that
	 * nobody has written in is discarded for a new one, when it doesn't fit the request.
	 */
	startReply(scope: WorkScope, input: ReplyStart): ReplyDraftResult | undefined {
		return this.#work(scope, (tx, owner) => {
			const { messageId: raw, mode } = fields(input, ["messageId", "mode"]);
			if (mode !== "reply" && mode !== "reply-all") refuse();
			const named = this.#stored(tx, owner, id(raw));
			if (named === undefined) return undefined;
			const { messageId } = named;
			const found = this.#answering(scope, tx, owner, named);
			const { conversationId, ownAddress, sentTo } = found;
			const open = this.#open(tx, found);
			const existing = open && ({ outcome: "existing", messageId, current: shown(open) } as const);
			if (open !== undefined && !untouched(open)) return existing;
			const mail = this.#mail(scope, found);
			if (mail === undefined) return existing;
			const chosen = chooseTargets(sentTo ? sharedWith(mail, sentTo) : mail, mode, ownAddress);
			if (chosen.status === "refused")
				return { outcome: "refused", messageId, reason: chosen.code };
			const content = replyContent(mail.subject, chosen);
			if (open !== undefined) {
				if (this.#fits(tx, open, conversationId, content)) return existing;
				this.#discard(scope, tx, owner, bindingOf(open), open.draft.rev);
			}
			const created = this.#create(scope, tx, owner, found, mail, content);
			return { outcome: "created", messageId, current: shown(created) };
		});
	}
	#owned(tx: SqlTransaction, owner: Owner, draftId: string): OwnedDraft | undefined {
		const row = tx.get<Omit<DraftBinding, "draftId">>(DRAFT, [draftId]);
		if (row === undefined) return undefined;
		const { revisions, accounts } = this.#stores;
		const bound = captureDraftBinding({ ...row, draftId });
		// Authenticated first, so that an altered row is never taken for another owner's.
		const current = original.current.call(revisions, tx, bound);
		const account = original.account.call(accounts, tx, owner.userId, bound.accountId)?.account;
		if (account === undefined) return undefined;
		if (account.channel !== bound.channel) refuse();
		return { bound, current };
	}
	/** Undefined for an id that isn't one of the owner's drafts. */
	discard(scope: WorkScope, input: OwnerDiscard): DraftDiscardResult | undefined {
		return this.#work(scope, (tx, owner) => {
			const captured = fields(input, ["draftId", "expectedRev"]);
			const expectedRev = integer(captured.expectedRev, 1);
			const found = this.#owned(tx, owner, id(captured.draftId));
			if (found === undefined) return undefined;
			const { bound, current } = found;
			const { rev, state } = current.draft;
			if (rev !== expectedRev || state === "sent")
				return { outcome: "conflict", current: shown(current) };
			// The same request again, because its answer was lost.
			if (state === "discarded") return { outcome: "discarded", current: shown(current) };
			if (current.lockId !== null) {
				const pending = tx.get(PENDING, [bound.draftId]) !== undefined;
				return {
					outcome: "locked",
					reason: pending ? "PENDING_APPROVAL" : "APPROVED",
					current: shown(current),
				};
			}
			const discarded = this.#discard(scope, tx, owner, bound, expectedRev);
			return { outcome: "discarded", current: shown(discarded) };
		});
	}
}
