import { Account } from "@draftyak/protocol/entities/account";
import { Conversation } from "@draftyak/protocol/entities/conversation";
import { Draft, DraftRevision } from "@draftyak/protocol/entities/draft";
import { Message } from "@draftyak/protocol/entities/message";
import { OutboxItem } from "@draftyak/protocol/entities/outbox";
import { type ReactElement, useSyncExternalStore } from "react";
import { DraftPane } from "../src/composer/DraftPane.tsx";
import { createDraftController, type DraftsClient } from "../src/composer/draft-controller.ts";
import { createSendRequests, type SendRequestsClient } from "../src/composer/send-request.ts";
import {
	type ConversationClient,
	createConversationController,
} from "../src/conversation/conversation-controller.ts";
import {
	type ConversationsClient,
	createConversationsController,
} from "../src/inbox/conversations-controller.ts";
import { InboxView } from "../src/inbox/InboxView.tsx";

const id = (value: number): string => String(value).padStart(26, "0");
const text = (value: string) => ({ untrusted: true, text: value });
const ACCOUNT = id(20);
const CONVERSATION = id(10);
const MESSAGE = id(30);

const accounts = {
	status: "ready",
	items: [
		Account.parse({
			channel: "email",
			id: ACCOUNT,
			userId: id(90),
			alias: "dytest-work",
			address: "owner@example.invalid",
			mode: "full",
			status: "active",
			deletionDeadline: null,
			historyLimitDays: 30,
			disclosureVersion: 1,
			createdAt: 1,
			pluginInstanceId: id(99),
		}),
	],
} as const;
const conversation = Conversation.parse({
	channel: "email",
	id: CONVERSATION,
	accountId: ACCOUNT,
	workspaceId: null,
	assigneeUserId: null,
	archived: false,
	read: true,
	lastMessageAt: 1,
	threadId: "thread",
	subject: text("DYTEST question"),
	labelIds: [],
});
const message = Message.parse({
	channel: "email",
	id: MESSAGE,
	accountId: ACCOUNT,
	conversationId: CONVERSATION,
	direction: "inbound",
	sentAt: 1,
	provenance: { via: "plugin", sourceId: id(99), receivedAt: 1 },
	providerRef: { messageId: "message", threadId: "thread" },
	from: [{ address: text("sender@example.invalid"), name: null }],
	replyTo: [],
	to: [],
	cc: [],
	bcc: [],
	subject: text("DYTEST question"),
	snippet: text("DYTEST"),
	labelIds: [],
	dmarc: "none",
	attachments: [],
});

function reply(value: number, body: string) {
	const draftId = id(value);
	return {
		draft: Draft.parse({
			id: draftId,
			accountId: ACCOUNT,
			conversationId: CONVERSATION,
			rev: 1,
			state: "open",
			createdAt: value,
			updatedAt: value,
		}),
		revision: DraftRevision.parse({
			draftId,
			rev: 1,
			author: { kind: "agent", id: id(91) },
			content: {
				channel: "email",
				to: ["sender@example.invalid"],
				cc: [],
				bcc: [],
				subject: "DYTEST answer",
				body,
				attachments: [],
			},
			contentSha256: "a".repeat(64),
			flags: [],
			createdAt: value,
		}),
	};
}

/** Newest first. */
let replies = [reply(40, "DYTEST older reply")];

/** Every answer comes a frame later, so that each state in between is on the page. */
const later = <Value,>(value: Value): Promise<Value> =>
	new Promise((resolve) => requestAnimationFrame(() => resolve(value)));

/** What the page asked for. */
export const asked: string[] = [];
/** The send that waits for the approval. Every later reading finds it at the hub. */
let sends: OutboxItem[] = [];
const hub: ConversationsClient & ConversationClient & DraftsClient & SendRequestsClient = {
	pageConversations: (accountId) =>
		later({ accountId, conversations: [conversation], nextBefore: null }),
	pageMessages: (conversationId) =>
		later({ conversationId, messages: [message], nextBefore: null }),
	getMessageBody: (messageId) =>
		later({
			messageId,
			conversationId: CONVERSATION,
			accountId: ACCOUNT,
			body: {
				text: "DYTEST body",
				removals: { hidden: 0, invisible: 0, quoted: 0, truncated: 0, uris: 0 },
				links: [],
				suspectedInstructions: false,
			},
			bodyRefusal: null,
			attachments: [],
		}),
	listConversationDrafts: (conversationId) =>
		later({ conversationId, drafts: replies.map(({ draft }) => draft) }),
	async getCurrentDraft(draftId) {
		const found = replies.find(({ draft }) => draft.id === draftId);
		if (found === undefined) throw new Error("DYTEST unknown draft");
		return later(found);
	},
	pageDraftRevisions: (draftId) => later({ draftId, revisions: [], nextAfterRev: null }),
	saveDraftRevision: () => Promise.reject(new Error("DYTEST nothing is saved")),
	discardDraft: () => Promise.reject(new Error("DYTEST nothing is discarded")),
	pageOutboxItems: (accountId) => later({ accountId, items: sends, nextBefore: null }),
	requestDraftSend(draftId, request) {
		asked.push(JSON.stringify({ draftId, ...request }));
		const item = OutboxItem.parse({
			id: id(60),
			accountId: ACCOUNT,
			draftId,
			rev: request.expectedRev,
			proposedBy: { kind: "owner", id: id(90) },
			contentHash: "a".repeat(64),
			flagsHash: "b".repeat(64),
			notBefore: null,
			deliverBy: null,
			requiredApprovals: 1,
			createdAt: 100,
			updatedAt: 100,
			state: "PENDING_APPROVAL",
			stateReason: null,
		});
		sends = [item];
		return later({ kind: "waiting", item });
	},
};
const conversations = createConversationsController(hub);
const opened = createConversationController(hub);
const drafts = createDraftController(hub);
const sendRequests = createSendRequests(hub, drafts);

/** Somebody begins a newer reply to the open conversation, and the page hears of it. */
export function beginReply(): void {
	replies = [reply(41, "DYTEST newer reply"), ...replies];
	drafts.retry();
}

/** The page reads the open reply and its sends again. */
export const readReplyAgain = (): Promise<void> => drafts.refetch(new AbortController().signal);

/** The inbox with its reply editor, joined as an application joins them. */
export function ReplyScreen(): ReactElement {
	const { conversation: open } = useSyncExternalStore(opened.subscribe, opened.getSnapshot);
	return (
		<DraftPane
			controller={drafts}
			accountId={ACCOUNT}
			conversationId={open?.id ?? null}
			sendRequests={sendRequests}
			ownerZone="America/Chicago"
			renderInbox={(composer) => (
				<InboxView
					accounts={accounts}
					selectedAccountId={ACCOUNT}
					onSelectAccount={() => {}}
					conversations={conversations}
					conversation={opened}
					composer={composer}
				/>
			)}
		/>
	);
}
