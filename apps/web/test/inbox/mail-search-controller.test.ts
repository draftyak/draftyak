import { setImmediate as yieldEventLoop } from "node:timers/promises";
import { ApiClientError, type ApiMailSearchHit, type ApiMailSearchPage } from "@draftyak/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createMailSearchController,
	type MailSearchController,
	type MailSearchSnapshot,
	SEARCH_PAUSE_MS,
} from "../../src/inbox/mail-search-controller.ts";

const id = (value: number): string => String(value).padStart(26, "0");
const FIRST = id(900);
const SECOND = id(901);

function hit(value: number, sentAt = value * 10): ApiMailSearchHit {
	return {
		messageId: id(value),
		sentAt,
		conversation: {
			channel: "email",
			id: id(1),
			accountId: FIRST,
			workspaceId: null,
			assigneeUserId: null,
			archived: false,
			read: true,
			lastMessageAt: 10_000,
			threadId: "thread",
			subject: { untrusted: true, text: `Subject ${value}` },
			labelIds: [],
		},
		place: null,
	};
}
const cursor = (value: number): string => `${value * 10}.${id(value)}.${"0".repeat(32)}`;
const page = (values: readonly number[], changes: Partial<ApiMailSearchPage> = {}) => ({
	accountId: FIRST,
	hits: values.map((value) => hit(value)),
	nextBefore: null,
	oldestAt: 5,
	complete: true,
	...changes,
});

interface Request {
	readonly asked: readonly [accountId: string, query: string, before: string | null | undefined];
	readonly signal: AbortSignal | undefined;
	readonly resolve: (value: ApiMailSearchPage) => void;
	readonly reject: (reason: unknown) => void;
}
let requests: Request[];
let controller: MailSearchController;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	requests = [];
	controller = createMailSearchController({
		searchMail(accountId, query, before, options) {
			const { promise, resolve, reject } = Promise.withResolvers<ApiMailSearchPage>();
			requests.push({
				asked: [accountId, query, before],
				signal: options?.signal,
				resolve,
				reject,
			});
			return promise;
		},
	});
	controller.selectAccount(FIRST);
});
afterEach(async () => {
	const closing = controller.close();
	for (const request of requests) request.reject(new Error("Test finished"));
	await closing;
	vi.useRealTimers();
});

const asked = () => requests.map((request) => request.asked);
async function answer(value: ApiMailSearchPage | Error): Promise<void> {
	const request = requests.at(-1);
	if (request === undefined) throw new Error("Expected a request");
	if (value instanceof Error) request.reject(value);
	else request.resolve(value);
	await yieldEventLoop();
}
function ready(): Extract<MailSearchSnapshot, { status: "ready" }> {
	const snapshot = controller.getSnapshot();
	if (snapshot.status !== "ready") throw new Error(`Expected hits, not ${snapshot.status}`);
	return snapshot;
}
const found = (): number[] => ready().hits.map((entry) => Number(entry.id));
/** Types a text and waits until the hub is asked. */
async function searched(text: string, value: ApiMailSearchPage): Promise<void> {
	controller.setText(text);
	vi.advanceTimersByTime(SEARCH_PAUSE_MS);
	await answer(value);
}

describe("typing a search", () => {
	it("asks the hub once the owner pauses, and keeps the text as it was typed", async () => {
		expect(controller.getSnapshot()).toEqual({ status: "none", accountId: FIRST, text: "" });
		for (const text of ["p", "pa", " par"]) {
			controller.setText(text);
			vi.advanceTimersByTime(SEARCH_PAUSE_MS - 1);
			expect(controller.getSnapshot()).toEqual({ status: "searching", accountId: FIRST, text });
		}
		expect(asked()).toEqual([]);
		vi.advanceTimersByTime(1);
		expect(asked()).toEqual([[FIRST, "par", null]]);
		await answer(page([3, 2]));
		expect(ready()).toMatchObject({
			text: " par",
			older: "none",
			refresh: "idle",
			oldestAt: 5,
			complete: true,
		});
		expect(found()).toEqual([3, 2]);
		expect(Object.isFrozen(ready().hits[0]?.conversation)).toBe(true);
	});

	it("sends composed text on one line", async () => {
		controller.setText(`  zoe\u0308 \n\t parcel${String.fromCharCode(0xd800)} `);
		vi.advanceTimersByTime(SEARCH_PAUSE_MS);
		expect(asked()).toEqual([[FIRST, `zo\u00eb parcel\ufffd`, null]]);
	});

	it("keeps the last hits until the next ones are asked for, and drops a late answer", async () => {
		await searched("par", page([3, 2]));
		controller.setText("parc");
		expect(found()).toEqual([3, 2]);
		vi.advanceTimersByTime(SEARCH_PAUSE_MS);
		expect(controller.getSnapshot().status).toBe("searching");
		controller.setText("parce");
		vi.advanceTimersByTime(SEARCH_PAUSE_MS);
		expect(requests[1]?.signal?.aborted).toBe(true);
		requests[1]?.resolve(page([9]));
		await yieldEventLoop();
		expect(controller.getSnapshot()).toMatchObject({ status: "searching", text: "parce" });
		expect(asked().at(-1)).toEqual([FIRST, "parce", null]);
		await answer(page([3]));
		expect(found()).toEqual([3]);
	});

	it("doesn't ask again for the same words", async () => {
		await searched("par", page([3]));
		controller.setText("par ");
		vi.advanceTimersByTime(SEARCH_PAUSE_MS);
		expect(asked()).toHaveLength(1);
		expect(ready().text).toBe("par ");
	});

	it("ends at once without a word, and stops the request", async () => {
		controller.setText("par");
		vi.advanceTimersByTime(SEARCH_PAUSE_MS);
		controller.setText("");
		expect(controller.getSnapshot()).toEqual({ status: "none", accountId: FIRST, text: "" });
		expect(requests[0]?.signal?.aborted).toBe(true);
		controller.setText(" .-");
		expect(controller.getSnapshot()).toMatchObject({ status: "unsearchable", text: " .-" });
		controller.setText("  ");
		expect(controller.getSnapshot().status).toBe("none");
		vi.advanceTimersByTime(SEARCH_PAUSE_MS * 2);
		expect(asked()).toHaveLength(1);
	});

	it("starts empty for another account", async () => {
		await searched("par", page([3]));
		controller.setText("parcel");
		controller.selectAccount(SECOND);
		expect(controller.getSnapshot()).toEqual({ status: "none", accountId: SECOND, text: "" });
		vi.advanceTimersByTime(SEARCH_PAUSE_MS);
		expect(asked()).toHaveLength(1);
		controller.selectAccount(null);
		controller.setText("parcel");
		expect(controller.getSnapshot()).toEqual({ status: "none", accountId: null, text: "" });
		vi.advanceTimersByTime(SEARCH_PAUSE_MS);
		expect(asked()).toHaveLength(1);
	});
});

describe("what the hub answers", () => {
	it("goes on with older mail behind the last hit", async () => {
		await searched("par", page([5, 4], { nextBefore: cursor(4), complete: false }));
		expect(ready()).toMatchObject({ older: "idle", complete: false });
		controller.loadOlder();
		expect(asked().at(-1)).toEqual([FIRST, "par", cursor(4)]);
		await answer(page([3], { oldestAt: 7 }));
		expect(found()).toEqual([5, 4, 3]);
		expect(ready()).toMatchObject({ older: "none", oldestAt: 7, complete: true });
	});

	it("tells a query that the hub refuses from a hub that fails", async () => {
		controller.setText("one two");
		vi.advanceTimersByTime(SEARCH_PAUSE_MS);
		await answer(new ApiClientError("INVALID_REQUEST"));
		expect(controller.getSnapshot()).toMatchObject({ status: "refused", text: "one two" });
		for (const [code, status] of [
			["UNAVAILABLE", "error"],
			["NOT_FOUND", "missing"],
		] as const) {
			controller.setText(`one ${code}`);
			vi.advanceTimersByTime(SEARCH_PAUSE_MS);
			await answer(new ApiClientError(code));
			expect(controller.getSnapshot().status).toBe(status);
		}
		controller.retry();
		expect(controller.getSnapshot().status).toBe("searching");
		await answer(page([1]));
		expect(found()).toEqual([1]);
	});

	it("keeps the hits when older mail can't be read", async () => {
		await searched("par", page([5], { nextBefore: cursor(5) }));
		controller.loadOlder();
		await answer(new ApiClientError("INVALID_REQUEST"));
		expect(ready()).toMatchObject({ older: "failed" });
		expect(found()).toEqual([5]);
	});

	it("searches again when something changed, and asks nothing without a search", async () => {
		await controller.refetch(new AbortController().signal);
		expect(asked()).toEqual([]);
		await searched("par", page([3]));
		const refreshed = controller.refetch(new AbortController().signal);
		expect(ready().refresh).toBe("pending");
		await answer(page([4, 3]));
		await refreshed;
		expect(found()).toEqual([4, 3]);
	});
});

it("forgets everything when it ends", async () => {
	await searched("par", page([3]));
	controller.setText("parcel");
	const seen = vi.fn();
	controller.subscribe(seen);
	await controller.close();
	expect(controller.getSnapshot()).toEqual({ status: "closed", accountId: null, text: "" });
	expect(seen).toHaveBeenCalledTimes(1);
	controller.setText("more");
	controller.selectAccount(SECOND);
	vi.advanceTimersByTime(SEARCH_PAUSE_MS);
	expect(asked()).toHaveLength(1);
	expect(controller.getSnapshot().text).toBe("");
});
