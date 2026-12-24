import { runInNewContext } from "node:vm";
import { OutboxItem } from "@draftyak/protocol/entities/outbox";
import { SchedulingStatus } from "@draftyak/protocol/hub-runtime";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ScheduledView } from "../src/scheduling/ScheduledView.tsx";

const zone = "Australia/Lord_Howe";
const id = (sequence: number): string => String(sequence).padStart(26, "0");
const accountId = id(200);
const earlierStart = "2026-04-04T14:45:00.000Z";
const earlierDeadline = "2026-04-04T15:05:00.000Z";
const laterStart = "2026-04-04T15:15:00.000Z";
const laterDeadline = "2026-04-04T15:40:00.000Z";
const instants = [earlierStart, earlierDeadline, laterStart, laterDeadline];
const nativeTemporal: unknown =
	Reflect.get(globalThis, "Temporal") ??
	runInNewContext("typeof Temporal === 'undefined' ? undefined : Temporal");
const scheduling = SchedulingStatus.parse({
	mode: "sidecar",
	scheduler: "running",
	syncPaused: false,
});

function scheduledItem(sequence: number, start: string, deadline: string): OutboxItem {
	const notBefore = Date.parse(start);
	return Object.freeze(
		OutboxItem.parse({
			id: id(sequence),
			draftId: id(100 + sequence),
			accountId,
			rev: 1,
			proposedBy: { kind: "owner", id: id(300) },
			contentHash: "a".repeat(64),
			flagsHash: "b".repeat(64),
			notBefore,
			deliverBy: Date.parse(deadline),
			requiredApprovals: 1,
			createdAt: notBefore - 60_000,
			updatedAt: notBefore - 60_000,
			state: "SCHEDULED",
			stateReason: null,
		}),
	);
}

const earlier = scheduledItem(2, earlierStart, earlierDeadline);
const later = scheduledItem(1, laterStart, laterDeadline);
const items = Object.freeze([later, earlier]);

const localLabels = [
	"2026-04-05T01:45+11:00",
	"2026-04-05T01:35+10:30",
	"2026-04-05T01:45+10:30",
	"2026-04-05T02:10+10:30",
].map((value) => `${value} (${zone})`);

const cases = [
	{ display: "owner-zone offsets", temporal: true, labels: localLabels },
	{ display: "UTC fallback", temporal: false, labels: instants.map((value) => `${value} (UTC)`) },
];

afterEach(() => {
	try {
		cleanup();
	} finally {
		vi.unstubAllGlobals();
	}
});

it.each(cases)("preserves folded schedule order and inspection with $display", (testCase) => {
	if (testCase.temporal) expect(nativeTemporal).toBeDefined();
	vi.stubGlobal("Temporal", testCase.temporal ? nativeTemporal : undefined);
	const inspect = vi.fn();
	render(
		createElement(ScheduledView, {
			accountId,
			items,
			ownerZone: zone,
			scheduling,
			onInspect: inspect,
		}),
	);

	const rows = within(screen.getByRole("table")).getAllByRole("row").slice(1);
	expect(rows.map((row) => within(row).getByRole("rowheader").textContent)).toEqual([
		earlier.id,
		later.id,
	]);
	const times = rows.flatMap((row) => Array.from(row.querySelectorAll("time")));
	expect(times.map((time) => time.getAttribute("datetime"))).toEqual(instants);
	expect(times.map((time) => time.textContent)).toEqual(testCase.labels);

	for (const row of rows) {
		fireEvent.click(within(row).getByRole("button", { name: "Inspect scheduled send" }));
	}
	expect(inspect.mock.calls).toEqual([
		[{ outboxId: earlier.id, draftId: earlier.draftId }],
		[{ outboxId: later.id, draftId: later.draftId }],
	]);
});
