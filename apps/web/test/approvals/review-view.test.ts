import { setImmediate as settle } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { ApiClientError } from "@draftyak/client";
import { type OutboxItem, OutboxState } from "@draftyak/protocol/entities/outbox";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement, type ReactElement, StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReviewView, type ReviewViewProps } from "../../src/approvals/ReviewView.tsx";
import { MAX_PROPOSALS } from "../../src/approvals/review-controller.ts";
import { approvalsHarness, closeApprovals } from "./approvals-fixture.ts";
import {
	ACCOUNT_A,
	ACCOUNT_B,
	account,
	type Harness,
	id,
	NOT_BEFORE,
	page,
	proposal,
	RUNNING,
	reviewHarness,
	reviewOf,
} from "./proposal-fixture.ts";

const nativeTemporal: unknown =
	Reflect.get(globalThis, "Temporal") ??
	runInNewContext("typeof Temporal === 'undefined' ? undefined : Temporal");
const harnesses: Harness[] = [];

function harness(): Harness {
	const created = reviewHarness();
	harnesses.push(created);
	return created;
}

function view(h: Harness, overrides: Partial<ReviewViewProps> = {}): ReactElement {
	return createElement(ReviewView, {
		account: account(),
		controller: h.controller,
		ownerZone: "UTC",
		...overrides,
	});
}

/** Lets the hub answer, and React show it. */
async function step(action: () => void = () => {}): Promise<void> {
	await act(async () => {
		action();
		await settle();
	});
}

async function answerReviews(h: Harness, items: readonly OutboxItem[]): Promise<void> {
	while (h.reviews.open.length > 0)
		await step(() => {
			for (const request of h.reviews.open) {
				const item = items.find((each) => each.id === request.key);
				if (item === undefined) throw new Error("DYTEST expected a known proposal");
				request.resolve(reviewOf(item));
			}
		});
}

/** Shows the view with its first load answered, reviews included. */
async function shown(
	items: readonly OutboxItem[],
	{ more = false, ...overrides }: Partial<ReviewViewProps> & { more?: boolean } = {},
) {
	const h = harness();
	const rendered = render(view(h, overrides));
	await step();
	await step(() => {
		h.pages.next().resolve(page(items, more));
		h.statuses.next().resolve(RUNNING);
	});
	await answerReviews(h, items);
	return { h, ...rendered };
}

/** An event arrives. */
async function refresh(h: Harness): Promise<void> {
	await step(() => void h.controller.refetch(new AbortController().signal).catch(() => {}));
}

const region = (name: string): HTMLElement => screen.getByRole("region", { name });
const button = (name: string): HTMLElement => screen.getByRole("button", { name });
const alerts = (): (string | null)[] =>
	screen.queryAllByRole("alert").map((alert) => alert.textContent);
/** The alerts that are new on the page, which is what a screen reader announces. */
function announcements(): () => (string | null)[] {
	const heard: (string | null)[] = [];
	const take = (records: readonly MutationRecord[]): void => {
		for (const node of records.flatMap(({ addedNodes }) => [...addedNodes])) {
			if (!(node instanceof Element)) continue;
			const inside = [...node.querySelectorAll('[role="alert"]')];
			for (const alert of node.matches('[role="alert"]') ? [node, ...inside] : inside)
				heard.push(alert.textContent);
		}
	};
	const observer = new MutationObserver(take);
	observer.observe(document.body, { childList: true, subtree: true });
	return () => {
		take(observer.takeRecords());
		return heard;
	};
}
/** What the keyboard does to a focused native button. */
function press(name: string): HTMLElement {
	const target = button(name);
	expect(target.tagName).toBe("BUTTON");
	expect(target.getAttribute("type")).toBe("button");
	target.focus();
	expect(document.activeElement).toBe(target);
	fireEvent.click(target, { detail: 0 });
	return target;
}
const definition = (within_: HTMLElement, term: string): string | null | undefined =>
	within(within_).getByText(term).nextElementSibling?.textContent;

afterEach(async () => {
	cleanup();
	for (const created of harnesses.splice(0)) await created.end();
	await closeApprovals();
	vi.unstubAllGlobals();
});

describe("ReviewView groups", () => {
	it("lists every state where the owner looks for it", async () => {
		const items = OutboxState.options.map((state, index) => proposal(100 - index, { state }));
		await shown(items);
		const states = (name: string): string[] =>
			items
				.filter((item) => within(region(name)).queryAllByText(item.id).length > 0)
				.map((item) => item.state)
				.sort();
		expect(states("Pending approval queue")).toEqual(["NEEDS_REAPPROVAL", "PENDING_APPROVAL"]);
		expect(states("On their way")).toEqual(["APPROVED", "RETRY_WAIT", "SENDING", "UNKNOWN"]);
		expect(states("Ended proposals")).toEqual([
			"CANCELLED",
			"EXPIRED",
			"FAILED",
			"REJECTED",
			"SENT",
			"SUPERSEDED",
		]);
		expect(states("Scheduled sends")).toEqual(["SCHEDULED"]);
		const labels = (name: string) =>
			within(region(name))
				.getAllByRole("listitem")
				.map((entry) => entry.querySelector("strong")?.textContent);
		expect(labels("On their way")).toEqual([
			"Approved",
			"Sending",
			"Waiting to retry",
			"Not known yet whether it was sent",
		]);
		expect(labels("Ended proposals")).toEqual([
			"Sent",
			"Failed",
			"Cancelled",
			"Rejected",
			"Replaced by a newer version",
			"Expired",
		]);
	});

	it("shows every approved send when the caller replaces the scheduled part", async () => {
		const states = ["APPROVED", "SENDING", "RETRY_WAIT", "UNKNOWN"] as const;
		const items = states.map((state, index) => proposal(9 - index, { state }));
		for (const item of items) expect(item.notBefore).not.toBeNull();
		await shown(items, { renderScheduled: () => createElement("p", null, "Own schedule") });
		expect(screen.getByText("Own schedule")).toBeTruthy();
		for (const item of items)
			expect(within(region("On their way")).getByText(item.id)).toBeTruthy();
	});

	it("says that nothing waits and nothing ended", async () => {
		await shown([]);
		expect(screen.getByText("No proposals awaiting approval")).toBeTruthy();
		expect(within(region("Ended proposals")).getByText("None")).toBeTruthy();
		expect(screen.queryByText(/trusted window/)).toBeNull();
		expect(alerts()).toEqual([]);
	});

	it("asks for a new approval after a missed window, and says where to give it", async () => {
		await shown([proposal(1, { state: "NEEDS_REAPPROVAL", stateReason: "missed" })]);
		const queue = region("Pending approval queue");
		expect(definition(queue, "Status")).toBe("Needs approval again");
		expect(within(queue).getByText("Delivery window missed")).toBeTruthy();
		expect(within(queue).getByText("It needs a new approval before it can go out.")).toBeTruthy();
		expect(
			within(queue).getByText(
				"You approve a proposal in the trusted window of the desktop app. This page can't approve or send anything.",
			),
		).toBeTruthy();
		expect(within(queue).getByLabelText("Proposal body").textContent).toBe("Body 1");
	});

	it("has no control that approves or sends", async () => {
		const items = OutboxState.options.map((state, index) => proposal(100 - index, { state }));
		const { container } = await shown(items, { more: true });
		expect(screen.getAllByRole("button").map((each) => each.textContent)).toEqual([
			"Show older proposals",
		]);
		expect(container.querySelectorAll("a,form,input,select,textarea,iframe")).toHaveLength(0);
	});
});

describe("ReviewView with the owner's next steps", () => {
	const names = (name: string) =>
		within(region(name))
			.queryAllByRole("button")
			.map(({ textContent }) => textContent);
	const every = OutboxState.options.map((state, index) => proposal(100 - index, { state }));

	it("offers the window for what waits and to take back what is approved", async () => {
		const { approvals, openReview, cancelOutboxItem } = approvalsHarness();
		await shown(every, { approvals });
		expect(names("Pending approval queue")).toEqual(["Open the trusted window"]);
		expect(names("On their way")).toEqual(["Take back"]);
		expect(names("Ended proposals")).toEqual([]);
		await step(() => void press("Open the trusted window"));
		await step(() => void press("Take back"));
		const of = (state: OutboxState) => every.find((item) => item.state === state)?.id;
		expect(openReview.mock.calls[0]?.[0]).toEqual({
			kind: "send",
			ids: [of("PENDING_APPROVAL")],
		});
		expect(cancelOutboxItem.mock.calls[0]?.[0]).toBe(of("APPROVED"));
		expect(
			within(region("On their way"))
				.getAllByRole("status")
				.map(({ textContent }) => textContent),
		).toEqual([
			"This send was taken back, so it doesn't go out.",
			"This send is on its way, so it can't be taken back any more.",
			"This send is on its way, so it can't be taken back any more.",
			"The hub doesn't know yet whether this was sent, so it can't be taken back any more.",
		]);
	});

	it("offers no window in a browser, but still takes a send back", async () => {
		const { approvals } = approvalsHarness("browser");
		await shown(every, { approvals });
		expect(names("Pending approval queue")).toEqual([]);
		expect(names("On their way")).toEqual(["Take back"]);
	});

	it("moves a proposal and the focus on when it is approved in the window", async () => {
		const { approvals } = approvalsHarness();
		const { h } = await shown([proposal(1)], { approvals });
		await step(() => void press("Open the trusted window"));
		await refresh(h);
		const now = [proposal(1, { state: "APPROVED" })];
		await step(() => {
			h.pages.next().resolve(page(now));
			h.statuses.next().resolve(RUNNING);
		});
		expect(names("Pending approval queue")).toEqual([]);
		expect(names("On their way")).toEqual(["Take back"]);
		expect(document.activeElement?.tagName).toMatch(/^H[1-3]$/);
	});
});

describe("ReviewView loading, refreshing and failing", () => {
	it("says that it loads, and offers another try when the first load fails", async () => {
		const h = harness();
		render(view(h));
		expect(screen.getByText("Loading approval queue.")).toBeTruthy();
		expect(screen.getByText("Loading scheduled sends.")).toBeTruthy();
		expect(screen.queryByRole("region", { name: "Ended proposals" })).toBeNull();
		await step();
		await step(() => {
			h.pages.next().reject();
			h.statuses.next().resolve(RUNNING);
		});
		expect(alerts()).toEqual(["Approval queue could not be loaded."]);
		expect(screen.getByText("Scheduled sends are unavailable.")).toBeTruthy();
		press("Retry approval queue");
		expect(screen.getByText("Loading approval queue.")).toBeTruthy();
		await step();
		const items = [proposal(1)];
		await step(() => h.pages.next().resolve(page(items)));
		await answerReviews(h, items);
		expect(screen.getByLabelText("Proposal body").textContent).toBe("Body 1");
		expect(alerts()).toEqual([]);
	});

	it("keeps the old rows during a refresh and marks them until it works", async () => {
		const old = [proposal(2), proposal(1, { state: "SENDING" })];
		const { h } = await shown(old);
		expect(screen.queryByText("Checking for changes.")).toBeNull();
		await refresh(h);
		expect(screen.getByText("Checking for changes.")).toBeTruthy();
		expect(screen.getByLabelText("Proposal body").textContent).toBe("Body 2");
		await step(() => {
			h.pages.next().reject();
			h.statuses.next().resolve(RUNNING);
		});
		const warning = "These proposals couldn't be updated and may be out of date.";
		expect(alerts()).toEqual([warning]);
		expect(screen.queryByText("Checking for changes.")).toBeNull();
		expect(screen.getByText("Saved schedule data may be out of date.")).toBeTruthy();
		expect(screen.getByLabelText("Proposal body").textContent).toBe("Body 2");
		expect(within(region("On their way")).getByText(id(1))).toBeTruthy();

		const first = screen.getByRole("alert");
		const retry = press("Try again");
		await step();
		// The retry runs: the warning stays to be read, but isn't news any more.
		expect(screen.getByText(warning)).toBeTruthy();
		expect(alerts()).toEqual([]);
		expect(button("Try again")).toBe(retry);
		expect(retry.getAttribute("aria-disabled")).toBe("true");
		fireEvent.click(retry);
		await step();
		expect(h.pages.open).toHaveLength(1);
		await step(() => h.pages.next().reject());
		// A second failure is news again, and the focus never left the button.
		expect(alerts()).toEqual([warning]);
		expect(screen.getByRole("alert")).not.toBe(first);
		expect(document.activeElement).toBe(retry);
		expect(retry.getAttribute("aria-disabled")).toBe("false");

		fireEvent.click(retry);
		await step();
		const now = [proposal(2), proposal(1, { state: "SENT" })];
		await step(() => h.pages.next().resolve(page(now)));
		expect(alerts()).toEqual([]);
		expect(screen.queryByText(warning)).toBeNull();
		expect(screen.queryByText("Saved schedule data may be out of date.")).toBeNull();
		expect(within(region("Ended proposals")).getByText(id(1))).toBeTruthy();
		expect(screen.queryByRole("region", { name: "On their way" })).toBeNull();
		expect(document.activeElement).toBe(
			screen.getByRole("heading", { level: 1, name: "Review workspace" }),
		);
	});

	it("announces a failure once, however many events follow", async () => {
		const heard = announcements();
		const h = harness();
		render(view(h));
		await step();
		const items = [proposal(1)];
		await step(() => {
			h.pages.next().resolve(page(items));
			h.statuses.next().reject(new ApiClientError("NOT_FOUND"));
		});
		await answerReviews(h, items);
		const failure = "The scheduling status couldn't be loaded.";
		const alert = screen.getByRole("alert");
		for (let event = 0; event < 3; event += 1) {
			await refresh(h);
			expect(screen.getByRole("alert")).toBe(alert);
			await step(() => {
				h.pages.next().resolve(page(items));
				h.statuses.next().reject(new ApiClientError("NOT_FOUND"));
			});
			expect(screen.getByRole("alert")).toBe(alert);
		}
		expect(heard()).toEqual([failure]);
		// The owner's own try is news again when it fails.
		press("Try again");
		await step();
		await step(() => h.statuses.next().reject());
		expect(heard()).toEqual([failure, failure]);
	});

	it("announces a failed first load once and stays with it until the owner tries again", async () => {
		const heard = announcements();
		const h = harness();
		render(view(h));
		await step();
		await step(() => {
			h.pages.next().reject();
			h.statuses.next().resolve(RUNNING);
		});
		const failure = "Approval queue could not be loaded.";
		for (let event = 0; event < 2; event += 1) {
			await refresh(h);
			expect(alerts()).toEqual([failure]);
			expect(screen.getByText("Scheduled sends are unavailable.")).toBeTruthy();
			await step(() => {
				h.pages.next().reject();
				h.statuses.next().resolve(RUNNING);
			});
		}
		expect(heard()).toEqual([failure]);
		// The owner's try joins the read that is already running.
		await refresh(h);
		press("Retry approval queue");
		expect(screen.getByText("Loading approval queue.")).toBeTruthy();
		expect(h.pages.open).toHaveLength(1);
		await step(() => h.pages.next().reject());
		expect(heard()).toEqual([failure, failure]);
	});

	it("shows the proposals without a scheduling status, says so and tries again", async () => {
		const h = harness();
		render(view(h));
		await step();
		const items = [proposal(1, { state: "SCHEDULED", notBefore: NOT_BEFORE })];
		await step(() => {
			h.pages.next().resolve(page(items));
			h.statuses.next().reject(new ApiClientError("NOT_FOUND"));
		});
		expect(alerts()).toEqual(["The scheduling status couldn't be loaded."]);
		const schedule = within(region("Scheduled sends"));
		expect(schedule.getByRole("rowheader", { name: id(1) })).toBeTruthy();
		expect(schedule.getByText(/The hub's scheduling status isn't known/)).toBeTruthy();
		press("Try again");
		await step();
		expect(h.pages.all).toHaveLength(1);
		await step(() => h.statuses.next().resolve({ ...RUNNING, syncPaused: true }));
		expect(alerts()).toEqual([]);
		expect(screen.queryByText(/scheduling status isn't known/)).toBeNull();
		expect(screen.getByText(/Sync is paused/)).toBeTruthy();
		await refresh(h);
		await step(() => {
			h.pages.next().resolve(page(items));
			h.statuses.next().reject();
		});
		expect(alerts()).toEqual(["The scheduling status couldn't be updated and may be out of date."]);
		expect(screen.getByText(/Sync is paused/)).toBeTruthy();
	});

	it("loads older proposals on request and offers another try", async () => {
		const { h } = await shown([proposal(9, { state: "SENT" })], { more: true });
		const unread =
			"Only the newest proposals are loaded. Older ones can still be waiting or scheduled.";
		expect(screen.getByText(unread)).toBeTruthy();
		expect(screen.getByText("None of the newest proposals awaits approval")).toBeTruthy();
		expect(screen.getByText("None of the newest proposals is scheduled.")).toBeTruthy();
		const more = press("Show older proposals");
		await step();
		expect(button("Loading older proposals")).toBe(more);
		expect(more.getAttribute("aria-disabled")).toBe("true");
		expect(document.activeElement).toBe(more);
		await step(() => h.pages.next().reject());
		expect(alerts()).toEqual(["Older proposals couldn't be loaded."]);
		press("Show older proposals");
		await step();
		await step(() => h.pages.next().resolve(page([proposal(8, { state: "FAILED" })])));
		expect(alerts()).toEqual([]);
		expect(within(region("Ended proposals")).getAllByRole("listitem")).toHaveLength(2);
		expect(screen.queryByText(unread)).toBeNull();
		expect(screen.getByText("No proposals awaiting approval")).toBeTruthy();
		expect(screen.getByText("No scheduled sends for this account.")).toBeTruthy();
		expect(screen.queryByRole("button")).toBeNull();
		expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }));
		expect(h.pages.keys).toEqual([
			`${ACCOUNT_A} null`,
			`${ACCOUNT_A} ${id(9)}`,
			`${ACCOUNT_A} ${id(9)}`,
		]);
	});

	it("says why details are missing and reads them again", async () => {
		const items = [proposal(2), proposal(1)];
		const h = harness();
		render(view(h));
		await step();
		await step(() => h.pages.next().resolve(page(items)));
		expect(screen.getAllByText("Loading the details.")).toHaveLength(2);
		await step(() => {
			const [first, second] = h.reviews.open;
			first?.resolve({ ...reviewOf(proposal(2)), contentHash: "e".repeat(64) });
			second?.reject();
		});
		const [unchecked, failed] = within(region("Pending approval queue")).getAllByRole("article");
		if (unchecked === undefined || failed === undefined) throw new Error("DYTEST two proposals");
		expect(
			within(unchecked).getByText(
				"The hub's answer doesn't fit this proposal, so it can't be checked here.",
			),
		).toBeTruthy();
		expect(within(failed).getByText("The details couldn't be loaded.")).toBeTruthy();
		expect(screen.queryByText("Subject 2")).toBeNull();
		expect(screen.queryByText("Body 2")).toBeNull();

		const retry = within(failed).getByRole("button", {
			name: "Try again",
			description: "Draft revision 2",
		});
		retry.focus();
		fireEvent.click(retry, { detail: 0 });
		await step();
		expect(within(failed).getByText("Loading the details.")).toBeTruthy();
		// The button is gone, so the focus stays with the proposal it belonged to.
		expect(document.activeElement).toBe(within(failed).getByRole("heading", { level: 3 }));
		await step(() => h.reviews.next().resolve(reviewOf(proposal(1))));
		expect(within(failed).getByLabelText("Proposal body").textContent).toBe("Body 1");
		expect(document.activeElement).toBe(within(failed).getByRole("heading", { level: 3 }));
		expect(h.reviews.keys).toEqual([id(2), id(1), id(1)]);
	});

	it("keeps a failed proposal and its button while an event reads it again", async () => {
		const items = [proposal(1)];
		const h = harness();
		render(view(h));
		await step();
		await step(() => {
			h.pages.next().resolve(page(items));
			h.statuses.next().resolve(RUNNING);
		});
		await step(() => h.reviews.next().reject());
		const retry = button("Try again");
		retry.focus();
		for (const answer of ["reject", "resolve"] as const) {
			await refresh(h);
			await step(() => {
				h.pages.next().resolve(page(items));
				h.statuses.next().resolve(RUNNING);
			});
			expect(h.reviews.open).toHaveLength(1);
			expect(screen.getByText("The details couldn't be loaded.")).toBeTruthy();
			expect(document.activeElement).toBe(retry);
			await step(() => h.reviews.next()[answer](reviewOf(proposal(1))));
		}
		expect(screen.getByLabelText("Proposal body").textContent).toBe("Body 1");
		expect(document.activeElement).toBe(
			screen.getByRole("heading", { level: 3, name: "Draft revision 2" }),
		);
	});

	it("keeps the focus while the owner is in another window", async () => {
		const h = harness();
		render(view(h));
		await step();
		await step(() => h.pages.next().resolve(page([proposal(1)])));
		await step(() => h.reviews.next().reject());
		const retry = button("Try again");
		retry.focus();
		// A window that goes to the background tells its focused element, which stays the active one.
		fireEvent.focusOut(retry);
		expect(document.activeElement).toBe(retry);
		await step(() => h.controller.retryReview(id(1)));
		expect(retry.isConnected).toBe(false);
		expect(document.activeElement).toBe(
			screen.getByRole("heading", { level: 3, name: "Draft revision 2" }),
		);
	});

	it("leaves the focus where the owner moved it", async () => {
		const outside = document.createElement("button");
		document.body.append(outside);
		const h = harness();
		render(view(h));
		await step();
		await step(() => h.pages.next().resolve(page([proposal(1)])));
		await step(() => h.reviews.next().reject());
		const retry = press("Try again");
		outside.focus();
		await step();
		expect(retry.isConnected).toBe(false);
		expect(document.activeElement).toBe(outside);
		outside.blur();
		await step(() => h.reviews.next().resolve(reviewOf(proposal(1))));
		expect(document.activeElement).toBe(document.body);
		outside.remove();
	});

	it("says when only the newest proposals are shown", async () => {
		const h = harness();
		const snapshot = { ...h.controller.getSnapshot() };
		const controller = {
			...h.controller,
			select: () => {},
			subscribe: () => () => {},
			getSnapshot: () => limited,
		};
		const limited = {
			...snapshot,
			status: "ready",
			accountId: ACCOUNT_A,
			older: "limit",
			scheduling: RUNNING,
		} as const;
		render(view(h, { controller }));
		expect(MAX_PROPOSALS).toBe(1000);
		expect(
			screen.getByText(
				"Only the newest 1,000 proposals can be shown here. Older ones can still be waiting or scheduled.",
			),
		).toBeTruthy();
		expect(screen.queryByRole("button")).toBeNull();
	});
});

describe("ReviewView content", () => {
	it("shows every time in the owner's zone", async () => {
		vi.stubGlobal("Temporal", nativeTemporal);
		const time = { notBefore: NOT_BEFORE, deliverBy: NOT_BEFORE + 900_000 };
		const schedule = {
			kind: "at",
			notBefore: NOT_BEFORE,
			zone: "Asia/Tokyo",
			localWallTime: "2030-01-16T02:45+09:00",
			latenessSec: 900,
			holdIfNewInbound: true,
		} as const;
		const waiting = proposal(3, {}, { schedule });
		const h = harness();
		render(view(h, { ownerZone: "America/Chicago" }));
		await step();
		await step(() => {
			h.pages
				.next()
				.resolve(
					page([
						waiting,
						proposal(2, { state: "SCHEDULED", ...time }),
						proposal(1, { state: "SENT" }),
					]),
				);
			h.statuses.next().resolve(RUNNING);
		});
		expect(within(region("Pending approval queue")).queryAllByRole("time")).toEqual([]);
		await step(() => h.reviews.next().resolve(reviewOf(waiting, { schedule })));
		const times = (name: string) =>
			within(region(name))
				.getAllByRole("time")
				.map((each) => [each.textContent, each.getAttribute("datetime")]);
		const window = [
			["2030-01-15T11:45-06:00 (America/Chicago)", "2030-01-15T17:45:00.000Z"],
			["2030-01-15T12:00-06:00 (America/Chicago)", "2030-01-15T18:00:00.000Z"],
		];
		expect(times("Pending approval queue")).toEqual(window);
		expect(times("Scheduled sends")).toEqual(window);
		expect(times("Ended proposals")).toEqual([
			["2030-01-15T11:43-06:00 (America/Chicago)", "2030-01-15T17:43:00.000Z"],
			["2030-01-15T11:44-06:00 (America/Chicago)", "2030-01-15T17:44:00.000Z"],
		]);
	});

	it("shows hostile recipients, subjects and text as text", async () => {
		const hostile = '<img src=x onerror="DYTEST()"><script>DYTEST()</script><a href="//x">&amp;';
		const item = proposal(1);
		const h = harness();
		const { container } = render(view(h));
		await step();
		await step(() => h.pages.next().resolve(page([item])));
		const review = reviewOf(item);
		if (review.snapshot.kind !== "email") throw new Error("DYTEST expected an email");
		const { snapshot } = review;
		await step(() =>
			h.reviews.next().resolve({
				...review,
				snapshot: {
					...snapshot,
					email: { ...snapshot.email, to: [`${hostile}@example.invalid`], subject: hostile },
					body: { text: `${hostile}\n\u202eevil`, footer: hostile },
				},
			}),
		);
		const queue = region("Pending approval queue");
		expect(definition(queue, "To")).toBe(`${hostile}@example.invalid`);
		expect(definition(queue, "Subject")).toBe(hostile);
		expect(screen.getByLabelText("Proposal body").textContent).toBe(`${hostile}\n\u202eevil`);
		expect(screen.getByLabelText("Proposal footer").textContent).toBe(hostile);
		expect(container.querySelectorAll("img,script,a,iframe,form")).toHaveLength(0);
	});

	it("says who proposed an ended proposal", async () => {
		await shown([
			proposal(2, { state: "SENT", proposedBy: { kind: "agent", id: id(5) } }),
			proposal(1, { state: "SENT" }),
		]);
		const [agent, owner] = within(region("Ended proposals")).getAllByRole("listitem");
		expect(agent?.textContent).toContain("Proposed by an agent");
		expect(owner?.textContent).toContain("Proposed by you");
	});

	it("lets the caller replace the scheduled part", async () => {
		const renderScheduled = vi.fn((selected: { alias: string }) =>
			createElement("h2", null, `Own schedule of ${selected.alias}`),
		);
		const { h } = await shown([proposal(1, { state: "SCHEDULED", notBefore: NOT_BEFORE })], {
			renderScheduled,
		});
		expect(screen.getByRole("heading", { name: "Own schedule of dytest-work" })).toBeTruthy();
		expect(screen.queryByRole("region", { name: "Scheduled sends" })).toBeNull();
		expect(renderScheduled.mock.calls.at(-1)).toEqual([account()]);
		expect(h.statuses.all).toHaveLength(1);
		expect(within(region("Ended proposals")).getByText("None")).toBeTruthy();
	});

	it("passes on which scheduled send the owner wants to see", async () => {
		const onInspectScheduled = vi.fn();
		const item = proposal(1, { state: "SCHEDULED", notBefore: NOT_BEFORE });
		await shown([item], { onInspectScheduled });
		press("Inspect scheduled send");
		expect(onInspectScheduled.mock.calls).toEqual([[{ outboxId: item.id, draftId: item.draftId }]]);
	});
});

describe("ReviewView and its account", () => {
	it("never shows the rows of another account, not even before the switch", async () => {
		const h = harness();
		const frames: (string | null)[] = [];
		const controller = {
			...h.controller,
			select(accountId: string | null) {
				frames.push(document.body.textContent);
				h.controller.select(accountId);
			},
		};
		const { rerender } = render(view(h, { controller }));
		await step();
		const old = [
			proposal(3),
			proposal(2, { state: "SENDING" }),
			proposal(1, { state: "SENT", notBefore: NOT_BEFORE }),
		];
		await step(() => {
			h.pages.next().resolve(page(old));
			h.statuses.next().resolve({ ...RUNNING, syncPaused: true });
		});
		await answerReviews(h, old);
		for (const { id: known } of old) expect(document.body.textContent).toContain(known);

		rerender(view(h, { controller, account: account(ACCOUNT_B, "dytest-other") }));
		frames.push(document.body.textContent);
		// The page before the first selection, before the second one, and after it.
		expect(frames).toHaveLength(3);
		for (const frame of frames.slice(1)) {
			expect(frame).toContain("dytest-other");
			expect(frame).toContain("Loading approval queue.");
			expect(frame).not.toContain("Sync is paused");
			for (const { id: known } of old) expect(frame).not.toContain(known);
		}
		await step();
		const next = proposal(7, {}, { accountId: ACCOUNT_B });
		await step(() => h.pages.next().resolve(page([next], false, ACCOUNT_B)));
		await answerReviews(h, [next]);
		expect(screen.getByLabelText("Proposal body").textContent).toBe("Body 7");
	});

	it("asks for an account and reads nothing without one", async () => {
		const h = harness();
		const { rerender } = render(view(h, { account: null }));
		await step();
		expect(
			screen.getByText("Choose an account to review proposals and scheduled sends."),
		).toBeTruthy();
		expect(h.pages.all).toHaveLength(0);
		rerender(view(h));
		await step();
		expect(h.pages.keys).toEqual([`${ACCOUNT_A} null`]);
	});

	it("reads each thing once in strict mode, too", async () => {
		const h = harness();
		render(createElement(StrictMode, null, view(h)));
		await step();
		await step(() => {
			h.pages.next().resolve(page([proposal(1)]));
			h.statuses.next().resolve(RUNNING);
		});
		expect([h.pages.keys, h.statuses.keys, h.reviews.keys]).toEqual([
			[`${ACCOUNT_A} null`],
			["status"],
			[id(1)],
		]);
	});

	it("says when it is closed", async () => {
		const { h } = await shown([proposal(1)]);
		await step(() => void h.controller.close());
		expect(screen.getByRole("status").textContent).toBe("The review view is closed.");
		expect(screen.queryByText("Body 1")).toBeNull();
	});
});

describe("ReviewView and the screen", () => {
	it("reads only the details of proposals that can be seen", async () => {
		const observers: {
			readonly targets: Set<Element>;
			readonly report: (entries: { target: Element; isIntersecting: boolean }[]) => void;
		}[] = [];
		vi.stubGlobal(
			"IntersectionObserver",
			class {
				readonly targets = new Set<Element>();
				constructor(report: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
					observers.push({ targets: this.targets, report });
				}
				observe(element: Element) {
					this.targets.add(element);
				}
				unobserve(element: Element) {
					this.targets.delete(element);
				}
			},
		);
		const items = [6, 5, 4, 3, 2, 1].map((sequence) => proposal(sequence));
		const { h, unmount } = await shown(items);
		expect(h.reviews.all).toHaveLength(0);
		const watching = observers.filter(({ targets }) => targets.size > 0);
		expect(watching).toHaveLength(1);
		const { targets, report } = watching[0] ?? { targets: new Set<Element>(), report: () => {} };
		expect(targets.size).toBe(6);
		const entry = (sequence: number, isIntersecting: boolean) => {
			const target = [...targets].find((each) => each.textContent?.includes(id(sequence)));
			if (target === undefined) throw new Error("DYTEST expected a watched proposal");
			return { target, isIntersecting };
		};
		await step(() => report([entry(6, false), entry(3, true), entry(2, true)]));
		expect(h.reviews.keys).toEqual([id(3), id(2)]);
		await step(() => report([entry(3, false), entry(2, false), entry(1, true)]));
		expect(h.reviews.keys).toEqual([id(3), id(2), id(1)]);
		await step(() => {
			for (const request of h.reviews.open) request.reject();
		});
		await refresh(h);
		await step(() => {
			h.pages.next().resolve(page(items));
			h.statuses.next().resolve(RUNNING);
		});
		// Only 1 is still on the screen, so only its details are read again.
		expect(h.reviews.keys).toEqual([id(3), id(2), id(1), id(1)]);
		unmount();
		expect(targets.size).toBe(0);
		const before = h.reviews.all.length;
		await step(() => h.reviews.next().reject());
		h.controller.retryReview(id(1));
		expect(h.reviews.all).toHaveLength(before);
	});
});
