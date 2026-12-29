import type { Conversation } from "@draftyak/protocol/entities/conversation";
import type { Draft, DraftRevision } from "@draftyak/protocol/entities/draft";
import type { Message } from "@draftyak/protocol/entities/message";
import type { OutboxItem, OutboxState } from "@draftyak/protocol/entities/outbox";
import type {
	DraftDiscardRequest,
	DraftSaveRequest,
	DraftSendRequest,
	MessageBody,
} from "@draftyak/protocol/inbox-api";
import type { ScheduleAt } from "@draftyak/protocol/snapshot";

export const id = (value: number): string => String(value).padStart(26, "0");

/** What a hub answers to one call: a value, or undefined for a call that it doesn't know. */
export interface ScriptedMail {
	answer(request: Request): Promise<unknown>;
	/** Someone else saves the next revision of the conversation's reply. */
	writeDraft(conversation: number, body: string): void;
	/** Someone else brings the send of the conversation's reply into this state. Returns its id. */
	putSend(conversation: number, state: SendState): string;
}

export type SendState = Exclude<OutboxState, "NEEDS_REAPPROVAL">;
/** The hub still takes these back. */
const REVOCABLE: readonly OutboxState[] = ["PENDING_APPROVAL", "APPROVED", "SCHEDULED"];
const ON_ITS_WAY: readonly OutboxState[] = ["SENDING", "RETRY_WAIT", "UNKNOWN"];
/** An approved send without a chosen time goes out after this. */
const UNDO_MS = 10_000;

interface Reply {
	draft: Draft;
	revision: DraftRevision;
}

const text = (value: string) => ({ untrusted: true, text: value }) as const;

function conversation(value: number, account: number): Conversation {
	return {
		channel: "email",
		id: id(value),
		accountId: id(account),
		workspaceId: null,
		assigneeUserId: null,
		archived: false,
		read: true,
		lastMessageAt: value * 1000,
		threadId: `thread-${value}`,
		subject: text(`Subject ${value}`),
		labelIds: [],
	} as Conversation;
}

/** Conversation 11 has the messages 111 and 112, and so on. */
function message(value: number, account: number): Message {
	return {
		channel: "email",
		id: id(value),
		accountId: id(account),
		conversationId: id(Math.floor(value / 10)),
		direction: "inbound",
		sentAt: value * 1000,
		provenance: { via: "plugin", sourceId: id(801), receivedAt: 0 },
		providerRef: { messageId: `message-${value}`, threadId: "thread" },
		from: [{ address: text(`sender${value}@example.test`), name: null }],
		replyTo: [],
		to: [],
		cc: [],
		bcc: [],
		subject: text(`Subject ${value}`),
		snippet: text("DYTEST snippet"),
		labelIds: [],
		dmarc: "none",
		attachments: [],
	} as Message;
}

function messageBody(value: number, account: number): MessageBody {
	return {
		messageId: id(value),
		conversationId: id(Math.floor(value / 10)),
		accountId: id(account),
		body: {
			text: `Body of message ${value}`,
			removals: { hidden: 0, invisible: 0, quoted: 0, truncated: 0, uris: 0 },
			links: [],
			suspectedInstructions: false,
		},
		bodyRefusal: null,
		attachments: [],
	};
}

function reply(value: number, account: number, rev: number, body: string, owner: boolean): Reply {
	const draftId = id(400 + value);
	return {
		draft: {
			id: draftId,
			accountId: id(account),
			conversationId: id(value),
			rev,
			state: "open",
			createdAt: 1000,
			updatedAt: 1000 + rev,
		},
		revision: {
			draftId,
			rev,
			author: { kind: owner ? "owner" : "agent", id: id(800) },
			content: {
				channel: "email",
				to: [`sender${value}2@example.test`],
				cc: [],
				bcc: [],
				subject: `Re: Subject ${value}`,
				body,
				attachments: [],
			},
			contentSha256: "a".repeat(64),
			flags: [],
			createdAt: 1000 + rev,
		},
	} as Reply;
}

function send(value: number, { id: draftId, accountId, rev }: Draft): OutboxItem {
	return {
		id: id(value),
		accountId,
		draftId,
		rev,
		proposedBy: { kind: "owner", id: id(800) },
		contentHash: "a".repeat(64),
		flagsHash: "b".repeat(64),
		notBefore: null,
		deliverBy: null,
		requiredApprovals: 1,
		createdAt: 1000,
		updatedAt: 1000,
		state: "PENDING_APPROVAL",
		stateReason: null,
	} as OutboxItem;
}

/** Account 1 has the conversations 11 and 12, account 2 has 21. Each has two messages and a reply. */
export function scriptedMail(now: () => number = () => 1000): ScriptedMail {
	const accountOf = new Map([
		[11, 1],
		[12, 1],
		[21, 2],
	]);
	const replies = new Map(
		[...accountOf].map(([value, account]) => [
			value,
			reply(value, account, 1, `Reply ${value}`, false),
		]),
	);

	/** Newest first. */
	const sends: OutboxItem[] = [];
	const schedules = new Map<string, ScheduleAt>();
	const holding = (draft: Draft): OutboxItem | undefined =>
		sends.find(
			({ draftId, state }) => draftId === draft.id && [...REVOCABLE, ...ON_ITS_WAY].includes(state),
		);

	function putSend(value: number, state: SendState): OutboxItem {
		const found = replies.get(value);
		if (found === undefined) throw new Error("DYTEST unknown reply");
		const before = holding(found.draft);
		const updatedAt = now();
		const made = before ?? { ...send(700 + sends.length, found.draft), createdAt: updatedAt };
		const { notBefore, latenessSec } = schedules.get(made.id) ?? {
			notBefore: updatedAt + UNDO_MS,
			latenessSec: 900,
		};
		const approved = state === "APPROVED" || state === "SCHEDULED";
		const item = {
			...made,
			...(approved && { notBefore, deliverBy: notBefore + latenessSec * 1000 }),
			updatedAt,
			state,
		} as OutboxItem;
		sends.splice(0, sends.length, item, ...sends.filter((other) => other !== before));
		if (state === "SENT") found.draft = { ...found.draft, state: "sent" };
		return item;
	}

	function cancel(item: OutboxItem): unknown {
		const revocable = REVOCABLE.includes(item.state);
		const { id: outboxId, state } = revocable
			? putSend(Number(item.draftId) - 400, "CANCELLED")
			: item;
		return { outboxId, outcome: revocable ? "cancelled" : "unchanged", state, stateReason: null };
	}

	/** The approved sends with a chosen time, as the desktop app lists them. */
	function planned(): unknown {
		const rows = sends.flatMap((item) => {
			const schedule = schedules.get(item.id);
			if (schedule === undefined || ![...ON_ITS_WAY, "SCHEDULED"].includes(item.state)) return [];
			const summary = {
				outboxId: item.id,
				accountId: item.accountId,
				alias: "first",
				destination: `sender${Number(item.draftId) - 400}2@example.test`,
				destinationTruncated: false,
				moreRecipients: 0,
				deliverBy: item.deliverBy,
				schedule,
			};
			return [{ item, summary, inConversation: true, accountMode: "full", hold: null }];
		});
		return {
			scheduling: { mode: "sidecar", scheduler: "running", syncPaused: false },
			holdsKnown: true,
			sends: rows.toReversed(),
			nextId: null,
		};
	}

	function discard(found: Reply, { expectedRev }: DraftDiscardRequest): unknown {
		const { rev, state } = found.draft;
		if (rev !== expectedRev || state === "sent") return { outcome: "conflict", current: found };
		const reason = holding(found.draft)?.state;
		if (reason !== undefined) return { outcome: "locked", reason, current: found };
		found.draft = { ...found.draft, state: "discarded" };
		return { outcome: "discarded", current: found };
	}

	function write(value: number, body: string, owner: boolean): void {
		const before = replies.get(value);
		const account = accountOf.get(value);
		if (before === undefined || account === undefined) throw new Error("DYTEST unknown reply");
		// A new revision withdraws the request that waits for approval.
		if (holding(before.draft)?.state === "PENDING_APPROVAL") putSend(value, "SUPERSEDED");
		replies.set(value, reply(value, account, before.draft.rev + 1, body, owner));
	}

	async function answer(request: Request): Promise<unknown> {
		const { pathname, searchParams } = new URL(request.url);
		const [, kind, part, rest = ""] =
			/^\/api\/v1\/(conversations|messages|drafts|(?:scheduling\/)?outbox)(?:\/(\d+))?(\/[\w-]+)?$/.exec(
				pathname,
			) ?? [];
		const value = Number(part);
		const reads = request.method === "GET";
		const account = Number(searchParams.get("accountId"));
		if (kind === "scheduling/outbox" && reads) return planned();
		if (kind?.endsWith("outbox") && part !== undefined) {
			const item = sends.find(({ id: each }) => each === part);
			return item === undefined || reads ? item : cancel(item);
		}
		if (kind === "outbox" && reads) {
			const items = sends.filter(({ accountId }) => accountId === id(account));
			return { accountId: id(account), items, nextBefore: null };
		}
		if (kind === "conversations" && reads && rest === "") {
			const rows = [...accountOf].filter(([, owner]) => owner === account).toReversed();
			return {
				accountId: id(account),
				conversations: rows.map(([row]) => conversation(row, account)),
				nextBefore: null,
			};
		}
		if (kind === "conversations" && reads && rest === "/messages") {
			const owner = accountOf.get(value) ?? 0;
			const rows = [value * 10 + 2, value * 10 + 1];
			return {
				conversationId: id(value),
				messages: rows.map((row) => message(row, owner)),
				nextBefore: null,
			};
		}
		if (kind === "messages" && reads && rest === "/body")
			return messageBody(value, accountOf.get(Math.floor(value / 10)) ?? 0);
		if (kind !== "drafts") return undefined;
		if (reads && part === undefined) {
			const conversationId = searchParams.get("conversationId");
			const found = replies.get(Number(conversationId));
			return { conversationId, drafts: found === undefined ? [] : [found.draft] };
		}
		const found = replies.get(value - 400);
		if (found === undefined) return undefined;
		if (reads && rest === "") return found;
		if (request.method === "POST" && rest === "/send-requests") {
			const { expectedRev, schedule } = (await request.json()) as DraftSendRequest;
			if (expectedRev !== found.draft.rev) return { kind: "conflict", current: found };
			const item = putSend(value - 400, "PENDING_APPROVAL");
			if (schedule.kind === "at") schedules.set(item.id, schedule);
			return { kind: "waiting", item };
		}
		if (request.method === "POST" && rest === "/discard")
			return discard(found, (await request.json()) as DraftDiscardRequest);
		if (request.method !== "POST" || rest !== "/revisions") return undefined;
		const { expectedRev, content } = (await request.json()) as DraftSaveRequest;
		if (expectedRev !== found.draft.rev) return { outcome: "conflict", current: found };
		write(value - 400, content.body, true);
		return { outcome: "saved", current: replies.get(value - 400) };
	}

	return {
		answer,
		writeDraft: (value, body) => write(value, body, false),
		putSend: (value, state) => putSend(value, state).id,
	};
}
