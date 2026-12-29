import type { Account } from "@draftyak/protocol/entities/account";
import { oneLine } from "@draftyak/protocol/entities/common";
import type { ChatDraftContent } from "@draftyak/protocol/entities/draft";
import { NativeAccounts } from "../accounts/records.ts";
import type { NativeOutboxFooterPolicy } from "../api/device/outbox-context.ts";
import { computeDraftFlags } from "../drafts/draft-flags.ts";
import { type AnsweredMail, NativeReplySourceStore } from "../drafts/reply-source.ts";
import {
	type DraftBinding,
	immutableDraftData,
	NativeDraftRevisions,
	type NativeRevision,
} from "../drafts/revisions.ts";
import { EventLog } from "../events/log.ts";
import { DeviceRegistry } from "../identity/devices.ts";
import { WorkDatabase } from "../jobs/database.ts";
import { JobQueue } from "../jobs/queue.ts";
import { fields } from "../jobs/values.ts";
import { type Clock, systemClock } from "../kernel/clock.ts";
import type { MasterKey } from "../kernel/master-key.ts";
import type { HubSession } from "../lifecycle/session.ts";
import { assertStoreTransaction, type SqlTransaction } from "../store/store.ts";
import type { MetadataAccountRef } from "../sync/account-ref.ts";
import { NativeMetadataStore } from "../sync/apply.ts";
import { type NativeChatConversation, NativeChatStore } from "../sync/chat-store.ts";
import { messageIds } from "../sync/own-mail.ts";
import { NativeParsedStore } from "../sync/parsed.ts";
import { NativeRawStore } from "../sync/raw-store.ts";
import type { NativeProposalFacts, NativeProposalProviders } from "./propose.ts";
import { watermarkMicros } from "./scheduler-rules.ts";

export interface NativeProposalProviderSet {
	readonly providers: NativeProposalProviders;
	/** Destroys the keys derived for these providers; they know nothing from then on. */
	close(): void;
}

type EmailFacts = NonNullable<NativeProposalFacts["email"]>;
type ChatFacts = NonNullable<NativeProposalFacts["chat"]>;
interface Sender {
	readonly account: Account;
	readonly ref: MetadataAccountRef;
}

/** As many as a frozen snapshot takes. */
const MAX_REFERENCES = 100;
const ChannelName = oneLine(256);
const original = Object.freeze({
	state: DeviceRegistry.prototype.state,
	account: NativeAccounts.prototype.getInTransaction,
	answered: NativeReplySourceStore.prototype.answeredInTransaction,
	conversation: NativeChatStore.prototype.conversationInTransaction,
	destroyReplies: NativeReplySourceStore.prototype.destroy,
	destroyRevisions: NativeDraftRevisions.prototype.destroy,
});

/**
 * As RFC 5322, 3.6.4 has it. A mail without a usable id of its own is answered by its thread and
 * its references alone. A long thread keeps its first message and its latest ones. What the owner
 * has sent to the thread since follows the answered mail, as far as there is room.
 */
function threading({ threadId, mail, laterOwn }: AnsweredMail): Omit<EmailFacts, "from"> {
	const own = messageIds(mail.messageId);
	const answered = messageIds(mail.inReplyTo);
	const earlier = new Set(messageIds(mail.references));
	// The one message that the answered mail answers stands in for its references.
	if (earlier.size === 0 && answered.length === 1) for (const one of answered) earlier.add(one);
	const inReplyTo = own.length === 1 ? own[0] : undefined;
	if (inReplyTo !== undefined) {
		earlier.delete(inReplyTo);
		earlier.add(inReplyTo);
	}
	const [first, ...rest] = earlier;
	const chain = first === undefined ? [] : [first, ...rest.slice(1 - MAX_REFERENCES)];
	if (inReplyTo === undefined) return { threadId, references: chain };
	const later = laterOwn.filter((one) => !earlier.has(one));
	const room = Math.min(later.length, MAX_REFERENCES - chain.length);
	return {
		threadId,
		inReplyTo,
		references: [...chain, ...later.slice(later.length - room)],
	};
}

function chatFacts(
	conversation: NativeChatConversation,
	{ threadTs, broadcast }: ChatDraftContent,
): ChatFacts | undefined {
	if (conversation.channel === null) return undefined;
	const {
		channelId,
		name = "",
		type,
		external,
		shared,
		archived,
		member,
		memberCount,
	} = conversation.channel;
	if (archived || !member) return undefined;
	if (threadTs !== null && !(conversation.rootStored && threadTs === conversation.threadTs))
		return undefined;
	// A direct message often has none, and the owner couldn't see whom it is for.
	if (name === "" || !ChannelName.safeParse(name).success) return undefined;
	return {
		channelId,
		channelName: name,
		channelType: type,
		external,
		shared,
		memberCount,
		...(threadTs === null ? {} : { threadTs }),
		broadcast,
	};
}

const describes = (current: NativeRevision, bound: DraftBinding): boolean =>
	current.channel === bound.channel &&
	current.draft.id === bound.draftId &&
	current.draft.accountId === bound.accountId &&
	current.draft.conversationId === bound.conversationId;

/**
 * The facts and flags that NativeOutboxProposals compares a send with, read from the hub's own
 * records in the transaction it passes. Without a footer policy no facts are known.
 */
export function createNativeProposalProviders(
	{ audit, devices, store }: Pick<HubSession, "audit" | "devices" | "store">,
	masterKey: MasterKey,
	footerPolicy: NativeOutboxFooterPolicy | undefined,
	clock: Clock = systemClock,
): NativeProposalProviderSet {
	const footer = footerPolicy === undefined ? undefined : fields(footerPolicy, ["footer"]).footer;
	const now = () => clock.wallMs();
	const database = new WorkDatabase(store);
	const events = new EventLog(database, now);
	const accounts = new NativeAccounts(database, events, audit, now);
	const jobs = new JobQueue(database, events, clock);
	const metadata = new NativeMetadataStore(database, accounts, devices, jobs, events, clock);
	const raw = new NativeRawStore(database, accounts, devices, clock);
	const parsed = new NativeParsedStore(database, accounts, devices, jobs, metadata, raw);
	const chats = new NativeChatStore(database, accounts, devices, jobs, events, clock);
	const revisions = new NativeDraftRevisions(store, audit, masterKey, clock);
	let replies: NativeReplySourceStore;
	try {
		replies = new NativeReplySourceStore(database, store, revisions, parsed, masterKey);
	} catch (error) {
		original.destroyRevisions.call(revisions);
		throw error;
	}
	let closed = false;

	/** What can't be read or computed is unknown, and what is unknown refuses the proposal. */
	function known<T>(
		tx: SqlTransaction,
		bound: DraftBinding,
		current: NativeRevision,
		work: () => T | undefined,
	): T | undefined {
		try {
			assertStoreTransaction(store, tx);
			return closed || !describes(current, bound) ? undefined : work();
		} catch {
			return undefined;
		}
	}

	/** The owner's own account, while it may send in this channel. */
	function sender(tx: SqlTransaction, bound: DraftBinding): Sender | undefined {
		const { bootstrapDone, ownerUserId, epoch } = original.state.call(devices, tx);
		if (!bootstrapDone || ownerUserId === null) return undefined;
		const record = original.account.call(accounts, tx, ownerUserId, bound.accountId);
		if (
			record === undefined ||
			record.account.channel !== bound.channel ||
			record.account.mode !== "full" ||
			record.account.status !== "active" ||
			record.account.deletionDeadline !== null
		)
			return undefined;
		const { account, generation } = record;
		const { id: accountId, pluginInstanceId, mode } = account;
		return {
			account,
			ref: { accountId, generation, pluginInstanceId, ownerEpoch: epoch, mode },
		};
	}

	function facts(
		tx: SqlTransaction,
		bound: DraftBinding,
		current: NativeRevision,
	): NativeProposalFacts | undefined {
		if (typeof footer !== "string") return undefined;
		const from = sender(tx, bound);
		if (from === undefined) return undefined;
		const { accountId, conversationId } = bound;
		const { content } = current.revision;
		const common = { accountId, conversationId, footer };
		if (content.channel === "email") {
			if (from.account.channel !== "email") return undefined;
			const answered = conversationId === null ? null : original.answered.call(replies, tx, bound);
			const thread = answered === null ? { references: [] } : threading(answered);
			const newest = answered?.newestInbound ?? null;
			const inboundWatermark = newest === null ? null : watermarkMicros("email", String(newest));
			if (inboundWatermark === undefined) return undefined;
			return {
				...common,
				kind: "email",
				dataClass: "gmail.content",
				inboundWatermark,
				email: { from: from.account.address, ...thread },
			};
		}
		if (conversationId === null) return undefined;
		const inThread = content.threadTs !== null;
		const conversation = original.conversation.call(chats, tx, from.ref, conversationId, inThread);
		if (conversation === undefined) return undefined;
		const { newestInboundTs } = conversation;
		const chat = chatFacts(conversation, content);
		const inboundWatermark =
			newestInboundTs === null ? null : watermarkMicros("chat", newestInboundTs);
		if (chat === undefined || inboundWatermark === undefined) return undefined;
		return { ...common, kind: "chat", dataClass: "slack.content", inboundWatermark, chat };
	}

	return Object.freeze({
		providers: Object.freeze<NativeProposalProviders>({
			facts: (tx, bound, current) =>
				known(tx, bound, current, () => immutableDraftData(facts(tx, bound, current))),
			flags: (tx, bound, current) =>
				known(tx, bound, current, () =>
					computeDraftFlags(tx, replies, current, undefined, revisions),
				),
		}),
		close(): void {
			closed = true;
			original.destroyReplies.call(replies);
			original.destroyRevisions.call(revisions);
		},
	});
}
