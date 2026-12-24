import { readFileSync } from "node:fs";
import { type Schema, Validator } from "@cfworker/json-schema";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import {
	HOST_METHOD_SCHEMAS,
	HostListenerAck,
	HostMessage,
	type HostMethod,
	type HostMethods,
	HostNotification,
	LISTENER_HOST_METHODS,
	parseHostListener,
} from "../src/host-channel.ts";

const runtime = new Validator(
	z.toJSONSchema(HostMessage, { target: "draft-2020-12", io: "input" }) as Schema,
	"2020-12",
);
const exported = new Validator(
	JSON.parse(
		readFileSync(
			new URL("../../../spec/schemas/host-channel-v1.schema.json", import.meta.url),
			"utf8",
		),
	) as Schema,
	"2020-12",
);
const accepted = (value: unknown): boolean[] => [
	HostMessage.safeParse(value).success,
	runtime.validate(value).valid,
	exported.validate(value).valid,
];
const yes = [true, true, true];
const no = [false, false, false];
const bytes = (value: number): string => Buffer.alloc(32, value).toString("base64url");
const listener = { version: 1, id: bytes(1) } as const;
const controlId = bytes(9);
const methods = Object.keys(HOST_METHOD_SCHEMAS) as HostMethod[];
const params: { [M in HostMethod]: HostMethods[M]["params"] } = {
	"host/fetch": { method: "GET", url: "https://api.example.com", headers: [] },
	"host/ws.open": { url: "wss://events.example.com" },
	"host/ws.send": { socketId: "socket-1", envelopeId: "envelope-1" },
	"host/ws.close": { socketId: "socket-1" },
	"host/kv.get": { key: "key" },
	"host/kv.set": { key: "key", value: null },
	"host/kv.delete": { key: "key" },
	"host/changed": {},
	"host/log": { level: "info", message: "text" },
	"host/progress": { token: "token", progress: 1 },
};
const malformed: readonly (readonly [string, unknown])[] = [
	["null", null],
	["a bare id", listener.id],
	["another version", { ...listener, version: 2 }],
	["a short id", { ...listener, id: listener.id.slice(1) }],
	["an extra member", { ...listener, account: "account-1" }],
	["no id", { version: 1 }],
];
const frame = (method: string, value: unknown, envelope: object = { listener }): object => ({
	jsonrpc: "2.0",
	...envelope,
	method,
	params: value,
});

describe("listener references on host requests", () => {
	it("are optional on the methods a listener needs and refused on the others", () => {
		expect(LISTENER_HOST_METHODS).toEqual([
			"host/fetch",
			"host/ws.open",
			"host/ws.send",
			"host/ws.close",
			"host/changed",
		]);
		for (const method of methods) {
			const request = (envelope: object) => frame(method, params[method], { id: "1", ...envelope });
			const labelled = LISTENER_HOST_METHODS.includes(method);
			expect(accepted(request({})), method).toEqual(yes);
			expect(accepted(request({ listener })), `${method} labelled`).toEqual(labelled ? yes : no);
			for (const [name, value] of malformed)
				expect(accepted(request({ listener: value })), `${method}: ${name}`).toEqual(no);
		}
	});
	it("belong to the envelope, not to the params", () => {
		for (const method of LISTENER_HOST_METHODS)
			expect(accepted(frame(method, { ...params[method], listener }, { id: "1" })), method).toEqual(
				no,
			);
	});
	it("are parsed as a copy, and only for those methods", () => {
		for (const method of methods) {
			expect(parseHostListener(method, undefined), method).toBeUndefined();
			if (!LISTENER_HOST_METHODS.includes(method)) {
				expect(() => parseHostListener(method, listener), method).toThrow(
					"Host method takes no listener",
				);
				continue;
			}
			const parsed = parseHostListener(method, listener);
			expect(parsed, method).toEqual(listener);
			expect(parsed, method).not.toBe(listener);
			for (const [name, value] of malformed)
				expect(() => parseHostListener(method, value), `${method}: ${name}`).toThrow();
		}
	});
});

describe("listener references on parent notifications", () => {
	it.each([
		["host/ws.message", { socketId: "socket-1", data: "text" }],
		["host/stream.chunk", { streamId: "stream-1", sequence: 0, base64: "", done: true }],
	])("%s may name the listener it belongs to", (method, value) => {
		expect(accepted(frame(method, value, {}))).toEqual(yes);
		expect(accepted(frame(method, value))).toEqual(yes);
		expect(HostNotification.parse(frame(method, value))).toEqual(frame(method, value));
		for (const [name, wrong] of malformed)
			expect(accepted(frame(method, value, { listener: wrong })), name).toEqual(no);
	});
});

describe.each([
	{
		method: "host/listener.disposition",
		schema: HostNotification,
		other: HostListenerAck,
		valid: [
			{ controlId, status: "active" },
			{ controlId, status: "active", adoptedSocketIds: ["socket-1", "socket-2"] },
			{ controlId, status: "refused" },
			{ controlId, status: "retired" },
		],
		invalid: [
			{ controlId, status: "retired", adoptedSocketIds: ["socket-1"] },
			{ controlId, status: "active", adoptedSocketIds: [] },
			{ controlId, status: "active", adoptedSocketIds: ["socket-1", "socket-1"] },
		],
	},
	{
		method: "host/listener.ack",
		schema: HostListenerAck,
		other: HostNotification,
		valid: [
			{ controlId, status: "active" },
			{ controlId, status: "refused" },
			{ controlId, status: "retired" },
		],
		invalid: [{ controlId, status: "active", adoptedSocketIds: ["socket-1"] }],
	},
])("$method", ({ method, schema, other, valid, invalid }) => {
	it("holds one complete decision and names its listener", () => {
		for (const value of valid) {
			const label = JSON.stringify(value);
			expect(accepted(frame(method, value)), label).toEqual(yes);
			expect(schema.parse(frame(method, value)), label).toEqual(frame(method, value));
			expect(accepted(frame(method, value, {})), `${label} without a listener`).toEqual(no);
			expect(
				accepted(frame(method, value, { listener, id: "1" })),
				`${label} as a request`,
			).toEqual(no);
			for (const [name, wrong] of malformed)
				expect(accepted(frame(method, value, { listener: wrong })), `${label}: ${name}`).toEqual(
					no,
				);
		}
	});
	it("refuses an incomplete or extended decision", () => {
		for (const value of [
			...invalid,
			{},
			{ controlId },
			{ status: "active" },
			{ controlId, status: "pending" },
			{ controlId: controlId.slice(1), status: "active" },
			{ controlId, status: "active", reason: "text" },
		])
			expect(accepted(frame(method, value)), JSON.stringify(value)).toEqual(no);
	});
	it("is not taken for a frame of the other direction", () => {
		for (const value of valid) expect(other.safeParse(frame(method, value)).success).toBe(false);
	});
});
