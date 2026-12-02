import type { SendReview } from "@draftyak/protocol/device-api";
import { Account } from "@draftyak/protocol/entities/account";
import { OutboxItem } from "@draftyak/protocol/entities/outbox";
import { flagsHash } from "@draftyak/protocol/flags";
import { type SendSnapshotV1, contentHash, sendWindow } from "@draftyak/protocol/snapshot";
import { cleanup, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it } from "vitest";
import { ReviewWorkspace } from "../../src/approvals/ReviewWorkspace.tsx";

const owner = { kind: "owner", id: "00000000000000000000000001" } as const;
const account = Account.parse({
	id: "00000000000000000000000002",
	userId: owner.id,
	alias: "scheduled-review",
	channel: "email",
	mode: "full",
	status: "active",
	deletionDeadline: null,
	historyLimitDays: 30,
	disclosureVersion: 1,
	createdAt: 1,
	pluginInstanceId: "00000000000000000000000003",
	address: "owner@example.invalid",
});

afterEach(cleanup);

it("requires a fresh matching approval review after a persisted schedule miss", () => {
	const notBefore = Date.parse("2026-11-03T14:30:00.000Z");
	const approvedAt = notBefore - 60_000;
	const snapshot = {
		v: 1,
		kind: "email",
		hub: "a".repeat(64),
		epoch: 1,
		outbox: "00000000000000000000000004",
		account: account.id,
		conversation: null,
		body: { text: "Frozen message for the scheduled send", footer: "" },
		attachments: [],
		email: {
			from: "owner@example.invalid",
			to: ["recipient@example.invalid"],
			cc: [],
			bcc: [],
			subject: "Scheduled message",
			references: [],
		},
		schedule: {
			kind: "at",
			notBefore,
			zone: "UTC",
			localWallTime: "2026-11-03T14:30+00:00",
			latenessSec: 900,
			holdIfNewInbound: true,
		},
		source: { draft: "00000000000000000000000005", rev: 1, authors: [owner] },
	} satisfies SendSnapshotV1;
	const delivery = sendWindow(snapshot, approvedAt);
	const scheduled = OutboxItem.parse({
		...delivery,
		id: snapshot.outbox,
		accountId: snapshot.account,
		draftId: snapshot.source.draft,
		rev: snapshot.source.rev,
		proposedBy: owner,
		contentHash: contentHash(snapshot),
		flagsHash: flagsHash([]),
		requiredApprovals: 1,
		createdAt: approvedAt,
		updatedAt: approvedAt,
		state: "SCHEDULED",
		stateReason: null,
	});
	const missed = OutboxItem.parse({
		...scheduled,
		updatedAt: delivery.deliverBy + 1,
		state: "NEEDS_REAPPROVAL",
		stateReason: "missed",
	});
	const cachedReview: SendReview = {
		id: scheduled.id,
		snapshot,
		contentHash: scheduled.contentHash,
		flags: [],
		flagsHash: scheduled.flagsHash,
		state: "SCHEDULED",
		stateReason: null,
		requiredUsers: [owner.id],
		expiresAt: delivery.deliverBy,
	};
	const workspace = (item: OutboxItem, review: SendReview) =>
		createElement(ReviewWorkspace, {
			account,
			queue: { accountId: account.id, status: "ready", items: [item], reviews: [review] },
			scheduled: {
				accountId: account.id,
				items: [item],
				ownerZone: "UTC",
				scheduling: { mode: "service", scheduler: "running", syncPaused: false },
			},
		});
	const approvalQueue = () =>
		within(screen.getByRole("region", { name: "Pending approval queue" }));
	const mounted = render(workspace(scheduled, cachedReview));
	expect(approvalQueue().getByText("No proposals awaiting approval")).toBeTruthy();

	mounted.rerender(workspace(missed, cachedReview));
	expect(approvalQueue().getByText("Needs approval again")).toBeTruthy();
	expect(approvalQueue().getByText("Delivery window missed")).toBeTruthy();
	expect(approvalQueue().getByText("Proposal details unavailable")).toBeTruthy();
	expect(approvalQueue().queryByLabelText("Proposal body")).toBeNull();

	const currentReview: SendReview = {
		...cachedReview,
		state: "NEEDS_REAPPROVAL",
		stateReason: "missed",
	};
	mounted.rerender(workspace(missed, currentReview));
	expect(approvalQueue().getByText("Needs approval again")).toBeTruthy();
	expect(approvalQueue().getByLabelText("Proposal body").textContent).toBe(snapshot.body.text);
	expect(approvalQueue().queryByText("Proposal details unavailable")).toBeNull();
	expect(approvalQueue().queryByRole("button")).toBeNull();
});
