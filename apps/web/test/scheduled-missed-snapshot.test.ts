import { runInNewContext } from "node:vm";
import { OutboxItem } from "@draftyak/protocol/entities/outbox";
import type { SchedulingStatus } from "@draftyak/protocol/hub-runtime";
import { contentHash, type SendSnapshotV1, sendWindow } from "@draftyak/protocol/snapshot";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ScheduledView } from "../src/scheduling/ScheduledView.tsx";

const zone = "America/Chicago";
const scheduling: SchedulingStatus = { mode: "service", scheduler: "running", syncPaused: false };

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

it("keeps the approved send window across the repeated hour after a persisted miss", () => {
	const temporal: unknown =
		Reflect.get(globalThis, "Temporal") ??
		runInNewContext("typeof Temporal === 'undefined' ? undefined : Temporal");
	expect(temporal).toBeDefined();
	vi.stubGlobal("Temporal", temporal);

	const owner = { kind: "owner", id: "00000000000000000000000001" } as const;
	const approvedAt = Date.parse("2024-11-03T05:45:00.000Z");
	const snapshot = {
		v: 1,
		kind: "email",
		hub: "a".repeat(64),
		epoch: 1,
		outbox: "00000000000000000000000002",
		account: "00000000000000000000000003",
		conversation: null,
		body: { text: "Scheduled message", footer: "" },
		attachments: [],
		email: {
			from: "sender@example.com",
			to: ["recipient@example.com"],
			cc: [],
			bcc: [],
			subject: "Delivery window",
			references: [],
		},
		schedule: {
			kind: "at",
			notBefore: Date.parse("2024-11-03T06:30:00.000Z"),
			zone,
			localWallTime: "2024-11-03T01:30-05:00",
			latenessSec: 3600,
			holdIfNewInbound: true,
		},
		source: { draft: "00000000000000000000000004", rev: 1, authors: [owner] },
	} satisfies SendSnapshotV1;
	const approvedWindow = sendWindow(snapshot, approvedAt);
	const scheduled = OutboxItem.parse({
		...approvedWindow,
		id: snapshot.outbox,
		accountId: snapshot.account,
		draftId: snapshot.source.draft,
		rev: snapshot.source.rev,
		proposedBy: owner,
		contentHash: contentHash(snapshot),
		flagsHash: "b".repeat(64),
		requiredApprovals: 1,
		createdAt: approvedAt - 60_000,
		updatedAt: approvedAt,
		state: "SCHEDULED",
		stateReason: null,
	});
	const missed = OutboxItem.parse({
		...scheduled,
		updatedAt: approvedWindow.deliverBy + 1,
		state: "NEEDS_REAPPROVAL",
		stateReason: "missed",
	});
	const onInspect = vi.fn();
	const props = { ownerZone: zone, scheduling, accountId: snapshot.account, onInspect };
	const mounted = render(createElement(ScheduledView, { ...props, items: [scheduled] }));
	const readTimes = () =>
		screen.getAllByRole("time").map((time) => [time.textContent, time.getAttribute("datetime")]);
	const approvedTimes = [
		["2024-11-03T01:30-05:00 (America/Chicago)", "2024-11-03T06:30:00.000Z"],
		["2024-11-03T01:30-06:00 (America/Chicago)", "2024-11-03T07:30:00.000Z"],
	];
	expect(screen.getByRole("cell", { name: "Scheduled" })).toBeTruthy();
	expect(readTimes()).toEqual(approvedTimes);
	fireEvent.click(screen.getByRole("button", { name: "Inspect scheduled send" }));

	mounted.rerender(createElement(ScheduledView, { ...props, items: [missed] }));
	expect(screen.getByRole("cell", { name: "Missed Needs new approval" })).toBeTruthy();
	expect(screen.queryByRole("cell", { name: "Scheduled" })).toBeNull();
	expect(readTimes()).toEqual(approvedTimes);
	fireEvent.click(screen.getByRole("button", { name: "Inspect scheduled send" }));
	const selection = { outboxId: snapshot.outbox, draftId: snapshot.source.draft };
	expect(onInspect.mock.calls).toEqual([[selection], [selection]]);
});
