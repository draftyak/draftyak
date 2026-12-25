import { PassThrough, Writable } from "node:stream";
import {
	HOST_MAX_ACTIVE_REQUESTS,
	type HostMethod,
	type HostMethods,
} from "@draftyak/protocol/host-channel";
import { afterEach, describe, expect, it } from "vitest";
import { type HostChannel, memoryHost } from "../src/host.ts";
import { beginListener } from "../src/listener.ts";
import { stdioHost } from "../src/stdio.ts";
import { EVENTS, LEASE, ref } from "./listener-fixture.ts";

const hosts: HostChannel[] = [];
afterEach(() => {
	for (const host of hosts.splice(0)) host.close();
});
function fixture(output?: Writable) {
	const input = new PassThrough();
	const frames: Record<string, unknown>[] = [];
	const errors: Error[] = [];
	const host = stdioHost({
		input,
		output:
			output ??
			new Writable({
				write(chunk, _encoding, callback) {
					frames.push(JSON.parse(chunk.toString().slice(1)));
					callback();
				},
			}),
		onerror: (error) => errors.push(error),
	});
	hosts.push(host);
	const send = (message: object): void => {
		input.write(`\x1e${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	};
	const decide = (status: string, listener: unknown = ref(1)): void =>
		send({
			listener,
			method: "host/listener.disposition",
			params: { controlId: ref(9).id, status },
		});
	const begin = (call = new AbortController()) =>
		beginListener(host, { leaseMs: LEASE, listener: ref(1) }, call.signal);
	return { host, frames, errors, send, decide, begin };
}
const params: { [M in HostMethod]: HostMethods[M]["params"] } = {
	"host/fetch": { method: "GET", url: "https://api.example.com/", headers: [] },
	"host/ws.open": { url: EVENTS },
	"host/ws.send": { socketId: "socket-1", envelopeId: "envelope-1" },
	"host/ws.close": { socketId: "socket-1" },
	"host/changed": {},
	"host/kv.get": { key: "key" },
	"host/kv.set": { key: "key", value: null },
	"host/kv.delete": { key: "key" },
	"host/log": { level: "info", message: "text" },
	"host/progress": { token: "token", progress: 1 },
};
const labelled: HostMethod[] = [
	"host/fetch",
	"host/ws.open",
	"host/ws.send",
	"host/ws.close",
	"host/changed",
];

describe("listener frames over stdio", () => {
	it("carry the reference beside the params, on the methods that take one", async () => {
		const f = fixture();
		for (const method of Object.keys(params) as HostMethod[]) {
			f.frames.length = 0;
			const asked = f.host.request(method, params[method], { listener: ref(1) });
			if (!labelled.includes(method)) {
				await expect(asked, method).rejects.toMatchObject({ code: "BAD_REQUEST" });
				expect(f.frames, method).toEqual([]);
				continue;
			}
			void asked.catch(() => {});
			expect(f.frames, method).toEqual([
				{
					jsonrpc: "2.0",
					id: expect.any(String),
					listener: ref(1),
					method,
					params: params[method],
				},
			]);
		}
		const malformed = { version: 1 as const, id: "short" };
		await expect(f.host.request("host/changed", {}, { listener: malformed })).rejects.toMatchObject(
			{ code: "BAD_REQUEST" },
		);
	});
	it("acknowledge a commit before the first request it allows", async () => {
		const f = fixture();
		const { scope, answer } = await f.begin();
		const opening = scope.ws.open(EVENTS);
		f.send({ id: f.frames[0]?.id, result: { socketId: "socket-1" } });
		const socket = await opening;
		socket.subscribe(() => {
			void socket.sendAck("envelope-1").catch(() => {});
		});
		f.send({
			listener: ref(1),
			method: "host/ws.message",
			params: { socketId: "socket-1", data: "early" },
		});
		answer({ leaseMs: LEASE, listener: ref(1) });
		expect(f.frames).toHaveLength(1);
		f.decide("active");
		expect(f.frames.slice(1)).toEqual([
			{
				jsonrpc: "2.0",
				listener: ref(1),
				method: "host/listener.ack",
				params: { controlId: ref(9).id, status: "active" },
			},
			{
				jsonrpc: "2.0",
				id: expect.any(String),
				listener: ref(1),
				method: "host/ws.send",
				params: { socketId: "socket-1", envelopeId: "envelope-1" },
			},
		]);
		expect(f.errors).toEqual([]);
	});
	it("cancel a candidate's open request when its call ends", async () => {
		const f = fixture();
		const call = new AbortController();
		const { scope } = await f.begin(call);
		const refused = expect(scope.ws.open(EVENTS)).rejects.toMatchObject({ code: "DENIED" });
		call.abort();
		await refused;
		expect(f.frames.slice(1)).toEqual([
			{ jsonrpc: "2.0", method: "host/cancel", params: { requestId: f.frames[0]?.id } },
		]);
	});
	it("acknowledge a decision while ordinary writes fill the shared budget", async () => {
		const written: string[] = [];
		const output = new Writable();
		// Write callbacks never run, so every ordinary write stays in flight.
		output.write = ((chunk: string) => {
			written.push(chunk);
			return true;
		}) as unknown as Writable["write"];
		const f = fixture(output);
		const candidate = await f.begin();
		candidate.cancel();
		for (let index = 0; index < HOST_MAX_ACTIVE_REQUESTS * 2; index++)
			void f.host.transport.send({ jsonrpc: "2.0", id: index, method: "ping" });
		await expect(f.host.request("host/changed", {})).rejects.toMatchObject({ code: "DENIED" });
		f.decide("refused");
		expect(written).toHaveLength(HOST_MAX_ACTIVE_REQUESTS * 2 + 1);
		expect(JSON.parse(written.at(-1)?.slice(1) ?? "")).toEqual({
			jsonrpc: "2.0",
			listener: ref(1),
			method: "host/listener.ack",
			params: { controlId: ref(9).id, status: "refused" },
		});
	});
	it.each([
		["an unknown decision", "paused", ref(1)],
		["a malformed reference", "active", { version: 1, id: "short" }],
	])("close the channel on %s", async (_name, status, listener) => {
		const f = fixture();
		const { scope } = await f.begin();
		f.decide(status, listener);
		expect(f.errors).toHaveLength(1);
		expect(scope.signal.aborted).toBe(true);
		expect(f.frames).toEqual([]);
	});
});

it("hands a memory host's handler the reference of a request, and only where it belongs", async () => {
	const seen: unknown[] = [];
	const host = memoryHost((method, _params, _signal, listener) => {
		seen.push([method, listener]);
		return null;
	});
	hosts.push(host);
	await host.request("host/changed", {}, { listener: ref(1) });
	await host.request("host/changed", {});
	await expect(
		host.request("host/kv.get", { key: "key" }, { listener: ref(1) }),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	expect(seen).toEqual([
		["host/changed", ref(1)],
		["host/changed", undefined],
	]);
});
