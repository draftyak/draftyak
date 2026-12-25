import { readFileSync } from "node:fs";
import { type Schema, Validator } from "@cfworker/json-schema";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { HOST_MAX_FRAME_BYTES, HOST_METHOD_SCHEMAS } from "../src/host-channel.ts";
import {
	LISTENER_MAX_ADOPTED_SOCKETS,
	LISTENER_MAX_LEASE_MS,
	LISTENER_MIN_LEASE_MS,
	ListenerAck,
	ListenerDisposition,
	ListenerId,
	ListenerListenRequest,
	ListenerListenResult,
	ListenerRef,
	ListenerSocketId,
	ListenerSocketReceipt,
	listenerAckMatches,
	listenerDispositionMatches,
	listenerRemainingMs,
	listenerResultMatches,
} from "../src/listener-v1.ts";

interface Case {
	readonly id: string;
	readonly valid: boolean;
	readonly value: unknown;
}
const vectors = JSON.parse(
	readFileSync(
		new URL("../../../spec/vectors/listener/lifecycle.v1.json", import.meta.url),
		"utf8",
	),
) as {
	requests: Case[];
	results: (Case & { request: unknown })[];
	dispositions: (Case & { request: unknown })[];
	acknowledgements: {
		id: string;
		listener: unknown;
		disposition: unknown;
		ackListener: unknown;
		ack: unknown;
		valid: boolean;
	}[];
	leases: {
		id: string;
		sentAt: number;
		grantedMs: number;
		now: number;
		remainingMs: number;
		commit: boolean;
	}[];
};

const predecessor = { version: 1, id: "A".repeat(43) } as const;
const listener = { version: 1, id: `${"A".repeat(42)}E` } as const;
const controlId = `${"A".repeat(42)}I`;

// JSON Schema can't compare members, so these requests are refused only by the validator.
const CROSS_FIELD = [
	"own-predecessor",
	"sockets-without-predecessor",
	"socket-of-another-listener",
];

const jsonSchema = (schema: z.ZodType): Validator =>
	new Validator(
		z.toJSONSchema(schema, { target: "draft-2020-12", io: "input" }) as Schema,
		"2020-12",
	);
function judged(schema: z.ZodType, value: unknown): boolean {
	const valid = schema.safeParse(value).success;
	expect(jsonSchema(schema).validate(value).valid, JSON.stringify(value)).toBe(valid);
	return valid;
}

describe("listener-v1", () => {
	it("names a listener by version 1 and the one canonical encoding of 32 bytes", () => {
		expect(judged(ListenerRef, listener)).toBe(true);
		const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
		for (const [index, last] of [...alphabet].entries())
			expect(judged(ListenerId, `${"_".repeat(42)}${last}`), last).toBe(index % 4 === 0);
		for (const id of ["", "A".repeat(42), "A".repeat(44), `${listener.id}=`, `${listener.id}\n`, 1])
			expect(judged(ListenerId, id)).toBe(false);
		for (const value of [
			{ id: listener.id },
			{ ...listener, version: 2 },
			{ ...listener, account: "DYTEST-account" },
			listener.id,
		])
			expect(judged(ListenerRef, value)).toBe(false);
	});

	it("names a socket by its listener and the host channel's own socket ID", () => {
		const opened = HOST_METHOD_SCHEMAS["host/ws.open"].result;
		const longest = "~".repeat(128);
		for (const id of ["!", longest, "", `${longest}~`, "s\n", "s\r", "s\u2028", "a b", "é"])
			expect(judged(ListenerSocketId, id), JSON.stringify(id)).toBe(
				opened.safeParse({ socketId: id }).success,
			);
		expect(judged(ListenerSocketReceipt, { listener, socketId: longest })).toBe(true);
		expect(judged(ListenerSocketReceipt, { listener, socketId: `${longest}~` })).toBe(false);
		expect(judged(ListenerSocketReceipt, { socketId: longest })).toBe(false);
		expect(judged(ListenerSocketReceipt, { listener, socketId: "s", streamId: "s" })).toBe(false);
	});

	it.each(vectors.requests)("request $id", ({ id, value, valid }) => {
		expect(ListenerListenRequest.safeParse(value).success).toBe(valid);
		expect(jsonSchema(ListenerListenRequest).validate(value).valid).toBe(
			valid || CROSS_FIELD.includes(id),
		);
	});

	it.each(vectors.results)("result $id", ({ request, value, valid }) => {
		const asked = ListenerListenRequest.parse(request);
		const answered = ListenerListenResult.safeParse(value);
		expect(answered.success && listenerResultMatches(asked, answered.data)).toBe(valid);
	});

	it.each(vectors.dispositions)("disposition $id", ({ request, value, valid }) => {
		const asked = ListenerListenRequest.parse(request);
		const decided = ListenerDisposition.safeParse(value);
		expect(decided.success && listenerDispositionMatches(asked, decided.data)).toBe(valid);
	});

	it.each(vectors.acknowledgements)("acknowledgement $id", (entry) => {
		expect(
			listenerAckMatches(
				ListenerRef.parse(entry.listener),
				ListenerDisposition.parse(entry.disposition),
				ListenerRef.parse(entry.ackListener),
				ListenerAck.parse(entry.ack),
			),
		).toBe(entry.valid);
	});

	it.each(vectors.leases)("lease $id", ({ sentAt, grantedMs, now, remainingMs, commit }) => {
		const left = listenerRemainingMs(sentAt, grantedMs, now);
		expect(left).toBe(remainingMs);
		expect(left > 0).toBe(commit);
	});

	it("leases whole milliseconds from one second to ten minutes, both ways", () => {
		expect([LISTENER_MIN_LEASE_MS, LISTENER_MAX_LEASE_MS]).toEqual([1_000, 600_000]);
		for (const schema of [ListenerListenRequest, ListenerListenResult]) {
			for (const leaseMs of [1_000, 600_000])
				expect(judged(schema, { leaseMs, listener })).toBe(true);
			for (const leaseMs of [0, 999, 1_000.5, 600_001, "1000"])
				expect(judged(schema, { leaseMs, listener })).toBe(false);
		}
	});

	it("lists 1 to 64 distinct sockets in each message, well inside one frame", () => {
		expect(LISTENER_MAX_ADOPTED_SOCKETS).toBe(64);
		// The longest IDs that JSON escaping doubles.
		const receipts = (count: number) =>
			Array.from({ length: count }, (_, index) => ({
				listener: predecessor,
				socketId: `${"\\".repeat(126)}${String(index).padStart(2, "0")}`,
			}));
		const request = (count: number) => ({
			leaseMs: 1_000,
			listener,
			predecessor,
			adoptSockets: receipts(count),
		});
		const result = (count: number) => ({
			leaseMs: 1_000,
			listener,
			adoptSockets: receipts(count),
		});
		const disposition = (count: number) => ({
			controlId,
			status: "active",
			adoptedSocketIds: receipts(count).map(({ socketId }) => socketId),
		});
		for (const [schema, message] of [
			[ListenerListenRequest, request],
			[ListenerListenResult, result],
			[ListenerDisposition, disposition],
		] as const) {
			expect(judged(schema, message(64))).toBe(true);
			expect(judged(schema, message(65))).toBe(false);
			expect(judged(schema, message(0))).toBe(false);
			expect(Buffer.byteLength(JSON.stringify(message(64)))).toBeLessThan(
				HOST_MAX_FRAME_BYTES / 16,
			);
		}
		const [receipt] = receipts(1);
		expect(judged(ListenerListenResult, { ...result(1), adoptSockets: [receipt, receipt] })).toBe(
			false,
		);
		expect(
			judged(ListenerDisposition, { controlId, status: "active", adoptedSocketIds: ["s", "s"] }),
		).toBe(false);
	});

	it("acknowledges a control ID and status, and nothing about sockets", () => {
		for (const status of ["active", "refused", "retired"])
			expect(judged(ListenerAck, { controlId, status })).toBe(true);
		for (const value of [
			{ controlId, status: "paused" },
			{ status: "active" },
			{ controlId, status: "active", adoptedSocketIds: ["s"] },
			{ controlId: "A".repeat(42), status: "active" },
		])
			expect(judged(ListenerAck, value)).toBe(false);
	});
});
