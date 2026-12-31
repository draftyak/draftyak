import { setImmediate as yieldEventLoop } from "node:timers/promises";
import { ApiClientError } from "@draftyak/client";
import { Conversation } from "@draftyak/protocol/entities/conversation";
import { Message } from "@draftyak/protocol/entities/message";
import type { MessageBody, MessagePage } from "@draftyak/protocol/inbox-api";
import { afterEach, describe, expect, it } from "vitest";
import {
	type ConversationController,
	type ConversationSnapshot,
	createConversationController,
} from "../../src/conversation/conversation-controller.ts";

const id = (value: number): string => String(value).padStart(26, "0");
const text = (value: string) => ({ untrusted: true, text: value });
const ACCOUNT = id(900);
const MAIL = id(800);
const OTHER = id(801);

function conversation(conversationId = MAIL): Conversation {
	return Conversation.parse({
		channel: "email",
		id: conversationId,
		accountId: ACCOUNT,
		workspaceId: null,
		assigneeUserId: null,
		archived: false,
		read: false,
		lastMessageAt: 0,
		threadId: "thread-1",
		subject: text("Subject"),
		labelIds: [],
	});
}
function message(value: number, overrides: Record<string, unknown> = {}): Message {
	return Message.parse({
		channel: "email",
		id: id(value),
		accountId: ACCOUNT,
		conversationId: MAIL,
		direction: "inbound",
		sentAt: value * 10,
		provenance: { via: "plugin", sourceId: id(99), receivedAt: 0 },
		providerRef: { messageId: `message-${value}`, threadId: "thread-1" },
		from: [{ address: text("sender@example.invalid"), name: null }],
		replyTo: [],
		to: [],
		cc: [],
		bcc: [],
		subject: text("Subject"),
		snippet: text("Snippet"),
		labelIds: [],
		dmarc: "none",
		attachments: [],
		...overrides,
	});
}
const cursor = (of: Message): string => `${of.sentAt}.${of.id}`;
function page(messages: readonly Message[], nextBefore: string | null = null): MessagePage {
	return { conversationId: messages[0]?.conversationId ?? MAIL, messages, nextBefore };
}
function body(value: number, overrides: Partial<MessageBody> = {}): MessageBody {
	return {
		messageId: id(value),
		conversationId: MAIL,
		accountId: ACCOUNT,
		body: {
			text: `Body ${value}`,
			removals: { hidden: 0, invisible: 0, quoted: 0, truncated: 0, uris: 0 },
			links: [],
			suspectedInstructions: false,
		},
		bodyRefusal: null,
		attachments: [],
		...overrides,
	};
}
const withheld = (value: number): MessageBody =>
	body(value, { body: { ...body(value).body, text: "" }, bodyRefusal: "TIMEOUT" });

interface Request<Answer> {
	readonly id: string;
	readonly before?: string | null | undefined;
	readonly signal: AbortSignal | undefined;
	readonly resolve: (value: Answer) => void;
	readonly reject: (reason: unknown) => void;
}
interface Harness {
	readonly controller: ConversationController;
	readonly pages: Request<MessagePage>[];
	readonly bodies: Request<MessageBody>[];
	answerPage(value: MessagePage | Error): Promise<void>;
	answerBody(value: MessageBody | Error): Promise<void>;
}
const harnesses: Harness[] = [];

async function answer<Answer>(
	requests: readonly Request<Answer>[],
	value: Answer | Error,
): Promise<void> {
	const request = requests.at(-1);
	if (request === undefined) throw new Error("Expected a request");
	if (value instanceof Error) request.reject(value);
	else request.resolve(value);
	await yieldEventLoop();
}
function harness(): Harness {
	const pages: Request<MessagePage>[] = [];
	const bodies: Request<MessageBody>[] = [];
	const controller = createConversationController({
		pageMessages(conversationId, before, options) {
			const { promise, resolve, reject } = Promise.withResolvers<MessagePage>();
			pages.push({ id: conversationId, before, signal: options?.signal, resolve, reject });
			return promise;
		},
		getMessageBody(messageId, options) {
			const { promise, resolve, reject } = Promise.withResolvers<MessageBody>();
			bodies.push({ id: messageId, signal: options?.signal, resolve, reject });
			return promise;
		},
	});
	const value: Harness = {
		controller,
		pages,
		bodies,
		answerPage: (result) => answer(pages, result),
		answerBody: (result) => answer(bodies, result),
	};
	harnesses.push(value);
	return value;
}
type Ready = Extract<ConversationSnapshot, { status: "ready" }>;
function ready(h: Harness): Ready {
	const snapshot = h.controller.getSnapshot();
	if (snapshot.status !== "ready") throw new Error(`Expected messages, not ${snapshot.status}`);
	return snapshot;
}
const shown = (h: Harness): number[] => ready(h).messages.map((entry) => Number(entry.id));
const asked = (h: Harness): number[] => h.bodies.map((request) => Number(request.id));
function shownBody(h: Harness): string {
	const state = ready(h).body;
	return state?.status === "ready" ? state.message.body.text : String(state?.status);
}
/** Messages 1 to 3, with the newest one open and its body on its way. */
async function opened(nextBefore: string | null = null): Promise<Harness> {
	const h = harness();
	h.controller.open(conversation());
	await h.answerPage(page([message(3), message(2), message(1)], nextBefore));
	expect(asked(h)).toEqual([3]);
	return h;
}
const chosen = (h: Harness): number | null => {
	const { selectedMessageId } = ready(h);
	return selectedMessageId === null ? null : Number(selectedMessageId);
};
function refetch(h: Harness, signal = new AbortController().signal) {
	return h.controller.refetch(signal).then(
		() => "current",
		() => "failed",
	);
}

afterEach(async () => {
	for (const h of harnesses.splice(0)) {
		const closing = h.controller.close();
		for (const request of [...h.pages, ...h.bodies]) request.reject(new Error("Test finished"));
		await closing;
	}
});

describe("a conversation that opens at one of its messages", () => {
	it("shows that message instead of the newest", async () => {
		const h = harness();
		h.controller.open(conversation(), id(2));
		await h.answerPage(page([message(3), message(2)], cursor(message(2))));
		expect(asked(h)).toEqual([2]);
		await h.answerBody(body(2));
		expect(shownBody(h)).toBe("Body 2");
		expect(h.pages).toHaveLength(1);
	});

	it("reads older pages until it is there", async () => {
		const h = harness();
		h.controller.open(conversation(), id(1));
		await h.answerPage(page([message(6), message(5)], cursor(message(5))));
		expect(ready(h)).toMatchObject({ older: "loading", selectedMessageId: null });
		expect(h.pages.at(-1)?.before).toBe(cursor(message(5)));
		await h.answerPage(page([message(4), message(3)], cursor(message(3))));
		expect(ready(h)).toMatchObject({ older: "loading", selectedMessageId: null });
		await h.answerPage(page([message(2), message(1)], cursor(message(1))));
		expect(shown(h)).toEqual([1, 2, 3, 4, 5, 6]);
		expect(ready(h).older).toBe("idle");
		expect(asked(h)).toEqual([1]);
		expect(h.pages).toHaveLength(3);
	});

	it.each([
		["is gone", page([message(1)])],
		["can't be reached", new Error("DYTEST")],
	])("shows the newest when that message %s", async (_, answered) => {
		const h = harness();
		h.controller.open(conversation(), id(9));
		await h.answerPage(page([message(3), message(2)], cursor(message(2))));
		expect(asked(h)).toEqual([]);
		await h.answerPage(answered);
		expect(asked(h)).toEqual([3]);
		expect(h.pages).toHaveLength(2);
	});

	it("goes to another message of the conversation that is open already", async () => {
		const h = await opened(cursor(message(1)));
		await h.answerBody(body(3));
		h.controller.open(conversation(), id(2));
		expect(chosen(h)).toBe(2);
		h.controller.open(conversation());
		expect(chosen(h)).toBe(2);
		h.controller.open(conversation(), id(4));
		expect(ready(h)).toMatchObject({ older: "loading", selectedMessageId: id(2) });
		await h.answerPage(page([message(4, { sentAt: 4 })]));
		expect(chosen(h)).toBe(4);
		expect(h.pages).toHaveLength(2);
	});

	it("leaves a message that the owner chose while it was looking", async () => {
		const h = harness();
		h.controller.open(conversation(), id(1));
		await h.answerPage(page([message(6), message(5)], cursor(message(5))));
		h.controller.selectMessage(id(5));
		await h.answerPage(page([message(1)]));
		expect(chosen(h)).toBe(5);
		expect(asked(h)).toEqual([5]);
	});

	it("still goes there after a failed start", async () => {
		const h = harness();
		h.controller.open(conversation(), id(2));
		await h.answerPage(new Error("DYTEST"));
		expect(h.controller.getSnapshot().status).toBe("error");
		h.controller.retry();
		await h.answerPage(page([message(3), message(2)]));
		expect(asked(h)).toEqual([2]);
	});
});

describe("messages of the open conversation", () => {
	it("shows the newest page oldest first and opens the newest message", async () => {
		const h = harness();
		expect(h.controller.getSnapshot()).toEqual({ status: "none", conversation: null });
		h.controller.open(conversation());
		expect(h.controller.getSnapshot()).toEqual({
			status: "loading",
			conversation: conversation(),
		});
		expect(h.pages).toMatchObject([{ id: MAIL, before: null }]);
		expect(h.bodies).toHaveLength(0);
		await h.answerPage(page([message(3), message(2)], cursor(message(2))));
		expect(shown(h)).toEqual([2, 3]);
		expect(ready(h)).toMatchObject({ older: "idle", refresh: "idle", selectedMessageId: id(3) });
		expect(ready(h).body).toEqual({ status: "loading", messageId: id(3) });
		await h.answerBody(body(3));
		expect(shownBody(h)).toBe("Body 3");
		expect(Object.isFrozen(ready(h).messages)).toBe(true);
		const { body: state } = ready(h);
		expect(state?.status === "ready" && Object.isFrozen(state.message.body.removals)).toBe(true);
	});

	it("puts older pages before the messages and leaves the open one alone", async () => {
		const h = await opened(cursor(message(1)));
		await h.answerBody(body(3));
		const { messages } = ready(h);
		h.controller.loadOlder();
		expect(ready(h).older).toBe("loading");
		expect(ready(h).messages).toBe(messages);
		expect(h.pages.at(-1)?.before).toBe(cursor(message(1)));
		await h.answerPage(page([message(5, { sentAt: 5 }), message(4, { sentAt: 4 })]));
		expect(shown(h)).toEqual([4, 5, 1, 2, 3]);
		expect(ready(h)).toMatchObject({ older: "none", selectedMessageId: id(3) });
		expect(shownBody(h)).toBe("Body 3");
		expect(asked(h)).toEqual([3]);
	});

	it("shows an empty conversation as it is and opens the first message that arrives", async () => {
		const h = harness();
		h.controller.open(conversation());
		await h.answerPage(page([]));
		expect(ready(h)).toMatchObject({ messages: [], selectedMessageId: null, body: null });
		const result = refetch(h);
		await h.answerPage(page([message(1)]));
		await result;
		expect(ready(h).selectedMessageId).toBe(id(1));
	});

	it.each([
		["another conversation", () => page([message(1, { conversationId: OTHER })])],
		["another account", () => page([message(1, { accountId: id(901) })])],
		["the wrong order", () => page([message(1), message(2)])],
		[
			"a page that lists one twice",
			() => page([message(2), message(1), message(2, { sentAt: 5 })]),
		],
	])("refuses messages of %s and reads them again on retry", async (_name, wrong) => {
		const h = harness();
		h.controller.open(conversation());
		await h.answerPage(wrong());
		expect(h.controller.getSnapshot()).toEqual({ status: "error", conversation: conversation() });
		h.controller.retry();
		expect(h.controller.getSnapshot().status).toBe("loading");
		await h.answerPage(page([message(1)]));
		expect(shown(h)).toEqual([1]);
		expect(asked(h)).toEqual([1]);
	});

	it("stays on the open message when a newer one arrives", async () => {
		const h = await opened();
		await h.answerBody(body(3));
		const result = refetch(h);
		expect(ready(h)).toMatchObject({ refresh: "pending", selectedMessageId: id(3) });
		expect(shownBody(h)).toBe("Body 3");
		await h.answerPage(page([message(4), message(3), message(2), message(1)]));
		expect(await result).toBe("current");
		expect(shown(h)).toEqual([1, 2, 3, 4]);
		expect(ready(h).selectedMessageId).toBe(id(3));
		expect(asked(h)).toEqual([3]);
	});

	it("closes a message that disappears without opening another one", async () => {
		const h = await opened();
		const result = refetch(h);
		await h.answerPage(page([message(2), message(1)]));
		await result;
		expect(ready(h)).toMatchObject({ selectedMessageId: null, body: null });
		expect(h.bodies[0]?.signal?.aborted).toBe(true);
		await h.answerBody(body(3));
		expect(ready(h).body).toBeNull();
		expect(asked(h)).toEqual([3]);
	});

	it("keeps nothing of a conversation that disappears, and shows it again if it comes back", async () => {
		const h = await opened();
		await h.answerBody(body(3));
		h.controller.selectMessage(id(2));
		const result = refetch(h);
		await h.answerPage(new ApiClientError("NOT_FOUND"));
		expect(await result).toBe("current");
		expect(h.controller.getSnapshot()).toEqual({ status: "missing", conversation: conversation() });
		expect(h.bodies[1]?.signal?.aborted).toBe(true);
		await h.answerBody(body(2));
		expect(h.controller.getSnapshot().status).toBe("missing");
		h.controller.selectMessage(id(3));
		expect(asked(h)).toEqual([3, 2]);

		const back = refetch(h);
		expect(h.controller.getSnapshot().status).toBe("missing");
		await h.answerPage(page([message(3)]));
		await back;
		expect(shown(h)).toEqual([3]);
		expect(asked(h)).toEqual([3, 2, 3]);
	});

	it("keeps the messages after a failed refresh and tries again on request", async () => {
		const h = await opened();
		await h.answerBody(body(3));
		const result = refetch(h);
		await h.answerPage(new ApiClientError("UNAVAILABLE"));
		expect(await result).toBe("failed");
		expect(ready(h).refresh).toBe("failed");
		expect(shown(h)).toEqual([1, 2, 3]);
		expect(shownBody(h)).toBe("Body 3");
		h.controller.retry();
		await h.answerPage(page([message(3)]));
		expect(ready(h).refresh).toBe("idle");
		expect(shown(h)).toEqual([3]);
	});
});

describe("body of the selected message", () => {
	it("cancels the former request and asks for the latest choice once that has settled", async () => {
		const h = await opened();
		h.controller.selectMessage(id(2));
		h.controller.selectMessage(id(1));
		expect(h.bodies[0]?.signal?.aborted).toBe(true);
		expect(ready(h).body).toEqual({ status: "loading", messageId: id(1) });
		await yieldEventLoop();
		expect(asked(h)).toEqual([3]);
		await h.answerBody(body(3));
		expect(ready(h).body).toEqual({ status: "loading", messageId: id(1) });
		expect(asked(h)).toEqual([3, 1]);
		await h.answerBody(body(1));
		expect(shownBody(h)).toBe("Body 1");
		// The canceled answer wasn't kept either.
		h.controller.selectMessage(id(3));
		expect(shownBody(h)).toBe("loading");
	});

	it("asks again for a message that is chosen again while its canceled request settles", async () => {
		const h = await opened();
		h.controller.selectMessage(id(2));
		h.controller.selectMessage(id(3));
		await h.answerBody(new ApiClientError("CLIENT_ABORTED"));
		expect(asked(h)).toEqual([3, 3]);
		expect(ready(h).body).toEqual({ status: "loading", messageId: id(3) });
		await h.answerBody(body(3));
		expect(shownBody(h)).toBe("Body 3");
	});

	it("ignores an unknown message and the one that is open already", async () => {
		const h = await opened();
		h.controller.selectMessage(id(9));
		h.controller.selectMessage(id(3));
		expect(h.bodies[0]?.signal?.aborted).toBe(false);
		expect(asked(h)).toEqual([3]);
	});

	it("keeps complete bodies only while the conversation is open", async () => {
		const h = await opened();
		await h.answerBody(body(3));
		h.controller.selectMessage(id(2));
		await h.answerBody(body(2));
		h.controller.selectMessage(id(3));
		expect(shownBody(h)).toBe("Body 3");
		expect(asked(h)).toEqual([3, 2]);

		h.controller.open(null);
		expect(h.controller.getSnapshot()).toEqual({ status: "none", conversation: null });
		h.controller.open(conversation());
		await h.answerPage(page([message(3)]));
		expect(shownBody(h)).toBe("loading");
		expect(asked(h)).toEqual([3, 2, 3]);
	});

	it("passes withheld and shortened bodies on as such and asks for a withheld one again", async () => {
		const h = await opened();
		await h.answerBody(withheld(3));
		expect(ready(h).body).toEqual({ status: "ready", messageId: id(3), message: withheld(3) });
		h.controller.selectMessage(id(2));
		const cut = body(2, {
			body: { ...body(2).body, removals: { ...body(2).body.removals, truncated: 7 } },
		});
		await h.answerBody(cut);
		expect(ready(h).body).toEqual({ status: "ready", messageId: id(2), message: cut });
		h.controller.selectMessage(id(3));
		expect(asked(h)).toEqual([3, 2, 3]);
	});

	it("tells a missing body from one that failed, and reads both again after an event", async () => {
		const h = await opened();
		h.controller.retryBody();
		expect(asked(h)).toEqual([3]);
		await h.answerBody(new ApiClientError("NOT_FOUND"));
		expect(ready(h).body).toEqual({ status: "missing", messageId: id(3) });
		const result = refetch(h);
		await h.answerPage(page([message(3)]));
		await result;
		expect(ready(h).body?.status).toBe("loading");
		await h.answerBody(new ApiClientError("UNAVAILABLE"));
		expect(ready(h).body).toEqual({ status: "error", messageId: id(3) });
		h.controller.retryBody();
		expect(ready(h).body?.status).toBe("loading");
		await h.answerBody(body(3));
		expect(shownBody(h)).toBe("Body 3");
		expect(asked(h)).toEqual([3, 3, 3]);
	});

	it.each([
		["another message", { messageId: id(2) }],
		["another conversation", { conversationId: OTHER }],
		["another account", { accountId: id(901) }],
		["an unknown refusal", { bodyRefusal: "SECRET" as "BUSY" }],
	])("shows no body that belongs to %s", async (_name, wrong) => {
		const h = await opened();
		await h.answerBody(body(3, wrong));
		expect(ready(h).body).toEqual({ status: "error", messageId: id(3) });
	});
});

describe("another conversation and the end", () => {
	it("drops every late answer of the former conversation", async () => {
		const h = await opened(cursor(message(1)));
		h.controller.loadOlder();
		h.controller.open(conversation(OTHER));
		h.controller.open(conversation(OTHER));
		expect(h.controller.getSnapshot()).toEqual({
			status: "loading",
			conversation: conversation(OTHER),
		});
		expect([h.pages.at(-1)?.signal?.aborted, h.bodies.at(-1)?.signal?.aborted]).toEqual([
			true,
			true,
		]);
		await h.answerBody(body(3));
		await h.answerPage(page([message(8, { sentAt: 1 })]));
		expect(h.controller.getSnapshot().status).toBe("loading");
		expect(h.pages.map((request) => request.id)).toEqual([MAIL, MAIL, OTHER]);
		await h.answerPage(page([message(7, { conversationId: OTHER })]));
		expect(shown(h)).toEqual([7]);
		expect(asked(h)).toEqual([3, 7]);
	});

	it("waits for both open requests when it closes and starts nothing afterwards", async () => {
		const h = await opened(cursor(message(1)));
		const result = refetch(h);
		h.controller.selectMessage(id(2));
		const statuses: string[] = [];
		h.controller.subscribe(() => statuses.push(h.controller.getSnapshot().status));
		const closing = h.controller.close();
		expect(h.controller.close()).toBe(closing);
		expect(h.controller.getSnapshot()).toEqual({ status: "closed", conversation: null });
		expect(h.pages.at(-1)?.signal?.aborted).toBe(true);
		let closed = false;
		void closing.then(() => {
			closed = true;
		});
		await h.answerPage(page([message(3)]));
		expect(await result).toBe("failed");
		expect(closed).toBe(false);
		await h.answerBody(body(3));
		expect(closed).toBe(true);

		h.controller.open(conversation(OTHER));
		h.controller.selectMessage(id(1));
		h.controller.loadOlder();
		h.controller.retry();
		h.controller.retryBody();
		expect(await refetch(h)).toBe("failed");
		expect(h.pages).toHaveLength(2);
		expect(asked(h)).toEqual([3]);
		expect(statuses).toEqual(["closed"]);
	});
});
