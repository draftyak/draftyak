import {
	ApiClientError,
	type ApiClientErrorCode,
	type ApiOutboxCancelResult,
} from "@draftyak/client";
import type { OutboxItem, OutboxState } from "@draftyak/protocol/entities/outbox";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SendSteps, type SendStepsProps } from "../../src/approvals/SendSteps.tsx";
import type { ReviewOpening } from "../../src/approvals/send-approvals.ts";
import { id, proposal } from "../composer/draft-fixtures.ts";
import { type ApprovalsHarness, approvalsHarness, closeApprovals } from "./approvals-fixture.ts";

const waits = proposal(70, "PENDING_APPROVAL");
const APPROVED_AT = 1_700_000_000_000;
const approved = proposal(70, "APPROVED", {
	updatedAt: APPROVED_AT,
	notBefore: APPROVED_AT + 10_000,
	deliverBy: APPROVED_AT + 900_000,
});

let harness: ApprovalsHarness;

function show(item: OutboxItem, place: Pick<SendStepsProps, "besideReply"> = {}) {
	const { approvals } = harness;
	const steps = (next: OutboxItem) =>
		createElement(SendSteps, { approvals, item: next, ownerZone: "America/Chicago", ...place });
	const { rerender } = render(steps(item));
	return (next: OutboxItem) => rerender(steps(next));
}
const button = (name: string): HTMLElement | null => screen.queryByRole("button", { name });
const off = (name: string): boolean => button(name)?.getAttribute("aria-disabled") === "true";
const press = (name: string, detail = 1): Promise<void> =>
	act(async () => {
		fireEvent.click(screen.getByRole("button", { name }), { detail });
	});
const news = (): string | null => screen.getByRole("status").textContent;
const problem = (): string | null | undefined => screen.queryByRole("alert")?.textContent;
const wait = (milliseconds: number): void =>
	act(() => {
		// In small steps, as the page's own timer sees them.
		for (let step = 0; step < milliseconds; step += 100) {
			harness.wait(100);
			vi.advanceTimersByTime(100);
		}
	});

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: 0 });
	harness = approvalsHarness();
});
afterEach(async () => {
	cleanup();
	await closeApprovals();
	vi.useRealTimers();
});

const OPEN = "Open the trusted window";
const AGAIN = "Show the trusted window again";
const OPENED =
	"The trusted window opened. You approve this send there. Without your approval it doesn't go out.";
const EXPLAINED = "The trusted window opened. It says why you can't approve this send there.";
const WITHDRAWAL = "To withdraw it, change its draft in the inbox and save it.";

describe("a send that waits for the approval", () => {
	it("leads to the window and says how to approve it and how to withdraw it", async () => {
		const answer = Promise.withResolvers<ReviewOpening>();
		harness.openReview.mockReturnValue(answer.promise);
		show(waits);
		expect(news()).toBe("");
		await press(OPEN);
		expect(news()).toBe("Opening the trusted window.");
		expect(off(OPEN)).toBe(true);
		await press(OPEN);
		await act(async () => answer.resolve({ status: "opened", code: null }));
		expect(news()).toBe(`${OPENED} ${WITHDRAWAL}`);
		expect(harness.openReview).toHaveBeenCalledExactlyOnceWith(
			{ kind: "send", ids: [id(70)] },
			expect.any(AbortSignal),
		);
		expect(off(AGAIN)).toBe(false);
		await press(AGAIN);
		expect(harness.openReview).toHaveBeenCalledTimes(2);
	});

	it("opens one window for a double click and for a key that is held down", async () => {
		show(waits);
		await press(OPEN, 1);
		await press(AGAIN, 2);
		expect(harness.openReview).toHaveBeenCalledOnce();
		const held = fireEvent.keyDown(screen.getByRole("button", { name: AGAIN }), {
			key: "Enter",
			repeat: true,
		});
		expect(held).toBe(false);
	});

	it.each<[ReviewOpening, string]>([
		[
			{ status: "BUSY", code: "PANEL_BUSY" },
			"The trusted window is busy with something else. Finish that there, then try again. Code: PANEL_BUSY",
		],
		[
			{ status: "UNCONFIRMED", code: "DEVICE_NOT_CONFIRMED" },
			"Your hub hasn't confirmed this computer, so you can't approve a send here. Confirm this computer first. Code: DEVICE_NOT_CONFIRMED",
		],
		[
			{ status: "FORBIDDEN", code: "DEVICE_CAPABILITY_MISSING" },
			"Your hub doesn't let this computer approve a send. Approve it on a computer that may. Code: DEVICE_CAPABILITY_MISSING",
		],
		[
			{ status: "STALE", code: "NOT_FOUND" },
			"This send doesn't wait for your approval any more, so the trusted window didn't open. Code: NOT_FOUND",
		],
		[
			{ status: "INVALID", code: "OPERATION_MISMATCH" },
			"The hub's answer failed its checks, so the trusted window didn't open. Try again. Code: OPERATION_MISMATCH",
		],
		[{ status: "UNAVAILABLE", code: null }, "The trusted window couldn't be opened. Try again."],
		[
			{ status: "UNAVAILABLE", code: "HUB_NOT_READY", help: "DYTEST help." },
			"The trusted window couldn't be opened. DYTEST help. Code: HUB_NOT_READY",
		],
	])("says once why the window didn't open: %j", async (answer, text) => {
		harness.openReview.mockResolvedValue(answer);
		show(waits);
		await press(OPEN);
		expect(problem()).toBe(text);
		expect(news()).toBe("");
		expect(off(OPEN)).toBe(false);
	});

	it("leaves the reason to a window that shows it itself", async () => {
		harness.openReview.mockResolvedValue({ status: "explained", code: null });
		show(waits);
		await press(OPEN);
		expect(news()).toBe(`${EXPLAINED} ${WITHDRAWAL}`);
		expect(problem()).toBeUndefined();
	});

	it.each<[ReviewOpening["status"], string]>([
		["opened", OPENED],
		["explained", EXPLAINED],
	])("leaves it to the reply beside it to say how to withdraw it: %s", async (status, text) => {
		harness.openReview.mockResolvedValue({ status, code: null });
		show(waits, { besideReply: true });
		await press(OPEN);
		expect(news()).toBe(text);
	});

	it("says in a browser where to approve it, and offers no button", () => {
		harness = approvalsHarness("browser");
		show(waits);
		expect(screen.queryAllByRole("button")).toEqual([]);
		expect(document.body.textContent).toBe(
			"This page can't open that window. Approve this send in the DraftYak app, on a computer that your hub has confirmed.",
		);
	});

	it("shows nothing about the window that was opened for another send", async () => {
		const update = show(waits);
		await press(OPEN);
		update(proposal(71, "PENDING_APPROVAL"));
		expect(news()).toBe("");
		expect(button(OPEN)).not.toBeNull();
	});
});

describe("an approved send", () => {
	const left = (): string | null | undefined => screen.queryByRole("timer")?.textContent;

	it("counts the seconds from the hub's answer and not from this computer's clock", async () => {
		// An hour ahead of the hub, and a day behind it later.
		vi.setSystemTime(APPROVED_AT + 3_600_000);
		const update = show(waits);
		update(approved);
		expect(news()).toBe("This send is approved. You can take it back for a moment.");
		expect(left()).toBe("10 more seconds");
		wait(1100);
		expect(left()).toBe("9 more seconds");
		vi.setSystemTime(APPROVED_AT - 86_400_000);
		wait(7000);
		expect(left()).toBe("2 more seconds");
		update({ ...approved });
		expect(left()).toBe("2 more seconds");
		wait(1000);
		expect(left()).toBe("1 more second");
		wait(1000);
		expect(left()).toBeUndefined();
		expect(document.body.textContent).toContain(
			"It can go out at any moment, but you can still try to take it back.",
		);
		expect(off("Take back")).toBe(false);
	});

	it("is taken back once, and the button stays until the page has read it again", async () => {
		const answer = Promise.withResolvers<ApiOutboxCancelResult>();
		harness.cancelOutboxItem.mockReturnValue(answer.promise);
		const update = show(approved);
		await press("Take back");
		expect(news()).toBe("Taking this send back.");
		expect(off("Take back")).toBe(true);
		await press("Take back");
		await act(async () =>
			answer.resolve({
				outboxId: id(70),
				outcome: "cancelled",
				state: "CANCELLED",
				stateReason: null,
			}),
		);
		expect(news()).toBe("This send was taken back, so it doesn't go out.");
		expect(left()).toBeUndefined();
		expect(off("Take back")).toBe(true);
		await press("Take back");
		expect(harness.cancelOutboxItem).toHaveBeenCalledOnce();
		update(proposal(70, "CANCELLED"));
		expect(button("Take back")).toBeNull();
		expect(news()).toBe("");
	});

	it.each<[ApiOutboxCancelResult["state"], ApiOutboxCancelResult["stateReason"], string]>([
		["SENDING", null, "This send was already on its way, so it couldn't be taken back."],
		["SENT", null, "This was already sent, so it couldn't be taken back."],
		[
			"NEEDS_REAPPROVAL",
			"not_found",
			"This couldn't be taken back, and it may have gone out. Look among your sent messages before you send it again.",
		],
	])("says that it was too late when the hub answers %s", async (state, stateReason, text) => {
		harness.cancelOutboxItem.mockResolvedValue({
			outboxId: id(70),
			outcome: "unchanged",
			state,
			stateReason,
		});
		show(approved);
		await press("Take back");
		expect(problem()).toBe(text);
		expect(off("Take back")).toBe(true);
	});

	it.each<[ApiClientErrorCode, string, boolean]>([
		[
			"NOT_FOUND",
			"The hub didn't find this send, so it couldn't be taken back. It may still go out.",
			true,
		],
		[
			"FORBIDDEN",
			"Your hub doesn't let this computer take a send back, so this one still goes out.",
			false,
		],
	])("never calls a send stopped after the refusal %s", async (code, text, settled) => {
		harness.cancelOutboxItem.mockRejectedValue(new ApiClientError(code));
		show(approved);
		await press("Take back");
		expect(problem()).toBe(text);
		expect(news()).toBe("This send is approved.");
		expect(left()).toBeUndefined();
		expect(off("Take back")).toBe(settled);
	});

	it("doesn't go on promising to take a planned send back after a refusal", async () => {
		harness.cancelOutboxItem.mockRejectedValue(new ApiClientError("FORBIDDEN"));
		const notBefore = Date.UTC(2027, 0, 1, 16);
		show(proposal(70, "SCHEDULED", { notBefore, deliverBy: notBefore + 3_600_000 }));
		await press("Take back");
		expect(problem()).toMatch(/doesn't let this computer take a send back/);
		expect(news()).toBe(
			"This send is approved and goes out at 2027-01-01T10:00-06:00 (America/Chicago).",
		);
	});

	it("can be tried again when nobody knows what became of it", async () => {
		harness.cancelOutboxItem.mockRejectedValueOnce(new Error("DYTEST private"));
		show(approved);
		await press("Take back");
		expect(problem()).toBe(
			"The hub didn't answer, so it isn't clear whether this send was taken back. It may still go out.",
		);
		expect(left()).toBe("10 more seconds");
		expect(off("Take back")).toBe(false);
		await press("Take back");
		expect(problem()).toBeUndefined();
		expect(news()).toBe("This send was taken back, so it doesn't go out.");
	});

	it("names the chosen time in place of the seconds", () => {
		const notBefore = Date.UTC(2027, 0, 1, 16);
		show(proposal(70, "SCHEDULED", { notBefore, deliverBy: notBefore + 3_600_000 }));
		expect(news()).toBe(
			"This send is approved and goes out at 2027-01-01T10:00-06:00 (America/Chicago). Until then you can take it back.",
		);
		expect(left()).toBeUndefined();
		expect(button("Take back")).not.toBeNull();
	});

	it.each<[OutboxState, string]>([
		["SENDING", "This send is on its way, so it can't be taken back any more."],
		["RETRY_WAIT", "This send is on its way, so it can't be taken back any more."],
		[
			"UNKNOWN",
			"The hub doesn't know yet whether this was sent, so it can't be taken back any more.",
		],
	])("offers nothing once it is %s", (state, text) => {
		show(proposal(70, state));
		expect(news()).toBe(text);
		expect(screen.queryAllByRole("button")).toEqual([]);
	});

	it("doesn't put the focus of the first button on the one that takes it back", async () => {
		const update = show(waits);
		const open = screen.getByRole("button", { name: OPEN });
		open.focus();
		update(approved);
		expect(open.isConnected).toBe(false);
		expect(document.activeElement).toBe(document.body);
	});
});
