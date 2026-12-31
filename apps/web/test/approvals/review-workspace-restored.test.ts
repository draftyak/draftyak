import type { SendReview } from "@draftyak/protocol/device-api";
import { Account } from "@draftyak/protocol/entities/account";
import { OutboxItem } from "@draftyak/protocol/entities/outbox";
import type { SchedulingStatus } from "@draftyak/protocol/hub-runtime";
import { contentHash, type SendSnapshotV1, sendWindow } from "@draftyak/protocol/snapshot";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ReviewWorkspace } from "../../src/approvals/ReviewWorkspace.tsx";

afterEach(cleanup);

it("keeps restored timing visible while withholding a pre-restore approval snapshot", () => {
	const id = (value: number): string => String(value).padStart(26, "0");
	const owner = { kind: "owner", id: id(1) } as const;
	const start = Date.UTC(2030, 0, 15, 17, 45);
	const account = Account.parse({
		id: id(2),
		userId: owner.id,
		alias: "dytest-work",
		channel: "email",
		mode: "full",
		status: "active",
		deletionDeadline: null,
		historyLimitDays: 30,
		disclosureVersion: 1,
		createdAt: 1,
		pluginInstanceId: id(3),
		address: "owner@example.invalid",
	});
	const snapshot = {
		v: 1,
		kind: "email",
		hub: "a".repeat(64),
		epoch: 1,
		outbox: id(4),
		account: account.id,
		conversation: null,
		body: { text: "Frozen scheduled message", footer: "" },
		attachments: [],
		email: {
			from: "owner@example.invalid",
			to: ["recipient@example.invalid"],
			cc: [],
			bcc: [],
			subject: "Scheduled review",
			references: [],
		},
		schedule: {
			kind: "at",
			notBefore: start,
			zone: "UTC",
			localWallTime: "2030-01-15T17:45+00:00",
			latenessSec: 900,
			holdIfNewInbound: true,
		},
		source: { draft: id(5), rev: 1, authors: [owner] },
	} satisfies SendSnapshotV1;
	const approvedWindow = sendWindow(snapshot, start - 60_000);
	const missed = OutboxItem.parse({
		...approvedWindow,
		id: snapshot.outbox,
		accountId: snapshot.account,
		draftId: snapshot.source.draft,
		rev: snapshot.source.rev,
		proposedBy: owner,
		contentHash: contentHash(snapshot),
		flagsHash: "b".repeat(64),
		requiredApprovals: 1,
		createdAt: start - 60_000,
		updatedAt: approvedWindow.deliverBy + 1,
		state: "NEEDS_REAPPROVAL",
		stateReason: "missed",
	});
	const restored = OutboxItem.parse({
		...missed,
		updatedAt: missed.updatedAt + 1,
		stateReason: "restored",
	});
	const staleReview: SendReview = {
		id: missed.id,
		snapshot,
		contentHash: missed.contentHash,
		flagsHash: missed.flagsHash,
		flags: [],
		state: "NEEDS_REAPPROVAL",
		stateReason: "missed",
		requiredUsers: [owner.id],
		expiresAt: approvedWindow.deliverBy,
	};
	const currentReview: SendReview = { ...staleReview, stateReason: "restored" };
	const scheduling: SchedulingStatus = { mode: "service", scheduler: "running", syncPaused: false };
	const inspect = vi.fn();
	const workspace = (item: OutboxItem, review: SendReview) =>
		createElement(ReviewWorkspace, {
			account,
			queue: { accountId: account.id, status: "ready", items: [item], reviews: [review] },
			scheduled: {
				accountId: account.id,
				items: [item],
				ownerZone: "UTC",
				scheduling,
				onInspect: inspect,
			},
		});
	const queue = () => within(screen.getByRole("region", { name: "Pending approval queue" }));
	const scheduled = () => within(screen.getByRole("region", { name: "Scheduled sends" }));
	const mounted = render(workspace(missed, staleReview));
	expect(queue().getByLabelText("Proposal body").textContent).toBe(snapshot.body.text);
	expect(scheduled().getByRole("cell", { name: "Missed Needs new approval" })).toBeTruthy();

	mounted.rerender(workspace(restored, staleReview));
	expect(queue().getByText("The hub was restored from a backup", { exact: true })).toBeTruthy();
	expect(queue().getByText("Proposal details unavailable")).toBeTruthy();
	expect(queue().queryByLabelText("Proposal body")).toBeNull();
	expect(
		scheduled().getByRole("cell", {
			name: "Needs new approval Restored from backup, may already have been sent",
		}),
	).toBeTruthy();
	const times = scheduled().getAllByRole("time");
	expect(times.map((time) => time.getAttribute("datetime"))).toEqual([
		new Date(start).toISOString(),
		new Date(approvedWindow.deliverBy).toISOString(),
	]);

	mounted.rerender(workspace(restored, currentReview));
	expect(queue().queryByText("Proposal details unavailable")).toBeNull();
	expect(queue().getByLabelText("Proposal body").textContent).toBe(snapshot.body.text);
	expect(queue().queryAllByRole("button")).toHaveLength(0);
	fireEvent.click(scheduled().getByRole("button", { name: "Inspect scheduled send" }));
	expect(inspect.mock.calls).toEqual([[{ outboxId: restored.id, draftId: restored.draftId }]]);
});
