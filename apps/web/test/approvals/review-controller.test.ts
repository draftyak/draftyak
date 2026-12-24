// @vitest-environment node
import { setImmediate as settle } from "node:timers/promises";
import { ApiClientError } from "@draftyak/client";
import type { SendReview } from "@draftyak/protocol/device-api";
import type { OutboxItem } from "@draftyak/protocol/entities/outbox";
import type { OutboxPage } from "@draftyak/protocol/inbox-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReviewReaders } from "../../src/approvals/review-client.ts";
import {
	createReviewController,
	MAX_PROPOSAL_PAGES,
	MAX_PROPOSALS,
	ReviewRefetchError,
} from "../../src/approvals/review-controller.ts";
import {
	ACCOUNT_A,
	ACCOUNT_B,
	type Harness,
	id,
	page,
	proposal,
	RUNNING,
	reviewHarness,
	reviewOf,
} from "./proposal-fixture.ts";

const harnesses: Harness[] = [];

function harness(): Harness {
	const created = reviewHarness();
	harnesses.push(created);
	return created;
}

/** Selects an account and answers its first load. */
async function loaded(
	items: readonly OutboxItem[],
	{ more = false, accountId = ACCOUNT_A } = {},
): Promise<Harness> {
	const h = harness();
	h.controller.select(accountId);
	await settle();
	h.pages.next().resolve(page(items, more, accountId));
	h.statuses.next().resolve(RUNNING);
	await settle();
	expect(h.controller.getSnapshot().status).toBe("ready");
	return h;
}

const shownIds = (h: Harness): string[] => h.controller.getSnapshot().items.map((item) => item.id);
const range = (from: number, to: number): number[] =>
	Array.from({ length: from - to + 1 }, (_, index) => from - index);
const proposals = (from: number, to: number): OutboxItem[] =>
	range(from, to).map((sequence) => proposal(sequence));

afterEach(async () => {
	for (const created of harnesses.splice(0)) await created.end();
	vi.restoreAllMocks();
});

describe("proposals of the selected account", () => {
	it("reads the newest page and the scheduling status once and freezes what it shows", async () => {
		const h = harness();
		expect(h.controller.getSnapshot()).toMatchObject({ status: "idle", accountId: null });
		h.controller.select(ACCOUNT_A);
		h.controller.select(ACCOUNT_A);
		expect(h.controller.getSnapshot()).toMatchObject({ status: "loading", items: [] });
		await settle();
		expect(h.pages.keys).toEqual([`${ACCOUNT_A} null`]);
		expect(h.statuses.keys).toEqual(["status"]);
		h.pages.next().resolve(page(proposals(3, 1)));
		h.statuses.next().resolve({ ...RUNNING });
		await settle();
		const snapshot = h.controller.getSnapshot();
		expect(snapshot).toMatchObject({
			status: "ready",
			accountId: ACCOUNT_A,
			older: "none",
			scheduling: RUNNING,
			proposalsRead: { running: false, failed: false },
			schedulingRead: { running: false, failed: false },
		});
		expect(shownIds(h)).toEqual([id(3), id(2), id(1)]);
		for (const value of [
			snapshot,
			snapshot.items,
			snapshot.items[0],
			snapshot.items[0]?.proposedBy,
			snapshot.details,
			snapshot.scheduling,
			snapshot.proposalsRead,
		])
			expect(Object.isFrozen(value)).toBe(true);
		expect(h.reviews.all).toHaveLength(0);
	});

	it.each([
		[
			"a page of another account",
			page([proposal(1, {}, { accountId: ACCOUNT_B })], false, ACCOUNT_B),
		],
		[
			"a foreign row in the right page",
			page([proposal(2), proposal(1, {}, { accountId: ACCOUNT_B })]),
		],
		["rows in the wrong order", page([proposal(1), proposal(2)])],
		["a repeated row", page([proposal(1), proposal(1)])],
		["an unreadable row", page([{ ...proposal(1), rev: 0 }])],
		["a page without rows", { accountId: ACCOUNT_A } as OutboxPage],
	])("shows nothing of %s", async (_name, answer) => {
		const h = harness();
		h.controller.select(ACCOUNT_A);
		await settle();
		h.pages.next().resolve(answer);
		await settle();
		expect(h.controller.getSnapshot()).toMatchObject({ status: "error", items: [] });
		h.controller.retry();
		expect(h.controller.getSnapshot().status).toBe("loading");
		await settle();
		h.pages.next().resolve(page([proposal(1)]));
		await settle();
		expect(shownIds(h)).toEqual([id(1)]);
	});

	it("drops the former account's late answers and waits until its request has ended", async () => {
		const h = harness();
		h.controller.select(ACCOUNT_A);
		await settle();
		const former = h.pages.next();
		const formerStatus = h.statuses.next();
		h.controller.select(ACCOUNT_B);
		expect(former.signal.aborted).toBe(true);
		expect(formerStatus.signal.aborted).toBe(true);
		await settle();
		expect(h.pages.all).toHaveLength(1);
		expect(h.statuses.all).toHaveLength(1);
		former.resolve(page([proposal(1)]));
		formerStatus.resolve({ ...RUNNING, syncPaused: true });
		await settle();
		expect(h.controller.getSnapshot()).toMatchObject({
			status: "loading",
			accountId: ACCOUNT_B,
			items: [],
			scheduling: null,
		});
		expect(h.pages.keys).toEqual([`${ACCOUNT_A} null`, `${ACCOUNT_B} null`]);
		h.pages.next().resolve(page([proposal(5, {}, { accountId: ACCOUNT_B })], false, ACCOUNT_B));
		await settle();
		expect(shownIds(h)).toEqual([id(5)]);
		expect(h.pages.peak).toBe(1);
		expect(h.statuses.peak).toBe(1);
	});

	it("asks for nothing without an account or with an unreadable one", async () => {
		const h = harness();
		h.controller.select("not-an-account");
		h.controller.select(null);
		await h.controller.refetch(new AbortController().signal);
		h.controller.retry();
		h.controller.loadOlder();
		await settle();
		expect([...h.pages.all, ...h.statuses.all, ...h.reviews.all]).toEqual([]);
		expect(h.controller.getSnapshot().status).toBe("idle");
	});

	it("forgets the rows when no account is selected any more", async () => {
		const h = await loaded(proposals(2, 1));
		h.controller.select(null);
		expect(h.controller.getSnapshot()).toMatchObject({
			status: "idle",
			accountId: null,
			items: [],
		});
	});
});

describe("older proposals", () => {
	it("adds one page for each request and stops at the end", async () => {
		const h = await loaded(proposals(9, 7), { more: true });
		expect(h.controller.getSnapshot().older).toBe("available");
		h.controller.loadOlder();
		h.controller.loadOlder();
		expect(h.controller.getSnapshot().older).toBe("loading");
		await settle();
		expect(h.pages.keys).toEqual([`${ACCOUNT_A} null`, `${ACCOUNT_A} ${id(7)}`]);
		h.pages.next().resolve(page(proposals(6, 5)));
		await settle();
		expect(shownIds(h)).toEqual(range(9, 5).map(id));
		expect(h.controller.getSnapshot().older).toBe("none");
		h.controller.loadOlder();
		await settle();
		expect(h.pages.all).toHaveLength(2);
	});

	it("keeps the rows and allows another try when a page fails or doesn't follow", async () => {
		const h = await loaded(proposals(9, 7), { more: true });
		h.controller.loadOlder();
		await settle();
		h.pages.next().reject();
		await settle();
		expect(h.controller.getSnapshot()).toMatchObject({ status: "ready", older: "failed" });
		h.controller.loadOlder();
		await settle();
		h.pages.next().resolve(page(proposals(7, 6)));
		await settle();
		expect(h.controller.getSnapshot().older).toBe("failed");
		expect(shownIds(h)).toEqual(range(9, 7).map(id));
		h.controller.loadOlder();
		await settle();
		h.pages.next().resolve(page(proposals(6, 6)));
		await settle();
		expect(shownIds(h)).toEqual(range(9, 6).map(id));
	});

	it("stops at a fixed number of rows", async () => {
		const total = MAX_PROPOSALS;
		const h = await loaded(proposals(total + 30, total + 1), { more: true });
		for (let last = total; h.controller.getSnapshot().older === "available"; last -= 50) {
			h.controller.loadOlder();
			await settle();
			h.pages.next().resolve(page(proposals(last, last - 49), last > 50));
			await settle();
		}
		// The last page ended the list, but 30 of its rows are beyond the limit.
		expect(h.controller.getSnapshot()).toMatchObject({ status: "ready", older: "limit" });
		expect(shownIds(h)).toHaveLength(total);
		const before = h.pages.all.length;
		h.controller.loadOlder();
		await settle();
		expect(h.pages.all).toHaveLength(before);
		void h.controller.refetch(new AbortController().signal).catch(() => {});
		await settle();
		for (let last = total + 60; h.pages.open.length > 0; last -= 50) {
			h.pages.next().resolve(page(proposals(last, last - 49), true));
			await settle();
		}
		expect(h.pages.all).toHaveLength(before + MAX_PROPOSAL_PAGES);
		expect(shownIds(h)).toHaveLength(total);
		expect(shownIds(h)[0]).toBe(id(total + 60));
	});
});

describe("frozen reviews", () => {
	it("are read only for waiting proposals on screen", async () => {
		const items = [
			proposal(6),
			proposal(5, { state: "NEEDS_REAPPROVAL" }),
			proposal(4, { state: "SCHEDULED", notBefore: 5 }),
			proposal(3, { state: "SENT" }),
			proposal(2),
		];
		const h = await loaded(items);
		expect(h.reviews.all).toHaveLength(0);
		h.controller.show([id(3), id(4), id(5), id(6), id(77)]);
		await settle();
		expect(h.reviews.keys).toEqual([id(6), id(5)]);
		const waiting = items[0] as OutboxItem;
		h.reviews.next().resolve(reviewOf(waiting));
		await settle();
		const { details } = h.controller.getSnapshot();
		expect(details).toEqual({ [id(6)]: { status: "ready", review: reviewOf(waiting) } });
		expect(Object.isFrozen(details[id(6)])).toBe(true);
		h.controller.show([id(6), id(2)]);
		expect(h.reviews.keys).toEqual([id(6), id(5), id(2)]);
	});

	it("load at most four at once, also while a former account's reads still end", async () => {
		const h = await loaded(proposals(9, 1));
		h.controller.show(range(9, 1).map(id));
		expect(h.reviews.keys).toEqual(range(9, 6).map(id));
		h.reviews.next().resolve(reviewOf(proposal(9)));
		await settle();
		expect(h.reviews.keys).toEqual(range(9, 5).map(id));
		h.reviews.next().reject();
		await settle();
		expect(h.reviews.keys).toEqual(range(9, 4).map(id));
		expect(h.reviews.open).toHaveLength(4);

		h.controller.select(ACCOUNT_B);
		const former = h.reviews.open;
		expect(former.every(({ signal }) => signal.aborted)).toBe(true);
		await settle();
		const next = proposal(20, {}, { accountId: ACCOUNT_B });
		h.pages.next().resolve(page([next], false, ACCOUNT_B));
		h.controller.show([id(20)]);
		await settle();
		expect(h.reviews.keys).not.toContain(id(20));
		former[0]?.resolve(reviewOf(proposal(7)));
		await settle();
		expect(h.reviews.keys.at(-1)).toBe(id(20));
		expect(h.controller.getSnapshot().details).toEqual({});
		expect(h.reviews.peak).toBe(4);
	});

	it("aren't read for a proposal that left the screen before its turn", async () => {
		const h = await loaded(proposals(6, 1));
		h.controller.show(range(6, 1).map(id));
		h.controller.show([id(6), id(1)]);
		for (const request of h.reviews.open) request.resolve(reviewOf(proposal(Number(request.key))));
		await settle();
		expect(h.reviews.keys).toEqual([...range(6, 3), 1].map(id));
	});

	const other = "e".repeat(64);
	it.each<[string, (review: SendReview) => SendReview]>([
		["id", (review) => ({ ...review, id: id(77) })],
		["content hash", (review) => ({ ...review, contentHash: other })],
		["flags hash", (review) => ({ ...review, flagsHash: other })],
		["state", (review) => ({ ...review, state: "APPROVED" })],
		["reason", (review) => ({ ...review, stateReason: "policy" })],
		["account", (review) => ({ ...review, snapshot: { ...review.snapshot, account: ACCOUNT_B } })],
		["proposal", (review) => ({ ...review, snapshot: { ...review.snapshot, outbox: id(77) } })],
		[
			"draft",
			(review) => ({
				...review,
				snapshot: { ...review.snapshot, source: { ...review.snapshot.source, draft: id(77) } },
			}),
		],
		[
			"revision",
			(review) => ({
				...review,
				snapshot: { ...review.snapshot, source: { ...review.snapshot.source, rev: 3 } },
			}),
		],
	])("of another %s aren't shown, and say so", async (_field, alter) => {
		const h = await loaded([proposal(1)]);
		h.controller.show([id(1)]);
		h.reviews.next().resolve(alter(reviewOf(proposal(1))));
		await settle();
		expect(h.controller.getSnapshot().details).toEqual({ [id(1)]: { status: "unchecked" } });
		expect(h.reviews.all).toHaveLength(1);
		h.controller.retryReview(id(1));
		h.reviews.next().resolve(reviewOf(proposal(1)));
		await settle();
		expect(h.controller.getSnapshot().details[id(1)]?.status).toBe("ready");
	});

	it.each([
		["CLIENT_INVALID_RESPONSE", "unchecked"],
		["CLIENT_UNAVAILABLE", "failed"],
		["NOT_FOUND", "failed"],
		["FORBIDDEN", "failed"],
	] as const)("with a %s answer are %s and can be read again", async (code, status) => {
		const h = await loaded([proposal(2), proposal(1)]);
		h.controller.show([id(2), id(1)]);
		h.reviews.next().reject(new ApiClientError(code));
		await settle();
		expect(h.controller.getSnapshot().details).toEqual({ [id(2)]: { status } });
		h.controller.retryReview(id(1));
		h.controller.retryReview(id(77));
		expect(h.reviews.keys).toEqual([id(2), id(1)]);
		h.controller.retryReview(id(2));
		expect(h.controller.getSnapshot().details).toEqual({});
		expect(h.reviews.keys).toEqual([id(2), id(1), id(2)]);
	});

	it("stay marked as failed until a refresh has read them again", async () => {
		const items = [proposal(2), proposal(1)];
		const h = await loaded(items);
		h.controller.show([id(2), id(1)]);
		for (const request of h.reviews.open) request.reject();
		await settle();
		const changed = proposal(1, { state: "NEEDS_REAPPROVAL", updatedAt: 9 });
		const refreshed = h.controller.refetch(new AbortController().signal);
		await settle();
		h.pages.next().resolve(page([proposal(2), changed]));
		h.statuses.next().resolve(RUNNING);
		await refreshed;
		// 2 is the same proposal, so its failure stays. 1 changed, so nothing is known about it.
		expect(h.controller.getSnapshot().details).toEqual({ [id(2)]: { status: "failed" } });
		expect(h.reviews.keys).toEqual([id(2), id(1), id(2), id(1)]);
		h.reviews.next().resolve(reviewOf(proposal(2)));
		h.reviews.next().resolve(reviewOf(changed));
		await settle();
		const { details } = h.controller.getSnapshot();
		expect([details[id(2)]?.status, details[id(1)]?.status]).toEqual(["ready", "ready"]);
		expect(h.reviews.all).toHaveLength(4);
	});

	it("keep working when the reader throws at once", async () => {
		const failing = createReviewController({
			client: { pageOutboxItems: async () => page([proposal(1)]) },
			readReview: () => {
				throw new Error("DYTEST sync");
			},
			readScheduling: () => {
				throw new Error("DYTEST sync");
			},
		});
		failing.select(ACCOUNT_A);
		failing.show([id(1)]);
		await settle();
		expect(failing.getSnapshot()).toMatchObject({
			status: "ready",
			details: { [id(1)]: { status: "failed" } },
			schedulingRead: { running: false, failed: true },
		});
		await failing.close();
	});
});

describe("a refresh after an event", () => {
	it("reads the list and the status once and keeps the rows and reviews meanwhile", async () => {
		const h = await loaded([proposal(3), proposal(2), proposal(1, { state: "SENDING" })]);
		h.controller.show([id(3), id(2)]);
		for (const each of h.reviews.open) each.resolve(reviewOf(proposal(Number(each.key))));
		await settle();
		const before = h.controller.getSnapshot();
		const refreshed = h.controller.refetch(new AbortController().signal);
		expect(h.controller.getSnapshot()).toMatchObject({
			status: "ready",
			proposalsRead: { running: true, failed: false },
			schedulingRead: { running: true, failed: false },
		});
		expect(h.controller.getSnapshot().items).toBe(before.items);
		expect(h.controller.getSnapshot().details).toEqual(before.details);
		await settle();
		expect(h.pages.all).toHaveLength(2);
		expect(h.statuses.all).toHaveLength(2);
		const missed = proposal(2, { state: "NEEDS_REAPPROVAL", updatedAt: 9 });
		h.pages
			.next()
			.resolve(page([proposal(4), proposal(3), missed, proposal(1, { state: "SENT" })]));
		h.statuses.next().resolve({ ...RUNNING, syncPaused: true });
		await refreshed;
		const after = h.controller.getSnapshot();
		expect(shownIds(h)).toEqual(range(4, 1).map(id));
		expect(after.items[1]).toBe(before.items[0]);
		expect(after.scheduling?.syncPaused).toBe(true);
		expect(after.proposalsRead).toEqual({ running: false, failed: false });
		// The review of 3 still fits. 2 changed, so its review is read again, and only that one.
		expect(Object.keys(after.details)).toEqual([id(3)]);
		expect(h.reviews.keys).toEqual([id(3), id(2), id(2)]);
		h.reviews.next().resolve(reviewOf(missed));
		await settle();
		expect(h.controller.getSnapshot().details[id(2)]).toEqual({
			status: "ready",
			review: reviewOf(missed),
		});
		expect(h.pages.all).toHaveLength(2);
	});

	it("keeps the same list when nothing changed", async () => {
		const h = await loaded(proposals(3, 1));
		const { items } = h.controller.getSnapshot();
		const refreshed = h.controller.refetch(new AbortController().signal);
		await settle();
		h.pages.next().resolve(page(proposals(3, 1)));
		h.statuses.next().resolve(RUNNING);
		await refreshed;
		expect(h.controller.getSnapshot().items).toBe(items);
	});

	it("marks the old rows after a failure until a retry works", async () => {
		const h = await loaded(proposals(2, 1));
		const refreshed = h.controller.refetch(new AbortController().signal);
		const refused = expect(refreshed).rejects.toBeInstanceOf(ReviewRefetchError);
		await settle();
		h.pages.next().reject();
		h.statuses.next().resolve(RUNNING);
		await refused;
		expect(h.controller.getSnapshot()).toMatchObject({
			status: "ready",
			proposalsRead: { running: false, failed: true },
			schedulingRead: { running: false, failed: false },
		});
		expect(shownIds(h)).toEqual([id(2), id(1)]);
		h.controller.retry();
		h.controller.retry();
		expect(h.controller.getSnapshot().proposalsRead).toEqual({ running: true, failed: true });
		await settle();
		expect(h.pages.all).toHaveLength(3);
		expect(h.statuses.all).toHaveLength(2);
		h.pages.next().resolve(page(proposals(3, 1)));
		await settle();
		expect(h.controller.getSnapshot().proposalsRead).toEqual({ running: false, failed: false });
		expect(shownIds(h)).toEqual(range(3, 1).map(id));
		h.controller.retry();
		await settle();
		expect(h.pages.all).toHaveLength(3);
	});

	it("reports a missing scheduling status without holding back the proposals", async () => {
		const h = await loaded(proposals(2, 1));
		const refreshed = h.controller.refetch(new AbortController().signal);
		await settle();
		h.pages.next().resolve(page(proposals(2, 1)));
		h.statuses.next().reject(new ApiClientError("NOT_FOUND"));
		await expect(refreshed).resolves.toBeUndefined();
		expect(h.controller.getSnapshot()).toMatchObject({
			scheduling: RUNNING,
			schedulingRead: { running: false, failed: true },
			proposalsRead: { running: false, failed: false },
		});
		h.controller.retry();
		await settle();
		expect(h.pages.all).toHaveLength(2);
		h.statuses.next().resolve(RUNNING);
		await settle();
		expect(h.controller.getSnapshot().schedulingRead).toEqual({ running: false, failed: false });
	});

	it("covers every loaded page without losing, repeating or adding old rows", async () => {
		const h = await loaded(proposals(100, 51), { more: true });
		h.controller.loadOlder();
		await settle();
		h.pages.next().resolve(page(proposals(50, 31), true));
		await settle();
		const refreshed = h.controller.refetch(new AbortController().signal);
		await settle();
		h.pages.next().resolve(page(proposals(101, 52), true));
		await settle();
		expect(h.pages.keys.at(-1)).toBe(`${ACCOUNT_A} ${id(52)}`);
		expect(shownIds(h)).toEqual(range(100, 31).map(id));
		h.pages.next().resolve(page(proposals(51, 2), true));
		h.statuses.next().resolve(RUNNING);
		await refreshed;
		expect(shownIds(h)).toEqual(range(101, 31).map(id));
		expect(h.controller.getSnapshot().older).toBe("available");
		h.controller.loadOlder();
		await settle();
		expect(h.pages.keys.at(-1)).toBe(`${ACCOUNT_A} ${id(31)}`);
		expect(h.pages.peak).toBe(1);
	});

	it("stops between two pages when its signal ends", async () => {
		const h = await loaded(proposals(100, 51), { more: true });
		const abort = new AbortController();
		const refused = expect(h.controller.refetch(abort.signal)).rejects.toBeInstanceOf(
			ReviewRefetchError,
		);
		await settle();
		abort.abort();
		expect(h.pages.next().signal.aborted).toBe(true);
		h.pages.next().resolve(page(proposals(101, 52), true));
		h.statuses.next().resolve(RUNNING);
		await refused;
		expect(h.pages.all).toHaveLength(2);
		expect(shownIds(h)).toEqual(range(100, 51).map(id));
		expect(h.controller.getSnapshot().proposalsRead).toEqual({ running: false, failed: true });
	});

	it("waits for an older page that is being read, so no two list requests overlap", async () => {
		const h = await loaded(proposals(9, 8), { more: true });
		h.controller.loadOlder();
		const refreshed = h.controller.refetch(new AbortController().signal);
		await settle();
		expect(h.pages.keys).toEqual([`${ACCOUNT_A} null`, `${ACCOUNT_A} ${id(8)}`]);
		h.pages.next().resolve(page(proposals(7, 6)));
		h.statuses.next().resolve(RUNNING);
		await settle();
		h.pages.next().resolve(page(proposals(9, 6)));
		await refreshed;
		expect(shownIds(h)).toEqual(range(9, 6).map(id));
		expect(h.controller.getSnapshot().older).toBe("none");
		expect(h.pages.peak).toBe(1);
	});

	it("runs one at a time and refuses an ended signal", async () => {
		const h = await loaded(proposals(1, 1));
		const ended = AbortSignal.abort();
		await expect(h.controller.refetch(ended)).rejects.toBeInstanceOf(ReviewRefetchError);
		const first = h.controller.refetch(new AbortController().signal);
		await expect(h.controller.refetch(new AbortController().signal)).rejects.toBeInstanceOf(
			ReviewRefetchError,
		);
		await settle();
		expect(h.pages.all).toHaveLength(2);
		h.pages.next().resolve(page(proposals(1, 1)));
		h.statuses.next().resolve(RUNNING);
		await first;
	});

	it("isn't a failure when the owner changes the account meanwhile", async () => {
		const h = await loaded(proposals(1, 1));
		const refreshed = h.controller.refetch(new AbortController().signal);
		await settle();
		h.controller.select(ACCOUNT_B);
		h.pages.next().reject();
		h.statuses.next().reject();
		await expect(refreshed).resolves.toBeUndefined();
	});

	it("drops a review that was read before the proposal changed", async () => {
		const h = await loaded([proposal(1)]);
		h.controller.show([id(1)]);
		const early = h.reviews.next();
		const missed = proposal(1, { state: "NEEDS_REAPPROVAL", updatedAt: 9 });
		const refreshed = h.controller.refetch(new AbortController().signal);
		await settle();
		h.pages.next().resolve(page([missed]));
		h.statuses.next().resolve(RUNNING);
		await refreshed;
		early.resolve(reviewOf(proposal(1)));
		await settle();
		expect(h.controller.getSnapshot().details).toEqual({});
		expect(h.reviews.keys).toEqual([id(1), id(1)]);
		h.reviews.next().resolve(reviewOf(missed));
		await settle();
		expect(h.controller.getSnapshot().details[id(1)]?.status).toBe("ready");
	});
});

describe("closing", () => {
	it("aborts the open requests, waits for them and starts nothing more", async () => {
		const h = await loaded(proposals(9, 1), { more: true });
		h.controller.show(range(9, 1).map(id));
		h.controller.loadOlder();
		const refused = expect(
			h.controller.refetch(new AbortController().signal),
		).rejects.toBeInstanceOf(ReviewRefetchError);
		await settle();
		const open = [...h.pages.open, ...h.statuses.open, ...h.reviews.open];
		expect(open).toHaveLength(6);
		const started = [h.pages.all.length, h.statuses.all.length, h.reviews.all.length];
		const notified = vi.fn();
		h.controller.subscribe(notified);
		let ended = false;
		const closing = h.controller.close();
		expect(h.controller.close()).toBe(closing);
		void closing.then(() => {
			ended = true;
		});
		expect(open.every(({ signal }) => signal.aborted)).toBe(true);
		expect(h.controller.getSnapshot()).toMatchObject({ status: "closed", items: [] });
		expect(notified).toHaveBeenCalledTimes(1);
		h.controller.select(ACCOUNT_B);
		h.controller.show([id(1), id(2)]);
		h.controller.loadOlder();
		h.controller.retry();
		h.controller.retryReview(id(9));
		await expect(h.controller.refetch(new AbortController().signal)).rejects.toBeInstanceOf(
			ReviewRefetchError,
		);
		for (const request of open) {
			await settle();
			expect(ended).toBe(false);
			request.reject();
		}
		await closing;
		await refused;
		await settle();
		expect([h.pages.all.length, h.statuses.all.length, h.reviews.all.length]).toEqual(started);
		expect(notified).toHaveBeenCalledTimes(1);
		expect(h.controller.getSnapshot().status).toBe("closed");
	});

	it("ends at once when nothing is open", async () => {
		const h = harness();
		await h.controller.close();
		expect(h.controller.getSnapshot().status).toBe("closed");
		expect(h.controller.subscribe(() => {})()).toBeUndefined();
	});

	it("isn't held up by a subscriber that throws or rejects", async () => {
		const h = harness();
		const calls: string[] = [];
		h.controller.subscribe(() => {
			calls.push("throws");
			throw new Error("DYTEST subscriber");
		});
		h.controller.subscribe(async () => {
			calls.push("rejects");
			throw new Error("DYTEST subscriber");
		});
		const unsubscribe = h.controller.subscribe(() => calls.push("gone"));
		unsubscribe();
		h.controller.select(ACCOUNT_A);
		await h.controller.close().then(
			() => {},
			() => {},
		);
		expect(calls).toContain("throws");
		expect(calls).toContain("rejects");
		expect(calls).not.toContain("gone");
	});
});

describe("the platform", () => {
	it("sees only the three reads and never an approval route", async () => {
		const items = proposals(60, 1);
		const seen: Request[] = [];
		const platform = {
			async fetch(request: Request): Promise<Response> {
				seen.push(request);
				const { pathname, searchParams } = new URL(request.url);
				const outboxId = /^\/device\/v1\/outbox\/(\w+)\/snapshot$/.exec(pathname)?.[1];
				if (outboxId !== undefined) return Response.json(reviewOf(proposal(Number(outboxId))));
				if (pathname === "/device/v1/scheduling") return Response.json(RUNNING);
				if (pathname !== "/api/v1/outbox") return Response.json({}, { status: 404 });
				const before = searchParams.get("before");
				const rest = items.filter((item) => before === null || item.id < before);
				return Response.json(page(rest.slice(0, 50), rest.length > 50));
			},
		};
		const baseUrl = new URL("https://hub.example.invalid/");
		const controller = createReviewController({
			client: {
				async pageOutboxItems(accountId, before, options) {
					const url = new URL("/api/v1/outbox", baseUrl);
					url.searchParams.set("accountId", accountId);
					if (before) url.searchParams.set("before", before);
					const response = await platform.fetch(
						new Request(url, options?.signal ? { signal: options.signal } : {}),
					);
					return (await response.json()) as OutboxPage;
				},
			},
			...createReviewReaders({ platform, baseUrl }),
		});
		const until = async (done: () => boolean) => {
			for (let turn = 0; turn < 200 && !done(); turn += 1) await settle();
			expect(done()).toBe(true);
		};
		controller.select(ACCOUNT_A);
		await until(() => controller.getSnapshot().older === "available");
		controller.show([id(60), id(59), id(3)]);
		controller.loadOlder();
		await until(() => Object.keys(controller.getSnapshot().details).length === 3);
		await controller.refetch(new AbortController().signal);
		controller.retry();
		await controller.close();
		expect(controller.getSnapshot().status).toBe("closed");
		const allowed = [
			new RegExp(`^GET /api/v1/outbox[?]accountId=${ACCOUNT_A}(?:&before=[0-9]{26})?$`),
			/^GET \/device\/v1\/outbox\/[0-9]{26}\/snapshot$/,
			/^GET \/device\/v1\/scheduling$/,
		];
		const lines = seen.map(({ method, url }) => `${method} ${url.slice(baseUrl.href.length - 1)}`);
		for (const line of lines)
			expect(
				allowed.some((form) => form.test(line)),
				line,
			).toBe(true);
		for (const form of allowed) expect(lines.some((line) => form.test(line))).toBe(true);
		for (const request of seen) {
			expect(request.body).toBeNull();
			expect(new URL(request.url).origin).toBe(baseUrl.origin);
		}
	});
});
