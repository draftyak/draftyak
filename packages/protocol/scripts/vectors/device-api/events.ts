import type { VectorFile } from "../../vectors.ts";
import { SNAPSHOT_IDS } from "../snapshot.ts";
import type { ApiCase } from "./cases.ts";

const { account, outbox, draft } = SNAPSHOT_IDS;
const event = { type: "event", cursor: "next", kind: "outbox.held", ids: [account] };
const ready = { type: "ready", cursor: "cursor" };
const unknown = { ...event, kind: "dytest.not-in-this-version", ids: [] };

export function eventCases(): ApiCase[] {
	const read = (label: string, frame: unknown, held?: unknown): ApiCase => ({
		id: `event-held-${label}`,
		action: "held-send",
		frame,
		...(held === undefined ? {} : { held }),
		valid: held !== undefined,
	});
	const shape = (label: string, value: unknown, valid: boolean): ApiCase => ({
		id: `event-held-frame-${label}`,
		action: "schema",
		schema: "EventFrame",
		value,
		valid,
	});
	const damaged: readonly (readonly [string, unknown])[] = [
		["reason", { ...event, reason: "skew" }],
		["since", { ...event, since: 1_790_000_000_000 }],
		["lower-case-id", { ...event, ids: [account.toLowerCase()] }],
		["address-for-an-id", { ...event, ids: ["dytest@example.test"] }],
		["empty-id", { ...event, ids: [account, ""] }],
		["null-item", { ...event, ids: [account, null] }],
		["same-id-twice", { ...event, ids: [account, account] }],
		["ids-by-name", { ...event, ids: { account, outbox } }],
		["without-ids", { type: "event", cursor: "next", kind: event.kind }],
		["without-cursor", { type: "event", kind: event.kind, ids: event.ids }],
		["line-feed", { ...event, kind: `${event.kind}\n` }],
	];
	return [
		read("account", event, { accountId: account, outboxId: null }),
		read("item", { ...event, ids: [account, outbox] }, { accountId: account, outboxId: outbox }),
		read("no-ids", { ...event, ids: [] }),
		read("three-ids", { ...event, ids: [account, outbox, draft] }),
		read("other-kind", { ...event, kind: "outbox.changed" }),
		read("longer-kind", { ...event, kind: "outbox.held.late" }),
		read("unknown-kind", { ...unknown, ids: [account] }),
		read("ready", ready),
		read("reset", { type: "reset", reason: "epoch_changed" }),
		read("list", [event]),
		read("null", null),
		...damaged.flatMap(([label, frame]) => [read(label, frame), shape(label, frame, false)]),
		shape("three-ids", { ...event, ids: [account, outbox, draft] }, true),
		shape("unknown-kind", unknown, true),
		{
			id: "event-stream-goes-on-after-an-unknown-kind",
			action: "stream",
			frames: [ready, unknown, event, unknown, { ...event, ids: [account, outbox] }],
			valid: true,
		},
	];
}

export const generate = (): VectorFile[] => [
	{
		path: "device-api/events.json",
		content: {
			format: "draftyak.vectors.device-api.v1",
			description:
				"Events of a held send, with what a client reads from them, and streams with an event kind that the client doesn't know.",
			cases: eventCases(),
		},
	},
];
