// @vitest-environment node
import {
	ApiClientError,
	type ApiClientErrorCode,
	type ApiOutboxCancelResult,
} from "@draftyak/client";
import type { OutboxItem } from "@draftyak/protocol/entities/outbox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewOpening, TakeBackStatus } from "../../src/approvals/send-approvals.ts";
import { id, proposal } from "../composer/draft-fixtures.ts";
import { closeApprovals, approvalsHarness as harness } from "./approvals-fixture.ts";

const SEND = id(70);
const OTHER = id(71);

afterEach(async () => {
	await closeApprovals();
	vi.useRealTimers();
});

const approved = (notBefore: number, updatedAt: number): OutboxItem =>
	proposal(70, "APPROVED", { notBefore, deliverBy: notBefore + 900_000, updatedAt });

describe("opening the trusted window", () => {
	it("names one send and nothing else, and says when the window opened", async () => {
		const { approvals, openReview, onNews } = harness();
		const opening = approvals.open(SEND);
		expect(approvals.getSnapshot().opening).toEqual({
			outboxId: SEND,
			status: "opening",
			code: null,
		});
		await opening;
		expect(openReview.mock.calls).toEqual([
			[{ kind: "send", ids: [SEND] }, expect.any(AbortSignal)],
		]);
		expect(approvals.getSnapshot().opening).toEqual({
			outboxId: SEND,
			status: "opened",
			code: null,
		});
		expect(onNews).not.toHaveBeenCalled();
	});

	it("opens one window at a time", async () => {
		const answer = Promise.withResolvers<ReviewOpening>();
		const { approvals, openReview } = harness();
		openReview.mockReturnValueOnce(answer.promise);
		const first = approvals.open(SEND);
		await approvals.open(SEND);
		await approvals.open(OTHER);
		expect(openReview).toHaveBeenCalledOnce();
		expect(approvals.getSnapshot().opening?.outboxId).toBe(SEND);
		answer.resolve({ status: "opened", code: null });
		await first;
		await approvals.open(OTHER);
		expect(openReview).toHaveBeenCalledTimes(2);
		expect(approvals.getSnapshot().opening?.outboxId).toBe(OTHER);
	});

	it.each(["explained", "BUSY", "UNCONFIRMED", "FORBIDDEN", "INVALID", "UNAVAILABLE"] as const)(
		"keeps the answer %s with its code and its help",
		async (status) => {
			const answer = { status, code: "DYTEST_CODE", help: "DYTEST help" };
			const { approvals, openReview, onNews } = harness();
			openReview.mockResolvedValue(answer);
			await approvals.open(SEND);
			expect(approvals.getSnapshot().opening).toEqual({ outboxId: SEND, ...answer });
			expect(onNews).not.toHaveBeenCalled();
		},
	);

	it("has the page read a send again that doesn't wait any more", async () => {
		const { approvals, openReview, onNews } = harness();
		openReview.mockResolvedValue({ status: "STALE", code: "NOT_FOUND" });
		await approvals.open(SEND);
		expect(onNews).toHaveBeenCalledOnce();
	});

	it("takes a call that failed for a window that didn't open", async () => {
		const { approvals, openReview } = harness();
		openReview.mockRejectedValue(new Error("DYTEST private"));
		await approvals.open(SEND);
		expect(approvals.getSnapshot().opening).toEqual({
			outboxId: SEND,
			status: "UNAVAILABLE",
			code: null,
		});
	});

	it("does nothing where there is no such window", async () => {
		const { approvals } = harness("browser");
		expect(approvals.canOpen()).toBe(false);
		await approvals.open(SEND);
		expect(approvals.getSnapshot().opening).toBeNull();
		expect(harness().approvals.canOpen()).toBe(true);
	});
});

describe("taking a send back", () => {
	const answer = (
		state: ApiOutboxCancelResult["state"],
		stateReason: ApiOutboxCancelResult["stateReason"] = null,
	): ApiOutboxCancelResult => ({ outboxId: SEND, outcome: "unchanged", state, stateReason });

	it("asks the hub once and lets the page read the send again", async () => {
		const { approvals, cancelOutboxItem, onNews } = harness();
		const asking = approvals.takeBack(SEND);
		await approvals.takeBack(SEND);
		expect(approvals.getSnapshot().takingBack).toEqual({ outboxId: SEND, status: "asking" });
		expect(onNews).not.toHaveBeenCalled();
		await asking;
		expect(cancelOutboxItem.mock.calls.map(([outboxId]) => outboxId)).toEqual([SEND]);
		expect(approvals.getSnapshot().takingBack).toEqual({ outboxId: SEND, status: "done" });
		expect(onNews).toHaveBeenCalledOnce();
	});

	it.each<[TakeBackStatus, ApiOutboxCancelResult]>([
		["done", answer("CANCELLED")],
		["on_its_way", answer("SENDING")],
		["on_its_way", answer("RETRY_WAIT")],
		["on_its_way", answer("UNKNOWN")],
		["sent", answer("SENT")],
		["may_be_out", answer("NEEDS_REAPPROVAL", "not_found")],
		["may_be_out", answer("NEEDS_REAPPROVAL", "restored")],
		["over", answer("NEEDS_REAPPROVAL", "missed")],
		["over", answer("FAILED")],
		["over", answer("REJECTED")],
		["over", answer("SUPERSEDED")],
		["over", answer("EXPIRED")],
		// The hub would have cancelled these, so such an answer tells nothing.
		["unconfirmed", answer("PENDING_APPROVAL")],
		["unconfirmed", answer("APPROVED")],
		["unconfirmed", answer("SCHEDULED")],
	])("says %s for the hub's answer", async (status, result) => {
		const { approvals, cancelOutboxItem } = harness();
		cancelOutboxItem.mockResolvedValue(result);
		await approvals.takeBack(SEND);
		expect(approvals.getSnapshot().takingBack).toEqual({ outboxId: SEND, status });
	});

	it.each<[TakeBackStatus, ApiClientErrorCode]>([
		["missing", "NOT_FOUND"],
		["forbidden", "FORBIDDEN"],
		["unconfirmed", "UNAVAILABLE"],
	])("says %s after the failure %s", async (status, code) => {
		const { approvals, cancelOutboxItem } = harness();
		cancelOutboxItem.mockRejectedValue(new ApiClientError(code));
		await approvals.takeBack(SEND);
		expect(approvals.getSnapshot().takingBack).toEqual({ outboxId: SEND, status });
	});
});

describe("the time that is left", () => {
	it("counts down from what the hub gave, whatever time it is on this computer", () => {
		vi.useFakeTimers({ toFake: ["Date"], now: 0 });
		const { approvals, wait } = harness();
		const send = approved(1_700_000_010_000, 1_700_000_000_000);
		expect(approvals.timeLeft(send)).toBe(10_000);
		wait(3000);
		vi.setSystemTime(1_900_000_000_000);
		expect(approvals.timeLeft(send)).toBe(7000);
		wait(6999);
		expect(approvals.timeLeft(send)).toBe(1);
		wait(1);
		expect(approvals.timeLeft(send)).toBe(0);
		wait(60_000);
		expect(approvals.timeLeft(send)).toBe(0);
	});

	it("goes on from when the page heard of the approval, not from when it is shown", () => {
		const { approvals, wait } = harness();
		const send = approved(20_000, 10_000);
		approvals.hear([send]);
		wait(4000);
		approvals.hear([send]);
		expect(approvals.timeLeft(send)).toBe(6000);
	});

	it("learns from other answers that an approval is older than its first reading", () => {
		const { approvals, wait } = harness();
		approvals.hear([proposal(71, "PENDING_APPROVAL", { createdAt: 9000, updatedAt: 9000 })]);
		wait(5000);
		// Approved at 10000, and it's 14000 at the hub by now, at least.
		expect(approvals.timeLeft(approved(20_000, 10_000))).toBe(6000);
	});

	it("is over for a send whose time has passed or isn't known", () => {
		const { approvals } = harness();
		expect(approvals.timeLeft(approved(9000, 10_000))).toBe(0);
		expect(approvals.timeLeft(proposal(70, "APPROVED"))).toBe(0);
	});
});

it("aborts what is open when it closes, and tells nobody afterwards", async () => {
	const answer = Promise.withResolvers<ReviewOpening>();
	const signals: AbortSignal[] = [];
	const { approvals, openReview, onNews, cancelOutboxItem } = harness();
	openReview.mockImplementation((_review, signal) => {
		signals.push(signal);
		return answer.promise;
	});
	const heard = vi.fn();
	approvals.subscribe(heard);
	void approvals.open(SEND);
	await vi.waitFor(() => expect(signals).toHaveLength(1));
	heard.mockClear();
	const closed = vi.fn();
	const closing = approvals.close().then(closed);
	expect(signals[0]?.aborted).toBe(true);
	await Promise.resolve();
	expect(closed).not.toHaveBeenCalled();
	answer.resolve({ status: "STALE", code: null });
	await closing;
	expect(heard).not.toHaveBeenCalled();
	await approvals.takeBack(SEND);
	expect(cancelOutboxItem).not.toHaveBeenCalled();
	expect(onNews).not.toHaveBeenCalled();
});
