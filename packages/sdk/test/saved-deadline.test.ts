import { PassThrough, Writable } from "node:stream";
import {
	HOST_REQUEST_TIMEOUT_MS,
	HOST_SAVE_TOTAL_TIMEOUT_MS,
	type HostFetchParams,
} from "@draftyak/protocol/host-channel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "../src/context.ts";
import { DraftCall } from "../src/deadline.ts";
import { memoryHost } from "../src/host.ts";
import { createPluginServer, type PluginEntry, serve } from "../src/serve.ts";
import { stdioHost } from "../src/stdio.ts";

const url = "https://mail.example.com/messages/m1?format=raw";
const saveAs = { kind: "base64url-json-member", member: "raw" } as const;
const _meta = {
	"io.modelcontextprotocol/protocolVersion": "2026-07-28",
	"io.modelcontextprotocol/clientCapabilities": {},
};
interface Frame {
	readonly id?: unknown;
	readonly method?: string;
	readonly result?: { readonly isError?: boolean; readonly structuredContent?: unknown };
}

const closing: (() => Promise<void>)[] = [];
beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
	for (const close of closing.splice(0)) await close();
	vi.useRealTimers();
});
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

function connect() {
	const input = new PassThrough();
	const frames: Frame[] = [];
	const output = new Writable({
		write(line, _encoding, done) {
			frames.push(JSON.parse(line.toString().replace("\x1e", "")));
			done();
		},
	});
	const host = stdioHost({ input, output });
	closing.push(async () => host.close());
	return {
		host,
		send: (message: object, tag = "\x1e"): void => {
			input.write(`${tag}${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
		},
		sent: (method: string): Frame[] => frames.filter((frame) => frame.method === method),
		result: () => frames.find((frame) => frame.id === "call")?.result,
	};
}
function entry(
	name: string,
	work: (context: PluginContext) => Promise<unknown>,
	timeoutMs?: number,
): PluginEntry {
	return {
		name: "example",
		version: "1.0.0",
		plugin: "@example/mail",
		extensions: { "io.github.draftyak/channel": { version: 1 } },
		tools: [
			{
				name,
				...(timeoutMs === undefined ? {} : { timeoutMs }),
				async handler(_args, context) {
					await work(context);
					return { ok: true };
				},
			},
		],
	};
}
async function call(name: string, work: (context: PluginContext) => Promise<unknown>) {
	const peer = connect();
	const server = serve(entry(name, work), { host: peer.host });
	closing.unshift(() => server.close());
	const params = { name, arguments: {}, _meta };
	peer.send({ id: "call", method: "tools/call", params }, "");
	await pass(0);
	return peer;
}

describe("a message's limits", () => {
	it.each(["channel_body_fetch", "channel_attachment_fetch"])(
		"lets %s wait ten minutes for a saved answer",
		async (name) => {
			const peer = await call(name, (context) => context.fetch(url, { saveAs }));
			await pass(HOST_SAVE_TOTAL_TIMEOUT_MS - 1);
			expect(peer.result()).toBeUndefined();
			expect(peer.sent("host/cancel")).toEqual([]);
			await pass(1);
			expect(peer.result()?.isError).toBe(true);
			expect(peer.sent("host/cancel")).toHaveLength(1);
			expect(vi.getTimerCount()).toBe(0);
		},
	);
	it("takes an answer that was saved after minutes", async () => {
		const peer = await call("channel_body_fetch", (context) => context.fetch(url, { saveAs }));
		await pass(599_000);
		const body = { ref: "01ARZ3NDEKTSV4RRFFQ69G5FAV" };
		peer.send({ id: peer.sent("host/fetch")[0]?.id, result: { status: 200, headers: [], body } });
		await pass(0);
		expect(peer.result()?.structuredContent).toEqual({ ok: true });
		expect(vi.getTimerCount()).toBe(0);
	});
	it.each([
		["channel_body_fetch", { stream: true }],
		["channel_body_fetch", {}],
		["channel_probe", { saveAs }],
	] as const)("ends any other request of %s after thirty seconds", async (name, init) => {
		const failed: unknown[] = [];
		const peer = await call(name, (context) =>
			context.fetch(url, init).catch((error) => failed.push(error.code)),
		);
		await pass(HOST_REQUEST_TIMEOUT_MS - 1);
		expect(peer.sent("host/cancel")).toEqual([]);
		await pass(1);
		expect(peer.sent("host/cancel")).toHaveLength(1);
		if (name === "channel_body_fetch") expect(failed).toEqual(["TIMEOUT"]);
		expect(vi.getTimerCount()).toBe(0);
	});
	it("refuses a tool that asks for more", () => {
		const host = memoryHost(() => null);
		const accept = (name: string, timeoutMs: number) =>
			createPluginServer(
				entry(name, async () => {}, timeoutMs),
				host,
			);
		expect(accept("channel_body_fetch", HOST_SAVE_TOTAL_TIMEOUT_MS)).toBeTypeOf("function");
		expect(accept("channel_sync", 120_000)).toBeTypeOf("function");
		for (const [name, timeoutMs] of [
			["channel_body_fetch", HOST_SAVE_TOTAL_TIMEOUT_MS + 1],
			["channel_sync", 120_001],
		] as const)
			expect(() => accept(name, timeoutMs)).toThrow("Invalid plugin timeout");
	});
	it.each(["memory", "stdio"])("gives this time to saved fetches only (%s)", async (kind) => {
		const host = kind === "stdio" ? connect().host : memoryHost(() => new Promise(() => {}));
		const params: HostFetchParams = { method: "GET", url, headers: [] };
		const saved = { ...params, saveAs };
		const refused = { code: "BAD_REQUEST" };
		const saving = true;
		await expect(host.request("host/fetch", params, { saving })).rejects.toMatchObject(refused);
		await expect(host.request("host/kv.get", { key: "a" }, { saving })).rejects.toMatchObject(
			refused,
		);
		const draft = new DraftCall(() => {}, 1_000);
		for (const options of [
			{ timeoutMs: HOST_REQUEST_TIMEOUT_MS + 1 },
			{ saving, timeoutMs: HOST_SAVE_TOTAL_TIMEOUT_MS + 1 },
			{ saving, draft },
			{ saving: "yes" as unknown as boolean },
		])
			await expect(host.request("host/fetch", saved, options)).rejects.toMatchObject(refused);
		draft.clear();
		expect(vi.getTimerCount()).toBe(0);
	});
});
