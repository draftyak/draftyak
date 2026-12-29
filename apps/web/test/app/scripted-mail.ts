import type { Conversation } from "@draftyak/protocol/entities/conversation";
import type { Draft, DraftRevision } from "@draftyak/protocol/entities/draft";
import type { Message } from "@draftyak/protocol/entities/message";
import type { OutboxItem } from "@draftyak/protocol/entities/outbox";
import type {
	DraftDiscardRequest,
	DraftSaveRequest,
	DraftSendRequest,
	MessageBody,
} from "@draftyak/protocol/inbox-api";

export const id = (value: number): string => String(value).padStart(26, "0");

/** What a hub answers to one call: a value, or undefined for a call that it doesn't know. */
export interface ScriptedMail {
	answer(request: Request): Promise<unknown>;
	/** Someone else saves the next revision of the conversation's reply. */
	writeDraft(conversation: number, body: string): void;
	/** Someone else brings the send of the conversation's reply into this state. */
	putSend(conversation: number, state: SendState): void;
}

export type SendState = "PENDING_APPROVAL" | "APPROVED" | "SENT" | "SUPERSEDED";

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
export function scriptedMail(): ScriptedMail {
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
	const holding = (draft: Draft): OutboxItem | undefined =>
		sends.find(
			({ draftId, state }) =>
				draftId === draft.id && (state === "PENDING_APPROVAL" || state === "APPROVED"),
		);

	function putSend(value: number, state: SendState): OutboxItem {
		const found = replies.get(value);
		if (found === undefined) throw new Error("DYTEST unknown reply");
		const before = holding(found.draft);
		const item = { ...(before ?? send(700 + sends.length, found.draft)), state } as OutboxItem;
		sends.splice(0, sends.length, item, ...sends.filter((other) => other !== before));
		if (state === "SENT") found.draft = { ...found.draft, state: "sent" };
		return item;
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

	/** The mail whose text has every word of the query, the newest first. */
	function search(account: number, query: string): unknown {
		const words = query.toLowerCase().split(" ");
		const values = [...accountOf]
			.filter(([, owner]) => owner === account)
			.flatMap(([value]) => [value * 10 + 1, value * 10 + 2])
			.sort((left, right) => right - left);
		const hits = values.flatMap((value) => {
			const { text: body } = messageBody(value, account).body;
			if (words.some((word) => !body.toLowerCase().includes(word))) return [];
			const at = body.toLowerCase().indexOf(words[0] ?? "");
			const end = at + (words[0]?.length ?? 0);
			const parent = Math.floor(value / 10);
			return [
				{
					messageId: id(value),
					sentAt: value * 1000,
					conversation: {
						...conversation(parent, account),
						lastMessageAt: (parent * 10 + 2) * 1000,
					},
					place: {
						field: "text",
						before: body.slice(0, at),
						match: body.slice(at, end),
						after: body.slice(end),
						untrusted: true,
					},
				},
			];
		});
		return { accountId: id(account), hits, nextBefore: null, oldestAt: 111_000, complete: true };
	}

	async function answer(request: Request): Promise<unknown> {
		const { pathname, searchParams } = new URL(request.url);
		const [, kind, part, rest = ""] =
			/^\/api\/v1\/(conversations|messages|drafts|outbox|search)(?:\/(\d+))?(\/[\w-]+)?$/.exec(
				pathname,
			) ?? [];
		const value = Number(part);
		const reads = request.method === "GET";
		const account = Number(searchParams.get("accountId"));
		if (kind === "search" && request.method === "POST") {
			const asked = (await request.json()) as {
				readonly accountId: string;
				readonly query: string;
			};
			return search(Number(asked.accountId), asked.query);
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
			const { expectedRev } = (await request.json()) as DraftSendRequest;
			if (expectedRev !== found.draft.rev) return { kind: "conflict", current: found };
			return { kind: "waiting", item: putSend(value - 400, "PENDING_APPROVAL") };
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
		putSend: (value, state) => void putSend(value, state),
	};
}
