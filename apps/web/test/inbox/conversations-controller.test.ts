import { setImmediate as yieldEventLoop } from "node:timers/promises";
import { ApiClientError } from "@draftyak/client";
import { Conversation } from "@draftyak/protocol/entities/conversation";
import type { ConversationPage } from "@draftyak/protocol/inbox-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type ConversationsController,
	type ConversationsSnapshot,
	createConversationsController,
} from "../../src/inbox/conversations-controller.ts";

const id = (value: number): string => String(value).padStart(26, "0");
const FIRST = id(900);
const SECOND = id(901);

function row(value: number, at = value * 10, overrides: Record<string, unknown> = {}) {
	return Conversation.parse({
		channel: "email",
		id: id(value),
		accountId: FIRST,
		workspaceId: null,
		assigneeUserId: null,
		archived: false,
		read: false,
		lastMessageAt: at,
		threadId: `thread-${value}`,
		subject: { untrusted: true, text: `Subject ${value}` },
		labelIds: [],
		...overrides,
	});
}
const cursor = (of: Conversation): string => `${of.lastMessageAt}.${of.id}`;
function page(rows: readonly Conversation[], nextBefore: string | null = null): ConversationPage {
	return { accountId: rows[0]?.accountId ?? FIRST, conversations: rows, nextBefore };
}

interface Request {
	readonly accountId: string;
	readonly before: string | null | undefined;
	readonly signal: AbortSignal | undefined;
	readonly resolve: (value: ConversationPage) => void;
	readonly reject: (reason: unknown) => void;
}
interface Harness {
	readonly controller: ConversationsController;
	readonly requests: Request[];
	/** Answers the request that is waiting and lets the controller take it in. */
	answer(value: ConversationPage | Error): Promise<void>;
}
const harnesses: Harness[] = [];

function harness(): Harness {
	const requests: Request[] = [];
	const controller = createConversationsController({
		pageConversations(accountId, before, options) {
			const { promise, resolve, reject } = Promise.withResolvers<ConversationPage>();
			requests.push({ accountId, before, signal: options?.signal, resolve, reject });
			return promise;
		},
	});
	const value: Harness = {
		controller,
		requests,
		async answer(result) {
			const request = requests.at(-1);
			if (request === undefined) throw new Error("Expected a request");
			if (result instanceof Error) request.reject(result);
			else request.resolve(result);
			await yieldEventLoop();
		},
	};
	harnesses.push(value);
	return value;
}
function ready(h: Harness): Extract<ConversationsSnapshot, { status: "ready" }> {
	const snapshot = h.controller.getSnapshot();
	if (snapshot.status !== "ready") throw new Error(`Expected rows, not ${snapshot.status}`);
	return snapshot;
}
const shown = (h: Harness): number[] => ready(h).conversations.map((entry) => Number(entry.id));
/** Two pages of the first account: 5, 4 and 3, 2, with older ones behind them. */
async function twoPages(): Promise<Harness> {
	const h = harness();
	h.controller.selectAccount(FIRST);
	await h.answer(page([row(5), row(4)], cursor(row(4))));
	h.controller.loadOlder();
	await h.answer(page([row(3), row(2)], cursor(row(2))));
	expect(shown(h)).toEqual([5, 4, 3, 2]);
	return h;
}
function refetch(h: Harness, abort = new AbortController()): Promise<"current" | "failed"> {
	return h.controller.refetch(abort.signal).then(
		() => "current",
		() => "failed",
	);
}
function deeplyFrozen(value: unknown): boolean {
	return (
		typeof value !== "object" ||
		value === null ||
		(Object.isFrozen(value) && Object.values(value).every(deeplyFrozen))
	);
}

afterEach(async () => {
	for (const h of harnesses.splice(0)) {
		const closing = h.controller.close();
		for (const request of h.requests) request.reject(new Error("Test finished"));
		await closing;
	}
});

describe("conversations of the selected account", () => {
	it("starts without a request and reads the newest page of the chosen account", async () => {
		const h = harness();
		expect(h.controller.getSnapshot()).toEqual({ status: "idle", accountId: null });
		await yieldEventLoop();
		expect(h.requests).toHaveLength(0);

		h.controller.selectAccount(FIRST);
		h.controller.selectAccount(FIRST);
		expect(h.controller.getSnapshot()).toEqual({ status: "loading", accountId: FIRST });
		expect(h.requests).toMatchObject([{ accountId: FIRST, before: null }]);
		await h.answer(page([row(2), row(1)]));
		expect(ready(h)).toMatchObject({ accountId: FIRST, older: "none", refresh: "idle" });
		expect(shown(h)).toEqual([2, 1]);
		h.controller.loadOlder();
		expect(h.requests).toHaveLength(1);
	});

	it("adds older pages on request, one at a time and every row once", async () => {
		const h = harness();
		h.controller.selectAccount(FIRST);
		await h.answer(page([row(5), row(4)], cursor(row(4))));
		expect(ready(h).older).toBe("idle");

		h.controller.loadOlder();
		h.controller.loadOlder();
		expect(ready(h).older).toBe("loading");
		expect(shown(h)).toEqual([5, 4]);
		expect(h.requests.map(({ before }) => before)).toEqual([null, cursor(row(4))]);
		// Row 5 lost its newest message since the first page and is listed further down now.
		await h.answer(page([row(3), row(5, 25), row(2)]));
		expect(shown(h)).toEqual([4, 3, 5, 2]);
		expect(ready(h).older).toBe("none");
	});

	it("lets the id decide between rows of the same instant", async () => {
		const h = harness();
		h.controller.selectAccount(FIRST);
		await h.answer(page([row(5), row(4, 40)], cursor(row(4, 40))));
		h.controller.loadOlder();
		await h.answer(page([row(3, 40), row(2)], cursor(row(2))));
		expect(ready(h).older).toBe("idle");
		expect(shown(h)).toEqual([5, 4, 3, 2]);
		const result = refetch(h);
		await h.answer(page([row(5), row(4, 40)], cursor(row(4, 40))));
		expect(await result).toBe("current");
		expect(shown(h)).toEqual([5, 4, 3, 2]);
	});

	it("keeps the rows when an older page fails and asks for the same page again", async () => {
		const h = harness();
		h.controller.selectAccount(FIRST);
		await h.answer(page([row(5), row(4)], cursor(row(4))));
		h.controller.loadOlder();
		await h.answer(new ApiClientError("UNAVAILABLE"));
		expect(ready(h).older).toBe("failed");
		expect(shown(h)).toEqual([5, 4]);
		h.controller.loadOlder();
		expect(ready(h).older).toBe("loading");
		expect(h.requests.at(-1)?.before).toBe(cursor(row(4)));
		await h.answer(page([row(3)]));
		expect(shown(h)).toEqual([5, 4, 3]);
	});

	it("refuses an older page that isn't older instead of asking forever", async () => {
		const h = harness();
		h.controller.selectAccount(FIRST);
		await h.answer(page([row(5), row(4)], cursor(row(4))));
		h.controller.loadOlder();
		await h.answer(page([row(5), row(4)], cursor(row(4))));
		expect(ready(h).older).toBe("failed");
		expect(shown(h)).toEqual([5, 4]);
		expect(h.requests).toHaveLength(2);
	});

	it("goes on after an empty page that isn't the end, but not without a limit", async () => {
		const h = harness();
		h.controller.selectAccount(FIRST);
		await h.answer(page([], "90.00000000000000000000000090"));
		expect(h.controller.getSnapshot().status).toBe("loading");
		expect(h.requests.at(-1)?.before).toBe("90.00000000000000000000000090");
		await h.answer(page([row(1)]));
		expect(shown(h)).toEqual([1]);

		h.controller.selectAccount(SECOND);
		await yieldEventLoop();
		for (let count = 0; count < 20; count++)
			await h.answer({ ...page([], `${99 - count}.${id(9)}`), accountId: SECOND });
		expect(h.controller.getSnapshot()).toEqual({ status: "error", accountId: SECOND });
		expect(h.requests).toHaveLength(22);
	});

	it.each([
		["a refusal", (): unknown => new ApiClientError("FORBIDDEN")],
		["a page of another account", (): unknown => ({ ...page([]), accountId: SECOND })],
		["rows of another account", (): unknown => page([row(2), row(1, 1, { accountId: SECOND })])],
		["a wrong order", (): unknown => page([row(1), row(2)])],
		["a row that is listed twice", (): unknown => page([row(2), row(1), row(2, 5)])],
		["an answer that isn't a page", (): unknown => ({ conversations: [] })],
	])("shows an error after %s and starts over on retry", async (_name, outcome) => {
		const h = harness();
		h.controller.selectAccount(FIRST);
		h.controller.retry();
		expect(h.requests).toHaveLength(1);
		await h.answer(outcome() as ConversationPage | Error);
		expect(h.controller.getSnapshot()).toEqual({ status: "error", accountId: FIRST });
		h.controller.loadOlder();
		expect(h.requests).toHaveLength(1);
		h.controller.retry();
		expect(h.controller.getSnapshot()).toEqual({ status: "loading", accountId: FIRST });
		await h.answer(page([row(1)]));
		expect(shown(h)).toEqual([1]);
	});

	it("says that the hub has no list for the account, without failing the refresh", async () => {
		const h = harness();
		const missing = { status: "missing", accountId: FIRST };
		h.controller.selectAccount(FIRST);
		await h.answer(new ApiClientError("NOT_FOUND"));
		expect(h.controller.getSnapshot()).toEqual(missing);
		const result = refetch(h);
		await h.answer(page([row(1)], cursor(row(1))));
		expect(await result).toBe("current");
		expect(shown(h)).toEqual([1]);

		const gone = refetch(h);
		await h.answer(new ApiClientError("NOT_FOUND"));
		expect(await gone).toBe("current");
		expect(h.controller.getSnapshot()).toEqual(missing);

		h.controller.retry();
		expect(h.controller.getSnapshot()).toEqual({ status: "loading", accountId: FIRST });
		await h.answer(page([row(2)]));
		expect(shown(h)).toEqual([2]);
	});
});

describe("another account", () => {
	it("cancels the former request, drops its late answer and only then asks for the new one", async () => {
		const h = harness();
		h.controller.selectAccount(FIRST);
		h.controller.selectAccount(SECOND);
		expect(h.controller.getSnapshot()).toEqual({ status: "loading", accountId: SECOND });
		expect(h.requests[0]?.signal?.aborted).toBe(true);
		await yieldEventLoop();
		expect(h.requests).toHaveLength(1);

		await h.answer(page([row(5)]));
		expect(h.controller.getSnapshot()).toEqual({ status: "loading", accountId: SECOND });
		expect(h.requests.map(({ accountId }) => accountId)).toEqual([FIRST, SECOND]);
		await h.answer(page([row(7, 70, { accountId: SECOND })]));
		expect(ready(h).accountId).toBe(SECOND);
		expect(shown(h)).toEqual([7]);
	});

	it("takes nothing over from the former account, whenever the choice changes", async () => {
		for (const older of [false, true]) {
			for (let steps = 0; steps <= 20; steps++) {
				const h = harness();
				h.controller.selectAccount(FIRST);
				if (older) {
					await h.answer(page([row(5)], cursor(row(5))));
					h.controller.loadOlder();
				}
				h.requests.at(-1)?.resolve(page([row(4)]));
				for (let step = 0; step < steps; step++) await Promise.resolve();
				h.controller.selectAccount(SECOND);
				await yieldEventLoop();
				expect(h.controller.getSnapshot()).toEqual({ status: "loading", accountId: SECOND });
			}
		}
	});

	it("reads an account afresh when it comes back before its first answer", async () => {
		const h = harness();
		h.controller.selectAccount(FIRST);
		h.controller.selectAccount(SECOND);
		h.controller.selectAccount(FIRST);
		const published: string[] = [];
		h.controller.subscribe(() => published.push(h.controller.getSnapshot().status));
		await h.answer(new ApiClientError("CLIENT_ABORTED"));
		expect(published).toEqual(["loading"]);
		expect(h.requests.map(({ accountId }) => accountId)).toEqual([FIRST, FIRST]);
		await h.answer(page([row(1)]));
		expect(shown(h)).toEqual([1]);
	});

	it("forgets the rows of the former account at once and with no account", async () => {
		const h = await twoPages();
		h.controller.loadOlder();
		h.controller.selectAccount(null);
		expect(h.controller.getSnapshot()).toEqual({ status: "idle", accountId: null });
		await h.answer(page([row(1)]));
		expect(h.controller.getSnapshot()).toEqual({ status: "idle", accountId: null });
		expect(h.requests).toHaveLength(3);

		h.controller.selectAccount(FIRST);
		await h.answer(page([row(5), row(4)], cursor(row(4))));
		expect(ready(h).older).toBe("idle");
		expect(shown(h)).toEqual([5, 4]);
	});
});

describe("refresh after an event", () => {
	it("keeps the old rows meanwhile and joins the new first page with them", async () => {
		const h = await twoPages();
		const before = ready(h).conversations;
		const result = refetch(h);
		expect(ready(h)).toMatchObject({ refresh: "pending", older: "idle" });
		expect(ready(h).conversations).toBe(before);
		expect(h.requests.at(-1)?.before).toBeNull();
		await h.answer(page([row(6), row(5, 50, { read: true })], cursor(row(5))));
		expect(await result).toBe("current");
		expect(shown(h)).toEqual([6, 5, 4, 3, 2]);
		expect(ready(h)).toMatchObject({ refresh: "idle", older: "idle" });
		expect(ready(h).conversations[1]?.read).toBe(true);
	});

	it("shows a conversation that moved to the top once", async () => {
		const h = await twoPages();
		const result = refetch(h);
		await h.answer(page([row(3, 60), row(5), row(4)], cursor(row(4))));
		await result;
		expect(shown(h)).toEqual([3, 5, 4, 2]);
		expect(ready(h).conversations[0]?.lastMessageAt).toBe(60);
	});

	it("drops a row that the new first page would have to show", async () => {
		const h = await twoPages();
		const result = refetch(h);
		await h.answer(page([row(5), row(3)], cursor(row(3))));
		await result;
		expect(shown(h)).toEqual([5, 3, 2]);
	});

	it("takes the first page alone when it is everything", async () => {
		const h = await twoPages();
		const result = refetch(h);
		await h.answer(page([row(5), row(3)]));
		await result;
		expect(shown(h)).toEqual([5, 3]);
		expect(ready(h).older).toBe("none");
	});

	it.each([
		["only new rows", () => [row(9), row(8)]],
		["a known row that moved, but no row at its old place", () => [row(2, 95), row(9), row(8)]],
		["an unknown row at its end", () => [row(5), row(8, 45)]],
		["a known row that moved to its end", () => [row(9), row(2, 85)]],
	])("starts again from a first page with %s", async (_name, rows) => {
		const h = await twoPages();
		const fresh = rows();
		const last = fresh.at(-1);
		if (last === undefined) throw new Error("Expected rows");
		const result = refetch(h);
		await h.answer(page(fresh, cursor(last)));
		expect(await result).toBe("current");
		expect(ready(h).conversations).toEqual(fresh);
		expect(ready(h)).toMatchObject({ refresh: "idle", older: "idle" });
		h.controller.loadOlder();
		expect(h.requests.at(-1)?.before).toBe(cursor(last));
	});

	it("finds mail that arrived between known rows, and one press still shows something older", async () => {
		const h = await twoPages();
		const result = refetch(h);
		await h.answer(page([row(6), row(5)], cursor(row(5))));
		await result;
		h.controller.loadOlder();
		await h.answer(page([row(7, 45), row(4)], cursor(row(4))));
		expect(ready(h).older).toBe("loading");
		expect(shown(h)).toEqual([6, 5, 7, 4, 3, 2]);
		// Row 3 is gone, so it isn't in the page that covers its place.
		await h.answer(page([row(2)], cursor(row(2))));
		expect(shown(h)).toEqual([6, 5, 7, 4, 2]);
		expect(ready(h).older).toBe("loading");
		await h.answer(page([row(1)]));
		expect(shown(h)).toEqual([6, 5, 7, 4, 2, 1]);
		expect(ready(h).older).toBe("none");
		expect(h.requests.slice(3).map(({ before }) => before)).toEqual([
			cursor(row(5)),
			cursor(row(4)),
			cursor(row(2)),
		]);
	});

	it("keeps the rows after a failure and refreshes again on request", async () => {
		const h = await twoPages();
		h.controller.retry();
		expect(h.requests).toHaveLength(2);
		const result = refetch(h);
		await h.answer(new ApiClientError("UNAVAILABLE"));
		expect(await result).toBe("failed");
		expect(shown(h)).toEqual([5, 4, 3, 2]);
		expect(ready(h).refresh).toBe("failed");
		h.controller.retry();
		expect(ready(h).refresh).toBe("pending");
		await h.answer(page([row(6), row(5)], cursor(row(5))));
		expect(ready(h).refresh).toBe("idle");
		expect(shown(h)).toEqual([6, 5, 4, 3, 2]);
	});

	it("waits for an older page that is already on its way, and the other way round", async () => {
		const h = await twoPages();
		h.controller.loadOlder();
		const first = refetch(h);
		expect(ready(h)).toMatchObject({ older: "loading", refresh: "pending" });
		expect(h.requests).toHaveLength(3);
		await h.answer(page([row(1)], cursor(row(1))));
		expect(shown(h)).toEqual([5, 4, 3, 2, 1]);
		expect(h.requests.at(-1)?.before).toBeNull();

		h.controller.loadOlder();
		expect(ready(h)).toMatchObject({ older: "loading", refresh: "pending" });
		expect(h.requests).toHaveLength(4);
		await h.answer(page([row(9), row(8)], cursor(row(8))));
		expect(await first).toBe("current");
		expect(h.requests.at(-1)?.before).toBe(cursor(row(8)));

		const second = refetch(h);
		expect(await refetch(h)).toBe("failed");
		await h.answer(page([row(5)], cursor(row(5))));
		await h.answer(page([row(9), row(8)], cursor(row(8))));
		expect(await second).toBe("current");
		expect(shown(h)).toEqual([9, 8, 5]);
		expect(h.requests).toHaveLength(6);
	});

	it("ends with its signal: a waiting refresh never starts, a running one leaves the rows", async () => {
		const h = await twoPages();
		h.controller.loadOlder();
		const waiting = new AbortController();
		const canceled = refetch(h, waiting);
		waiting.abort();
		expect(await canceled).toBe("failed");
		expect(ready(h).refresh).toBe("idle");
		await h.answer(page([row(1)], cursor(row(1))));
		expect(h.requests).toHaveLength(3);

		const running = new AbortController();
		const result = refetch(h, running);
		running.abort();
		expect(h.requests.at(-1)?.signal?.aborted).toBe(true);
		await h.answer(page([row(9)], cursor(row(9))));
		expect(await result).toBe("failed");
		expect(shown(h)).toEqual([5, 4, 3, 2, 1]);
		expect(ready(h).refresh).toBe("failed");
		expect(await refetch(h, running)).toBe("failed");
		expect(h.requests).toHaveLength(4);
	});

	it("has nothing to do without an account or for a former one", async () => {
		const h = harness();
		expect(await refetch(h)).toBe("current");
		expect(h.requests).toHaveLength(0);
		h.controller.selectAccount(FIRST);
		await h.answer(page([row(1)]));
		const running = refetch(h);
		h.controller.selectAccount(SECOND);
		const waiting = refetch(h);
		h.controller.selectAccount(null);
		expect(await waiting).toBe("current");
		await h.answer(new ApiClientError("CLIENT_ABORTED"));
		expect(await running).toBe("current");
	});
});

describe("the end and the subscribers", () => {
	it("waits for the open request when it closes and starts nothing afterwards", async () => {
		const h = await twoPages();
		const running = refetch(h);
		h.controller.loadOlder();
		const statuses: string[] = [];
		h.controller.subscribe(() => statuses.push(h.controller.getSnapshot().status));
		const closing = h.controller.close();
		expect(h.controller.close()).toBe(closing);
		expect(h.controller.getSnapshot()).toEqual({ status: "closed", accountId: null });
		expect(h.requests.at(-1)?.signal?.aborted).toBe(true);
		let closed = false;
		void closing.then(() => {
			closed = true;
		});
		await yieldEventLoop();
		expect(closed).toBe(false);

		h.controller.selectAccount(SECOND);
		h.controller.loadOlder();
		h.controller.retry();
		expect(await refetch(h)).toBe("failed");
		await h.answer(page([row(9)], cursor(row(9))));
		expect(closed).toBe(true);
		expect(await running).toBe("failed");
		expect(h.requests).toHaveLength(3);
		expect(statuses).toEqual(["closed"]);
		const late = vi.fn();
		h.controller.subscribe(late)();
		expect(late).not.toHaveBeenCalled();
	});

	it("publishes frozen snapshots that share nothing with the client's answer", async () => {
		const h = harness();
		h.controller.selectAccount(FIRST);
		const answer = page([row(1)], cursor(row(1)));
		await h.answer(answer);
		expect(ready(h).conversations).toEqual(answer.conversations);
		expect(ready(h).conversations[0]).not.toBe(answer.conversations[0]);
		expect(deeplyFrozen(h.controller.getSnapshot())).toBe(true);
	});

	it("tells every subscriber, whatever another one does", async () => {
		const h = harness();
		const removed = vi.fn();
		const kept = vi.fn();
		h.controller.subscribe(() => {
			stop();
			throw new Error("Broken subscriber");
		});
		h.controller.subscribe(async () => {
			throw new Error("Broken subscriber");
		});
		const stop = h.controller.subscribe(removed);
		h.controller.subscribe(kept);
		h.controller.selectAccount(FIRST);
		await h.answer(page([row(1)]));
		expect(removed).not.toHaveBeenCalled();
		expect(kept).toHaveBeenCalledTimes(2);
	});
});
