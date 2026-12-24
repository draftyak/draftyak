import { Account } from "@draftyak/protocol/entities/account";
import { OutboxItem } from "@draftyak/protocol/entities/outbox";
import { SchedulingStatus } from "@draftyak/protocol/hub-runtime";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
	ReviewWorkspace,
	type ReviewWorkspaceProps,
} from "../../src/approvals/ReviewWorkspace.tsx";

const accountId = "00000000000000000000000001";
const userId = "00000000000000000000000002";
const outboxId = "00000000000000000000000003";
const draftId = "00000000000000000000000004";
const notBefore = Date.parse("2030-01-15T17:45:00.000Z");
const deliverBy = Date.parse("2030-01-15T18:00:00.000Z");

afterEach(cleanup);

it("restores inspection after readback while keeping the approval queue visible", () => {
	const account = Account.parse({
		id: accountId,
		userId,
		alias: "dytest-schedule-recovery",
		channel: "email",
		mode: "full",
		status: "active",
		deletionDeadline: null,
		historyLimitDays: 30,
		disclosureVersion: 1,
		createdAt: 1,
		pluginInstanceId: "00000000000000000000000005",
		address: "owner@example.invalid",
	});
	const approved = OutboxItem.parse({
		id: outboxId,
		accountId,
		draftId,
		rev: 1,
		proposedBy: { kind: "owner", id: userId },
		contentHash: "a".repeat(64),
		flagsHash: "b".repeat(64),
		notBefore,
		deliverBy,
		requiredApprovals: 1,
		createdAt: notBefore - 120_000,
		updatedAt: notBefore - 60_000,
		state: "SCHEDULED",
		stateReason: null,
	});
	const missed = OutboxItem.parse({
		...approved,
		updatedAt: deliverBy + 1,
		state: "NEEDS_REAPPROVAL",
		stateReason: "missed",
	});
	const initialInspect = vi.fn();
	const recoveredInspect = vi.fn();
	const scheduled = {
		accountId,
		items: [approved],
		ownerZone: "UTC",
		scheduling: SchedulingStatus.parse({
			mode: "service",
			scheduler: "running",
			syncPaused: false,
		}),
		onInspect: initialInspect,
	} satisfies ReviewWorkspaceProps["scheduled"];
	const initial: ReviewWorkspaceProps = {
		account,
		queue: { accountId, status: "ready", items: [] },
		scheduled,
	};
	const mounted = render(createElement(ReviewWorkspace, initial));
	const queue = within(screen.getByRole("region", { name: "Pending approval queue" }));
	const schedule = within(screen.getByRole("region", { name: "Scheduled sends" }));
	const inspect = { name: "Inspect scheduled send" };
	expect(schedule.getByRole("cell", { name: "Scheduled" })).toBeDefined();
	expect(schedule.getByRole("button", inspect)).toBeDefined();
	expect(queue.getByText("No proposals awaiting approval")).toBeDefined();

	const currentQueue = { accountId, status: "ready", items: [missed] } as const;
	for (const [status, message] of [
		["loading", "Loading scheduled sends."],
		["unavailable", "Scheduled sends are unavailable."],
	] as const) {
		mounted.rerender(
			createElement(ReviewWorkspace, {
				account,
				queue: currentQueue,
				scheduled: { ...scheduled, status, stale: true },
			}),
		);
		expect(schedule.getByText(message)).toBeDefined();
		expect(schedule.queryByRole("button", inspect)).toBeNull();
		expect(schedule.queryByRole("rowheader", { name: outboxId })).toBeNull();
		expect(queue.getByText("Needs approval again")).toBeDefined();
		expect(queue.getByText("Delivery window missed")).toBeDefined();
	}

	mounted.rerender(
		createElement(ReviewWorkspace, {
			account,
			queue: currentQueue,
			scheduled: { ...scheduled, items: [missed], onInspect: recoveredInspect },
		}),
	);
	const recoveredRow = schedule.getByRole("rowheader", { name: outboxId }).closest("tr");
	if (!(recoveredRow instanceof HTMLElement)) throw new Error("DYTEST expected a recovered row");
	const proposal = within(recoveredRow);
	expect(proposal.getByText("Missed", { exact: true })).toBeDefined();
	expect(proposal.getByText("Needs new approval", { exact: true })).toBeDefined();
	expect(schedule.queryByText("Saved schedule data may be out of date.")).toBeNull();
	expect(queue.getByText("Needs approval again")).toBeDefined();
	fireEvent.click(proposal.getByRole("button", inspect));
	expect(initialInspect).not.toHaveBeenCalled();
	expect(recoveredInspect).toHaveBeenCalledExactlyOnceWith({ outboxId, draftId });
});
