import type { ApiOutboxCancelResult, ApiScheduledSend } from "@draftyak/client";
import type { OutboxItem, OutboxState } from "@draftyak/protocol/entities/outbox";
import type { ScheduleAt } from "@draftyak/protocol/snapshot";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DesktopScheduledView,
	type DesktopScheduledViewProps,
} from "../../src/desktop-scheduling/DesktopScheduledView.tsx";
import { createSchedulingNoticeController } from "../../src/desktop-scheduling/notice-controller.ts";
import {
	createScheduledSendsController,
	type ScheduledSendsPort,
	SendApprovalError,
	type SendApprovalPort,
	type SendApprovalProblem,
} from "../../src/desktop-scheduling/scheduled-sends-controller.ts";
import { approvalsHarness, closeApprovals } from "../approvals/approvals-fixture.ts";
import { proposal } from "../composer/draft-fixtures.ts";
import { NOW, page, send, ulid, ZONE } from "./sends-fixture.ts";

const settings: DesktopScheduledViewProps["settings"] = {
	zone: ZONE,
	workingHours: { days: ["mon", "tue", "wed", "thu", "fri"], start: "09:00", end: "17:00" },
};

async function mount(
	sends: readonly ApiScheduledSend[],
	change: Parameters<typeof page>[1] = {},
	props: Partial<DesktopScheduledViewProps> = {},
) {
	let listed = sends;
	let requested = proposal(70, "PENDING_APPROVAL");
	const port = {
		pageScheduledSends: vi.fn<ScheduledSendsPort["pageScheduledSends"]>(async () =>
			page(listed, change),
		),
		cancelOutboxItem: vi.fn<ScheduledSendsPort["cancelOutboxItem"]>(async (outboxId) => {
			listed = listed.filter(({ item }) => item.id !== outboxId);
			return { outboxId, outcome: "cancelled", state: "CANCELLED", stateReason: null };
		}),
		getOutboxItem: vi.fn<ScheduledSendsPort["getOutboxItem"]>(async () => requested),
	};
	const requestApproval = vi.fn<SendApprovalPort["requestApproval"]>(async () => requested);
	const controller = createScheduledSendsController(port, { requestApproval });
	const notice = createSchedulingNoticeController({
		getSchedulingNotice: async () => ({ acknowledgedAt: 1 }),
		acknowledgeSchedulingNotice: async () => ({ acknowledgedAt: 1 }),
	});
	await Promise.all([controller.load(), notice.load()]);
	const view = render(
		createElement(DesktopScheduledView, { controller, notice, settings, ...props }),
	);
	const show = async (next: readonly ApiScheduledSend[]) => {
		listed = next;
		await act(() => controller.load());
	};
	/** The hub's news about the send that waits for a new approval. */
	const become = async (item: OutboxItem) => {
		requested = item;
		await act(() => controller.load());
	};
	return { controller, port, requestApproval, show, become, view };
}

const row = (sequence: number): HTMLElement => {
	const item = screen
		.getByRole("heading", { level: 4, name: new RegExp(`^dytest-${sequence}@`) })
		.closest("li");
	if (item === null) throw new Error("DYTEST row missing");
	return item;
};
const buttons = (element: HTMLElement): (string | null)[] =>
	within(element)
		.queryAllByRole("button")
		.map(({ textContent }) => textContent);
const press = (name: string, scope: HTMLElement = document.body): Promise<void> =>
	act(async () => {
		fireEvent.click(within(scope).getByRole("button", { name }));
	});
const report = (): HTMLElement => {
	const element = document.querySelector<HTMLElement>("[data-action-status]");
	if (element === null) throw new Error("DYTEST report missing");
	return element;
};

beforeEach(() => {
	vi.useFakeTimers({ now: NOW, toFake: ["Date", "setInterval", "clearInterval"] });
	const actual = new Intl.DateTimeFormat().resolvedOptions();
	vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
		...actual,
		timeZone: "Europe/London",
	});
});
afterEach(async () => {
	cleanup();
	await closeApprovals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("the scheduled messages", () => {
	it("are grouped by account with their frozen window", async () => {
		await mount([
			send(1, { account: 2, alias: "work" }),
			send(2, { schedule: { latenessSec: 900, holdIfNewInbound: false } }),
			send(3, {
				notBefore: NOW + 7_200_000,
				inConversation: false,
				summary: { moreRecipients: 2, destinationTruncated: true },
			}),
		]);
		expect(
			// The first region is the whole view.
			screen
				.getAllByRole("region")
				.slice(1)
				.map((region) => [
					within(region).getByRole("heading", { level: 3 }).textContent,
					within(region)
						.queryAllByRole("heading", { level: 4 })
						.map(({ textContent }) => textContent),
				]),
		).toEqual([
			["dytest-1", ["dytest-3@example.invalid… and 2 more", "dytest-2@example.invalid"]],
			["work", ["dytest-1@example.invalid"]],
		]);
		expect(
			within(row(1))
				.getAllByRole("definition")
				.map(({ textContent }) => textContent),
		).toEqual([
			"Monday 2026-12-21 09:00 (UTC-06:00, America/Chicago), in 2 days" +
				"On this device: Monday 2026-12-21 15:00 (UTC+00:00, Europe/London)",
			"Up to 1 hour later, Monday 2026-12-21 10:00 (UTC-06:00, America/Chicago), in 3 days" +
				"On this device: Monday 2026-12-21 16:00 (UTC+00:00, Europe/London)",
			"It isn't sent",
		]);
		expect(row(2).textContent).toContain("Up to 15 minutes later");
		expect(row(2).textContent).toContain("It is still sent");
		expect(row(3).textContent).not.toContain("If a new reply arrives first");
		expect(row(3).querySelector("bdi")?.textContent).toBe("dytest-3@example.invalid…");
	});

	it("can be limited to one account", async () => {
		await mount([send(1, { account: 2 }), send(2)], {}, { accountId: ulid(9002) });
		expect(screen.getAllByRole("heading", { level: 4 })).toHaveLength(1);
		expect(row(1)).toBeTruthy();
	});

	it("show their state and only the actions that are still possible", async () => {
		await mount([
			send(1),
			send(2, { state: "SENDING" }),
			send(3, { state: "RETRY_WAIT" }),
			send(4, { state: "UNKNOWN" }),
			send(5, { reason: "missed" }),
			send(6, { reason: "restored" }),
			send(7, { reason: "new_reply" }),
			send(8, { reason: "not_found" }),
		]);
		const change = ["Reschedule", "Send now"];
		const state = (sequence: number) => row(sequence).querySelector("p")?.textContent;
		expect(
			[1, 2, 3, 4, 5, 6, 7, 8].map((sequence) => [state(sequence), buttons(row(sequence))]),
		).toEqual([
			["Scheduled", ["Cancel and return to draft", ...change]],
			["Sending", []],
			["Waiting to retry", []],
			["Send outcome unknown", []],
			["Missed: Needs new approval", change],
			["Needs new approval: Restored from backup, may already have been sent", change],
			["Needs new approval: New reply received", change],
			["Needs new approval: May already have been sent", change],
		]);
		const claims = [
			"It wasn't sent",
			"It may already have gone out",
			"Sending has already started",
		];
		expect(
			[1, 2, 3, 4, 5, 6, 7, 8].map((sequence) =>
				claims.findIndex((claim) => row(sequence).textContent.includes(claim)),
			),
		).toEqual([-1, 2, 2, 2, 0, 1, 0, 1]);
	});

	it("keep only the planned time once an approval no longer counts", async () => {
		await mount([send(1), send(2, { reason: "missed" }), send(3, { reason: "not_found" })]);
		const terms = (sequence: number) =>
			[...row(sequence).querySelectorAll("dt")].map(({ textContent }) => textContent);
		expect([1, 2, 3].map(terms)).toEqual([
			["Goes out", "At the latest", "If a new reply arrives first"],
			["Was planned for"],
			["Was planned for"],
		]);
		expect(row(2).textContent).toContain("it won't be without your new approval");
		expect(row(3).textContent).toContain("Without your new approval it won't be sent again.");
	});

	it("offer no new time or send for a read-only account", async () => {
		await mount([
			send(1, { accountMode: "read_only" }),
			send(2, { accountMode: "read_only", reason: "missed" }),
		]);
		expect(buttons(row(1))).toEqual(["Cancel and return to draft"]);
		expect(buttons(row(2))).toEqual([]);
		expect(screen.getAllByText(/^This account is read-only/)).toHaveLength(2);
	});

	it.each([
		["skew", /clocks .* differ by more than two minutes/],
		["clock", /time couldn't be confirmed/],
		["read", /conversation couldn't be checked/],
		["account", /account can't send/],
		["preflight", /account check before sending failed/],
		["data", /saved message couldn't be read/],
	] as const)("explain a %s hold", async (kind, text) => {
		await mount([send(1, { hold: { kind, since: NOW - 300_000 } })]);
		expect(row(1).textContent).toContain("On hold (started 5 minutes ago): ");
		expect(row(1).textContent).toMatch(text);
		expect(row(1).textContent).toContain("It goes out only if that clears in time.");
	});

	it("say what the hub can't tell and what stops every send", async () => {
		await mount([send(1)], {
			holdsKnown: false,
			nextId: null,
			scheduling: { mode: "sidecar", scheduler: "unavailable", syncPaused: true },
		});
		expect(screen.getByText(/can't tell at the moment whether any of these/)).toBeTruthy();
		expect(screen.getByText(/^Scheduled sending isn't running right now/)).toBeTruthy();
		expect(screen.getByText(/only while this computer is on, awake and online/)).toBeTruthy();
		expect(screen.getByText("Sync is paused. That doesn't pause scheduled messages.")).toBeTruthy();
	});

	it("keep relative times current without asking the hub", async () => {
		const { port } = await mount([send(1, { notBefore: NOW + 3_600_000 })]);
		expect(row(1).textContent).toContain("in 1 hour");
		act(() => {
			vi.advanceTimersByTime(3_660_000);
		});
		expect(row(1).textContent).toContain("1 minute ago");
		// A passed time changes only the text: no timer sends, cancels or asks for an approval.
		expect(port.pageScheduledSends).toHaveBeenCalledOnce();
		expect(port.cancelOutboxItem).not.toHaveBeenCalled();
	});

	it("stay on screen when a refresh fails", async () => {
		const { port } = await mount([send(1)]);
		port.pageScheduledSends.mockRejectedValueOnce(new Error("DYTEST offline"));
		await press("Refresh");
		expect(screen.getByRole("alert").textContent).toMatch(/may be out of date/);
		expect(row(1)).toBeTruthy();
		await press("Refresh");
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("can be loaded again after a first failure", async () => {
		const port = {
			pageScheduledSends: vi
				.fn<ScheduledSendsPort["pageScheduledSends"]>()
				.mockRejectedValueOnce(new Error("DYTEST offline"))
				.mockResolvedValue(page([])),
			cancelOutboxItem: vi.fn<ScheduledSendsPort["cancelOutboxItem"]>(),
			getOutboxItem: vi.fn<ScheduledSendsPort["getOutboxItem"]>(),
		};
		const controller = createScheduledSendsController(port, {
			requestApproval: vi.fn<SendApprovalPort["requestApproval"]>(),
		});
		const notice = createSchedulingNoticeController({
			getSchedulingNotice: async () => ({ acknowledgedAt: 1 }),
			acknowledgeSchedulingNotice: async () => ({ acknowledgedAt: 1 }),
		});
		render(createElement(DesktopScheduledView, { controller, notice, settings }));
		expect(screen.getByText("Loading your scheduled messages.")).toBeTruthy();
		// The view asks for its own first list.
		await act(() => vi.waitFor(() => expect(controller.getSnapshot().reading).toBe("failed")));
		expect(port.pageScheduledSends).toHaveBeenCalledOnce();
		expect(screen.getByRole("alert").textContent).toMatch(/couldn't be loaded/);
		expect(screen.queryByText("No scheduled messages.")).toBeNull();
		await press("Refresh");
		expect(screen.getByText("No scheduled messages.")).toBeTruthy();
	});
});

describe("changing a scheduled message", () => {
	it("cancels with one press and leads back to the draft", async () => {
		const opened = vi.fn<(draftId: string) => void>();
		const { port, requestApproval } = await mount([send(1), send(2)], {}, { onOpenDraft: opened });
		await press("Cancel and return to draft", row(1));
		expect(port.cancelOutboxItem).toHaveBeenCalledExactlyOnceWith(ulid(1), expect.anything());
		expect(requestApproval).not.toHaveBeenCalled();
		expect(screen.getAllByRole("heading", { level: 4 })).toHaveLength(1);
		expect(within(report()).queryByRole("alert")).toBeNull();
		expect(report().textContent).toContain(
			"The message to dytest-1@example.invalid won't be sent. It is back in your drafts.",
		);
		await press("Open the draft", report());
		expect(opened).toHaveBeenCalledExactlyOnceWith(ulid(5001));
		await press("Dismiss");
		expect(document.querySelector("[data-action-status]")).toBeNull();
	});

	it("reschedules by cancelling and asking for approval of the new time", async () => {
		const { port, requestApproval } = await mount([
			send(1, { schedule: { latenessSec: 14_400, holdIfNewInbound: false } }),
		]);
		await press("Reschedule");
		expect(port.cancelOutboxItem).not.toHaveBeenCalled();
		expect(row(1).textContent).toContain("Continuing cancels the current schedule first.");
		await press("Tomorrow at 09:00");
		await press("Continue to approval");
		expect(port.cancelOutboxItem).toHaveBeenCalledExactlyOnceWith(ulid(1), expect.anything());
		const schedule: ScheduleAt = {
			kind: "at",
			notBefore: Date.parse("2026-12-19T15:00:00Z"),
			zone: ZONE,
			localWallTime: "2026-12-19T09:00-06:00",
			latenessSec: 14_400,
			holdIfNewInbound: false,
		};
		expect(requestApproval).toHaveBeenCalledExactlyOnceWith(
			{ accountId: ulid(9001), draftId: ulid(5001), rev: 4, schedule },
			expect.anything(),
		);
		expect(report().textContent).toContain("counts only after you approve it");
		expect(report().textContent).not.toMatch(/rescheduled|is scheduled/i);
	});

	it("doesn't contradict a list in which the draft is scheduled again", async () => {
		const { show } = await mount([send(1)]);
		await press("Cancel and return to draft");
		expect(report().textContent).toContain("won't be sent");
		const next = send(2);
		await show([
			{ ...next, item: { ...next.item, draftId: ulid(5001) } } as typeof next,
			send(3, { reason: "missed" }),
		]);
		expect(report().textContent).toBe(
			"The message to dytest-1@example.invalid was approved again. The list below shows its current state.Dismiss",
		);
	});

	it("warns about a message that may be out instead of asking for a new approval", async () => {
		const { port, requestApproval } = await mount([send(1)]);
		port.cancelOutboxItem.mockResolvedValueOnce({
			outboxId: ulid(1),
			outcome: "unchanged",
			state: "NEEDS_REAPPROVAL",
			stateReason: "not_found",
		});
		await press("Send now");
		await press("Continue to approval");
		expect(within(report()).getByRole("alert").textContent).toBe(
			"The message to dytest-1@example.invalid may already have gone out. Check the conversation before you schedule or send it again.",
		);
		expect(buttons(report())).toEqual(["Dismiss"]);
		expect(requestApproval).not.toHaveBeenCalled();
	});

	it("asks before Send now gives up the schedule", async () => {
		const { port, requestApproval } = await mount([send(1)]);
		await press("Send now");
		await press("Back");
		expect(buttons(row(1))).toHaveLength(3);
		await press("Send now");
		expect(port.cancelOutboxItem).not.toHaveBeenCalled();
		expect(row(1).textContent).toContain("only after you approve it with your PIN");
		await press("Continue to approval");
		expect(port.cancelOutboxItem).toHaveBeenCalledOnce();
		expect(requestApproval.mock.calls[0]?.[0]).toMatchObject({ schedule: { kind: "now" } });
		expect(report().textContent).toContain("goes out only after you approve it");
	});

	it("offers a missed message again without calling it scheduled", async () => {
		const { port, requestApproval } = await mount([send(1, { reason: "missed" })]);
		port.cancelOutboxItem.mockResolvedValueOnce({
			outboxId: ulid(1),
			outcome: "unchanged",
			state: "NEEDS_REAPPROVAL",
			stateReason: "missed",
		});
		await press("Send now");
		expect(row(1).textContent).toContain("The earlier approval no longer counts.");
		expect(row(1).textContent).not.toContain("cancels the current schedule");
		await press("Continue to approval");
		expect(requestApproval).toHaveBeenCalledOnce();
	});

	it("closes an open choice when sending starts", async () => {
		const { show } = await mount([send(1)]);
		await press("Reschedule");
		expect(screen.getByRole("button", { name: "Continue to approval" })).toBeTruthy();
		await show([send(1, { state: "SENDING" })]);
		expect(buttons(row(1))).toEqual([]);
	});

	it("allows no second change while one is running", async () => {
		const { port } = await mount([send(1), send(2)]);
		const answer = Promise.withResolvers<ApiOutboxCancelResult>();
		port.cancelOutboxItem.mockReturnValueOnce(answer.promise);
		await press("Cancel and return to draft", row(1));
		expect(report().dataset.actionStatus).toBe("cancelling");
		expect(buttons(report())).toEqual([]);
		for (const button of within(row(2)).getAllByRole<HTMLButtonElement>("button"))
			expect(button.disabled).toBe(true);
		await act(async () => answer.reject(new Error("DYTEST lost")));
		expect(report().dataset.actionStatus).toBe("unconfirmed");
	});

	it("warns that an unconfirmed message may still go out", async () => {
		const { port } = await mount([send(1)]);
		port.cancelOutboxItem.mockRejectedValueOnce(new Error("DYTEST lost"));
		await press("Cancel and return to draft");
		expect(within(report()).getByRole("alert").textContent).toContain("It may still go out.");
		expect(buttons(report())).toEqual(["Try again", "Dismiss"]);
		await press("Try again");
		expect(report().dataset.actionStatus).toBe("cancelled");
	});

	it.each([
		["SENDING", "Sending the message to dytest-1@example.invalid has already started"],
		["SENT", "The message to dytest-1@example.invalid was already sent."],
		["FAILED", "Sending the message to dytest-1@example.invalid already failed."],
	] as const)("tells the truth when the message is already %s", async (state, text) => {
		const { port, requestApproval } = await mount([send(1)]);
		port.cancelOutboxItem.mockResolvedValueOnce({
			outboxId: ulid(1),
			outcome: "unchanged",
			state,
			stateReason: null,
		});
		await press("Send now");
		await press("Continue to approval");
		expect(within(report()).getByRole("alert").textContent).toContain(text);
		expect(requestApproval).not.toHaveBeenCalled();
	});

	it("keeps the draft reachable when the approval doesn't open", async () => {
		const opened = vi.fn<(draftId: string) => void>();
		const { requestApproval } = await mount([send(1)], {}, { onOpenDraft: opened });
		requestApproval.mockRejectedValueOnce(new Error("DYTEST window"));
		await press("Send now");
		await press("Continue to approval");
		expect(report().textContent).toContain("won't be sent until you approve it");
		expect(buttons(report())).toEqual(["Try again", "Open the draft", "Dismiss"]);
		await press("Open the draft", report());
		expect(opened).toHaveBeenCalledExactlyOnceWith(ulid(5001));
	});

	it.each<[SendApprovalProblem, RegExp, boolean]>([
		["changed", /The draft was changed after you planned this message\. Open the draft/, false],
		["refused", /The hub refused to prepare it\. Open the draft and ask there\./, true],
		["unknown", /it isn't clear whether it took the new request\./, true],
		["SCHEDULE_LIMIT", /^When you asked, this account had 100 scheduled sends/, true],
	])("says why no new send waits after %s", async (problem, text, repeatable) => {
		const { requestApproval } = await mount([send(1)], {}, { onOpenDraft: () => {} });
		requestApproval.mockRejectedValueOnce(new SendApprovalError(problem));
		await press("Send now");
		await press("Continue to approval");
		const [first, second] = [...report().querySelectorAll("p")].map((line) => line.textContent);
		expect(first).toContain("won't be sent until you approve it");
		expect(second).toMatch(text);
		expect(buttons(report())).toEqual([
			...(repeatable ? ["Try again"] : []),
			"Open the draft",
			"Dismiss",
		]);
	});
});

describe("a message that waits for a new approval", () => {
	const OPEN = "Open the trusted window";
	const item = (state: OutboxState, change = {}) => proposal(70, state, change);

	async function asked(way: "Send now" | "Reschedule" = "Send now") {
		const { approvals, openReview, cancelOutboxItem } = approvalsHarness();
		const mounted = await mount([send(1)], {}, { approvals, onOpenDraft: () => {} });
		await press(way);
		if (way === "Reschedule") await press("Tomorrow at 09:00");
		await press("Continue to approval");
		return { ...mounted, openReview, cancelOutboxItem };
	}

	it.each([
		["Send now", "It goes out only after you approve it."],
		["Reschedule", "Its new time counts only after you approve it."],
	] as const)("is a draft again after %s, and leads to the window once more", async (way, text) => {
		const { openReview } = await asked(way);
		expect(within(report()).getAllByRole("status")[0]?.textContent).toBe(
			`The message to dytest-1@example.invalid is a draft again. ${text}`,
		);
		expect(buttons(report())).toEqual([OPEN, "Open the draft", "Dismiss"]);
		await press(OPEN);
		expect(openReview).toHaveBeenCalledExactlyOnceWith(
			{ kind: "send", ids: [item("PENDING_APPROVAL").id] },
			expect.any(AbortSignal),
		);
		expect(within(report()).getAllByRole("status")[1]?.textContent).toBe(
			"The trusted window opened. You approve this send there. Without your approval it doesn't go out. To withdraw it, change its draft in the inbox and save it.",
		);
	});

	it("can be taken back once it is approved, and is a draft again then", async () => {
		const { become, cancelOutboxItem } = await asked();
		await become(item("APPROVED", { updatedAt: NOW, notBefore: NOW + 10_000 }));
		expect(report().textContent).toContain("The message to dytest-1@example.invalid is approved.");
		expect(within(report()).getByRole("timer").textContent).toBe("10 more seconds");
		expect(buttons(report())).toEqual(["Take back", "Dismiss"]);
		await press("Take back");
		expect(cancelOutboxItem).toHaveBeenCalledOnce();
		await become(item("CANCELLED"));
		expect(report().textContent).toBe(
			"The message to dytest-1@example.invalid was taken back. It is back in your drafts.Open the draftDismiss",
		);
	});

	it.each<[OutboxState, object, string, "status" | "alert", string[]]>([
		["SENDING", {}, "The message to X is on its way.", "status", []],
		["RETRY_WAIT", {}, "The message to X is on its way.", "status", []],
		["UNKNOWN", {}, "The hub doesn't know yet whether the message to X was sent.", "status", []],
		["SENT", {}, "The message to X was sent.", "status", []],
		[
			"FAILED",
			{},
			"Sending the message to X failed. It is back in your drafts.",
			"alert",
			["Open the draft"],
		],
		[
			"REJECTED",
			{},
			"You refused the message to X, so it won't be sent. It is back in your drafts.",
			"status",
			["Open the draft"],
		],
		[
			"SUPERSEDED",
			{},
			"The draft of the message to X was changed, so it won't be sent as it was.",
			"status",
			["Open the draft"],
		],
		[
			"EXPIRED",
			{},
			"The message to X wasn't approved in time. It is back in your drafts.",
			"status",
			["Open the draft"],
		],
		[
			"NEEDS_REAPPROVAL",
			{ stateReason: "credential_lost" },
			"The message to X wasn't sent and needs a new approval. It is back in your drafts.",
			"alert",
			["Open the draft"],
		],
		[
			"NEEDS_REAPPROVAL",
			{ stateReason: "not_found" },
			"The message to X may have gone out. Check the conversation before you send it again.",
			"alert",
			["Open the draft"],
		],
	])("reports what the hub says of it: %s %j", async (state, change, text, role, offered) => {
		const { become } = await asked();
		await become(item(state, change));
		expect(within(report()).getAllByRole(role)[0]?.textContent).toBe(
			text.replace("X", "dytest-1@example.invalid"),
		);
		expect(buttons(report())).toEqual([...offered, "Dismiss"]);
	});

	it("keeps the focus in the view when the pressed button goes away", async () => {
		const { become } = await asked();
		const open = within(report()).getByRole("button", { name: OPEN });
		open.focus();
		await become(item("REJECTED"));
		expect(open.isConnected).toBe(false);
		expect(document.activeElement).toBe(
			screen.getByRole("heading", { level: 2, name: "Scheduled messages" }),
		);
	});
});

it("never offers to approve or change several messages at once", async () => {
	await mount([send(1), send(2)]);
	expect(screen.queryByRole("checkbox")).toBeNull();
	expect(screen.queryByRole("button", { name: /\ball\b/i })).toBeNull();
});
