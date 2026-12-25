import type { VectorFile } from "../vectors.ts";

const id = (last: string): string => `${"A".repeat(42)}${last}`;
const predecessor = { version: 1, id: id("A") };
const listener = { version: 1, id: id("E") };
const other = { version: 1, id: id("I") };
const controlId = id("M");

const receipt = { listener: predecessor, socketId: "DYTEST-socket-1" };
const second = { listener: predecessor, socketId: "DYTEST-socket-2" };
const receipts = (count: number): (typeof receipt)[] =>
	Array.from({ length: count }, (_, index) => ({
		listener: predecessor,
		socketId: `DYTEST-socket-${index}`,
	}));

const initial = { leaseMs: 1_000, listener };
const renewal = { leaseMs: 2_000, listener, predecessor, adoptSockets: [receipt, second] };
const largest = { ...initial, predecessor, adoptSockets: receipts(64) };
const granted = { leaseMs: 1_000, listener, adoptSockets: [receipt, second] };
const active = { controlId, status: "active" };

// Every outcome is written out, never computed by the code under test.
const content = {
	format: "draftyak.vectors.listener.v1",
	description:
		"One listener's messages. `requests` are channel_listen arguments; `results` are answers to " +
		"their `request`; `dispositions` are the parent's decision on their `request`; " +
		"`acknowledgements` compare a disposition with the child's reply; `leases` give what is left " +
		"at `now` of a grant whose call was sent at `sentAt`, and whether the parent may commit it.",
	requests: [
		{ id: "initial", value: initial, valid: true },
		{ id: "maximum-lease", value: { ...initial, leaseMs: 600_000 }, valid: true },
		{ id: "renewal-with-sockets", value: renewal, valid: true },
		{ id: "renewal-without-sockets", value: { ...initial, predecessor }, valid: true },
		{ id: "64-sockets", value: largest, valid: true },
		{ id: "65-sockets", value: { ...largest, adoptSockets: receipts(65) }, valid: false },
		{ id: "short-lease", value: { ...initial, leaseMs: 999 }, valid: false },
		{ id: "long-lease", value: { ...initial, leaseMs: 600_001 }, valid: false },
		{ id: "fractional-lease", value: { ...initial, leaseMs: 1_000.5 }, valid: false },
		{ id: "no-listener", value: { leaseMs: 1_000 }, valid: false },
		{
			id: "unknown-version",
			value: { ...initial, listener: { ...listener, version: 2 } },
			valid: false,
		},
		{ id: "unknown-member", value: { ...initial, account: "DYTEST-account" }, valid: false },
		{ id: "own-predecessor", value: { ...initial, predecessor: listener }, valid: false },
		{
			id: "sockets-without-predecessor",
			value: { ...initial, adoptSockets: [receipt] },
			valid: false,
		},
		{ id: "empty-socket-list", value: { ...renewal, adoptSockets: [] }, valid: false },
		{
			id: "socket-of-another-listener",
			value: { ...renewal, adoptSockets: [receipt, { ...second, listener: other }] },
			valid: false,
		},
		{
			id: "socket-listed-twice",
			value: { ...renewal, adoptSockets: [receipt, receipt] },
			valid: false,
		},
	],
	results: [
		{ id: "initial", request: initial, value: initial, valid: true },
		{ id: "shorter-grant", request: renewal, value: granted, valid: true },
		{ id: "longer-grant", request: initial, value: { ...initial, leaseMs: 1_001 }, valid: false },
		{
			id: "another-listener",
			request: initial,
			value: { ...initial, listener: other },
			valid: false,
		},
		{ id: "no-listener", request: initial, value: { leaseMs: 1_000 }, valid: false },
		{ id: "sockets-left-out", request: renewal, value: initial, valid: false },
		{ id: "sockets-added", request: initial, value: granted, valid: false },
		{
			id: "sockets-reordered",
			request: renewal,
			value: { ...granted, adoptSockets: [second, receipt] },
			valid: false,
		},
		{
			id: "socket-of-another-listener",
			request: renewal,
			value: { ...granted, adoptSockets: [{ ...receipt, listener: other }, second] },
			valid: false,
		},
	],
	dispositions: [
		{ id: "active", request: initial, value: active, valid: true },
		{
			id: "active-with-sockets",
			request: renewal,
			value: { ...active, adoptedSocketIds: [receipt.socketId, second.socketId] },
			valid: true,
		},
		{ id: "refused", request: renewal, value: { controlId, status: "refused" }, valid: true },
		{ id: "retired", request: renewal, value: { controlId, status: "retired" }, valid: true },
		{
			id: "unknown-status",
			request: initial,
			value: { controlId, status: "paused" },
			valid: false,
		},
		{ id: "no-control-id", request: initial, value: { status: "active" }, valid: false },
		{ id: "sockets-left-out", request: renewal, value: active, valid: false },
		{
			id: "sockets-added",
			request: initial,
			value: { ...active, adoptedSocketIds: [receipt.socketId] },
			valid: false,
		},
		{
			id: "sockets-reordered",
			request: renewal,
			value: { ...active, adoptedSocketIds: [second.socketId, receipt.socketId] },
			valid: false,
		},
		{
			id: "refused-with-sockets",
			request: renewal,
			value: { controlId, status: "refused", adoptedSocketIds: [receipt.socketId] },
			valid: false,
		},
	],
	acknowledgements: [
		{
			id: "active",
			listener,
			disposition: active,
			ackListener: listener,
			ack: active,
			valid: true,
		},
		{
			id: "refused",
			listener,
			disposition: { controlId, status: "refused" },
			ackListener: listener,
			ack: { controlId, status: "refused" },
			valid: true,
		},
		{
			id: "retired",
			listener,
			disposition: { controlId, status: "retired" },
			ackListener: listener,
			ack: { controlId, status: "retired" },
			valid: true,
		},
		{
			id: "another-listener",
			listener,
			disposition: active,
			ackListener: other,
			ack: active,
			valid: false,
		},
		{
			id: "another-control",
			listener,
			disposition: active,
			ackListener: listener,
			ack: { controlId: other.id, status: "active" },
			valid: false,
		},
		{
			id: "another-status",
			listener,
			disposition: { controlId, status: "retired" },
			ackListener: listener,
			ack: active,
			valid: false,
		},
	],
	leases: [
		{
			id: "just-sent",
			sentAt: 5_000,
			grantedMs: 1_000,
			now: 5_000,
			remainingMs: 1_000,
			commit: true,
		},
		{
			id: "setup-spends-it",
			sentAt: 5_000,
			grantedMs: 1_000,
			now: 5_999,
			remainingMs: 1,
			commit: true,
		},
		{
			id: "at-the-deadline",
			sentAt: 5_000,
			grantedMs: 1_000,
			now: 6_000,
			remainingMs: 0,
			commit: false,
		},
		{
			id: "past-the-deadline",
			sentAt: 5_000,
			grantedMs: 1_000,
			now: 6_001,
			remainingMs: 0,
			commit: false,
		},
	],
};

export function generate(): VectorFile[] {
	return [{ path: "listener/lifecycle.v1.json", content }];
}
