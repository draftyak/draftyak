import { PassThrough, Writable } from "node:stream";
import {
	HOST_DRAFT_IDLE_TIMEOUT_MS,
	HOST_DRAFT_TOTAL_TIMEOUT_MS,
	HOST_REQUEST_TIMEOUT_MS,
	type HostFetchParams,
} from "@draftyak/protocol/host-channel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AiProviderContext,
	type AiProviderPluginDefinition,
	defineAiProviderPlugin,
} from "../src/ai-provider.ts";
import { DraftCall } from "../src/deadline.ts";
import { hostFetch } from "../src/fetch.ts";
import { memoryHost } from "../src/host.ts";
import { createPluginServer, type PluginEntry, type PluginTool, serve } from "../src/serve.ts";
import { stdioHost } from "../src/stdio.ts";
import { aiManifest } from "./definitions-fixtures.ts";

const url = "https://model.example.com/v1/messages";
const meta = {
	"io.modelcontextprotocol/protocolVersion": "2026-07-28",
	"io.modelcontextprotocol/clientCapabilities": {},
};
const draftArgs = { model: "test-model", system: "Instructions", prompt: "Mail", contextIds: [] };
const outcome = {
	kind: "unexpected" as const,
	stopReason: null,
	model: "test-model",
	fallback: false,
	usage: { input: 1, output: 1 },
};
interface Frame {
	readonly id?: unknown;
	readonly method?: string;
	readonly params?: Readonly<Record<string, unknown>>;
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
	const host = stdioHost({
		input,
		output: new Writable({
			write(line, _encoding, done) {
				frames.push(JSON.parse(line.toString().replace("\x1e", "")));
				done();
			},
		}),
	});
	closing.push(async () => host.close());
	const send = (message: object, tag = "\x1e"): void => {
		input.write(`${tag}${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	};
	const sent = (method: string): Frame[] => frames.filter((frame) => frame.method === method);
	return {
		host,
		send,
		sent,
		answer: (method: string, index: number, reply: object) =>
			send({ id: sent(method)[index]?.id, ...reply }),
		header: (index: number, streamId: string) =>
			send({
				id: sent("host/fetch")[index]?.id,
				result: { status: 200, headers: [], streamId },
			}),
		chunk: (streamId: string, sequence: number, done = false) =>
			send({
				method: "host/stream.chunk",
				params: { streamId, sequence, base64: "YQ", done },
			}),
		result: () => frames.find((frame) => frame.id === "call")?.result,
	};
}
function start(entry: PluginEntry) {
	const peer = connect();
	const server = serve(entry, { host: peer.host });
	closing.unshift(() => server.close());
	return {
		...peer,
		async call(name: string, args: object = {}, progressToken?: string) {
			const _meta = progressToken === undefined ? meta : { ...meta, progressToken };
			peer.send({ id: "call", method: "tools/call", params: { name, arguments: args, _meta } }, "");
			await pass(0);
		},
		async cancel() {
			peer.send(
				{ method: "notifications/cancelled", params: { requestId: "call", _meta: meta } },
				"",
			);
			await pass(0);
		},
	};
}
const read = async (context: Pick<AiProviderContext, "fetch">): Promise<string> =>
	(await context.fetch(url, { method: "POST", body: "{}", stream: true })).text();
function provider(
	generateDraft: (context: AiProviderContext) => Promise<unknown>,
	probe: AiProviderPluginDefinition["probe"] = () => ({ status: "ok" }),
): PluginEntry {
	return defineAiProviderPlugin({
		manifest: aiManifest,
		describe: () => ({ name: "Provider", structuredOutput: "validated" }),
		listModels: () => ({ models: [] }),
		probe,
		async generateDraft(_args, context) {
			await generateDraft(context);
			return outcome;
		},
	});
}
function raw(tool: PluginTool, extension = "io.github.draftyak/ai-provider"): PluginEntry {
	return {
		name: "example",
		version: "1.0.0",
		plugin: "@example/raw",
		extensions: { [extension]: { version: 1 } },
		tools: [tool],
	};
}
async function beating(context: AiProviderContext, work: Promise<unknown>): Promise<void> {
	const beat = setInterval(() => void context.progress(0).catch(() => {}), 10_000);
	await work.finally(() => clearInterval(beat));
}

describe("a draft's limits", () => {
	it("lets a draft run while chunks arrive, and ends it after ten minutes", async () => {
		const peer = start(provider(read));
		await peer.call("ai_draft_generate", draftArgs);
		peer.header(0, "body");
		for (let sequence = 0; sequence < 20; sequence++) {
			await pass(29_000);
			peer.chunk("body", sequence);
		}
		await pass(HOST_DRAFT_TOTAL_TIMEOUT_MS - 20 * 29_000 - 1);
		expect(peer.result()).toBeUndefined();
		expect(peer.sent("host/cancel")).toEqual([]);
		peer.chunk("body", 20);
		await pass(1);
		expect(peer.result()?.isError).toBe(true);
		expect(peer.sent("host/cancel")).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});
	it("ends a draft at the first 30 seconds without a chunk", async () => {
		const peer = start(provider(read));
		await peer.call("ai_draft_generate", draftArgs);
		peer.header(0, "body");
		await pass(29_000);
		peer.chunk("body", 0);
		await pass(HOST_DRAFT_IDLE_TIMEOUT_MS - 1);
		expect(peer.result()).toBeUndefined();
		await pass(1);
		expect(peer.result()?.isError).toBe(true);
		expect(peer.sent("host/cancel")).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});
	it("doesn't count the header of a streamed reply", async () => {
		const peer = start(provider(read));
		await peer.call("ai_draft_generate", draftArgs);
		await pass(29_000);
		peer.header(0, "body");
		await pass(1_000);
		expect(peer.result()?.isError).toBe(true);
	});
	it("counts reports without data, for the call and its open requests", async () => {
		const peer = start(provider((context) => beating(context, read(context))));
		await peer.call("ai_draft_generate", draftArgs, "token");
		await pass(300_000);
		expect(peer.sent("notifications/progress")).toHaveLength(30);
		peer.header(0, "body");
		peer.chunk("body", 0, true);
		await pass(0);
		expect(peer.result()?.structuredContent).toEqual(outcome);
		expect(peer.sent("host/cancel")).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});
	it("ends a draft that only reports after ten minutes", async () => {
		const peer = start(provider((context) => beating(context, read(context))));
		await peer.call("ai_draft_generate", draftArgs, "token");
		await pass(HOST_DRAFT_TOTAL_TIMEOUT_MS - 1);
		expect(peer.result()).toBeUndefined();
		await pass(1);
		expect(peer.result()?.isError).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});
	it("doesn't count reports that nobody asked for", async () => {
		const peer = start(provider((context) => beating(context, read(context))));
		await peer.call("ai_draft_generate", draftArgs);
		await pass(HOST_DRAFT_IDLE_TIMEOUT_MS);
		expect(peer.sent("notifications/progress")).toEqual([]);
		expect(peer.result()?.isError).toBe(true);
	});
	it("counts a chunk only for its own request, and a report for all of them", async () => {
		const ended: string[] = [];
		const peer = start(
			provider(async (context) => {
				setTimeout(() => void context.progress(1), 20_000);
				const streamed = async (name: string): Promise<void> => {
					try {
						ended.push(`${name} ${await read(context)}`);
					} catch (error) {
						ended.push(`${name} ${(error as { code?: string }).code}`);
					}
				};
				await Promise.all([streamed("first"), streamed("second")]);
			}),
		);
		await peer.call("ai_draft_generate", draftArgs, "token");
		peer.header(0, "first");
		peer.header(1, "second");
		await pass(49_000);
		peer.chunk("first", 0);
		await pass(999);
		expect(ended).toEqual([]);
		await pass(1);
		expect(ended).toEqual(["second TIMEOUT"]);
		await pass(28_999);
		peer.chunk("first", 1, true);
		await pass(0);
		expect(ended).toEqual(["second TIMEOUT", "first aa"]);
		expect(peer.result()?.structuredContent).toEqual(outcome);
	});
	it.each([
		["accepted", { result: null }, false],
		["refused", { error: { code: -32000, message: "DENIED", data: { code: "DENIED" } } }, true],
	])("handles host/progress %s by the parent", async (_name, reply, ends) => {
		const peer = start(
			raw({
				name: "ai_draft_generate",
				async handler(_args, context) {
					setTimeout(() => void context.progress("token", 1).catch(() => {}), 20_000);
					await read(context);
					return outcome;
				},
			}),
		);
		await peer.call("ai_draft_generate");
		await pass(20_000);
		peer.answer("host/progress", 0, reply);
		await pass(29_999);
		expect(peer.result()?.isError).toBe(ends ? true : undefined);
		await pass(1);
		expect(peer.result()?.isError).toBe(true);
	});
	it.each([0, 1, 2])("counts nothing after a cancel, following %i chunks", async (chunks) => {
		let context: AiProviderContext | undefined;
		const peer = start(
			provider((given) => {
				context = given;
				return read(given);
			}),
		);
		await peer.call("ai_draft_generate", draftArgs, "token");
		if (chunks > 0) peer.header(0, "body");
		for (let sequence = 0; sequence < chunks; sequence++) {
			await pass(29_000);
			peer.chunk("body", sequence);
		}
		await pass(0);
		await peer.cancel();
		expect(peer.sent("host/cancel")).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
		await expect(context?.progress(1)).rejects.toThrow("ended");
		if (chunks === 0) peer.header(0, "body");
		peer.chunk("body", chunks);
		await pass(1_000);
		expect(peer.sent("notifications/progress")).toEqual([]);
		expect(peer.sent("host/cancel")).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("limits that stay", () => {
	it("ends a fetch without stream after 30 seconds, whatever the draft reports", async () => {
		let code: unknown;
		const peer = start(
			provider((context) =>
				beating(
					context,
					context.fetch(url).catch((error) => {
						code = error.code;
					}),
				),
			),
		);
		await peer.call("ai_draft_generate", draftArgs, "token");
		await pass(HOST_REQUEST_TIMEOUT_MS - 1);
		expect(code).toBeUndefined();
		await pass(1);
		expect(code).toBe("TIMEOUT");
		expect(peer.result()?.structuredContent).toEqual(outcome);
	});
	it("ends a probe after 30 seconds, whatever arrives", async () => {
		const peer = start(
			provider(
				async () => {},
				async (_args, context) => {
					await read(context);
					return { status: "ok" };
				},
			),
		);
		await peer.call("ai_probe", {}, "token");
		peer.header(0, "body");
		for (const sequence of [0, 1]) {
			await pass(10_000);
			peer.chunk("body", sequence);
		}
		await pass(9_999);
		expect(peer.result()).toBeUndefined();
		await pass(1);
		expect(peer.result()?.isError).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});
	it("ends a streamed fetch outside a draft after 30 seconds", async () => {
		const peer = connect();
		const body = read({ fetch: hostFetch(peer.host) });
		const refused = expect(body).rejects.toMatchObject({ code: "TIMEOUT" });
		await pass(0);
		peer.header(0, "body");
		await pass(29_000);
		peer.chunk("body", 0);
		await pass(999);
		expect(peer.sent("host/cancel")).toEqual([]);
		await pass(1);
		await refused;
		expect(peer.sent("host/cancel")).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});
	it("refuses a tool that asks for more", () => {
		const host = memoryHost(() => null);
		const handler = () => ({});
		const accept = (name: string, timeoutMs: number, extension?: string) =>
			createPluginServer(raw({ name, timeoutMs, handler }, extension), host);
		expect(accept("ai_draft_generate", HOST_DRAFT_TOTAL_TIMEOUT_MS)).toBeTypeOf("function");
		expect(accept("ai_probe", 120_000)).toBeTypeOf("function");
		for (const [name, timeoutMs, extension] of [
			["ai_draft_generate", HOST_DRAFT_TOTAL_TIMEOUT_MS + 1],
			["ai_probe", 120_001],
			["ai_draft_generate", 120_001, "io.github.draftyak/channel"],
		] as const)
			expect(() => accept(name, timeoutMs, extension)).toThrow("Invalid plugin timeout");
	});
	it.each(["memory", "stdio"])(
		"gives a draft's time to streamed fetches only (%s)",
		async (kind) => {
			const host = kind === "stdio" ? connect().host : memoryHost(() => new Promise(() => {}));
			const draft = new DraftCall(() => {}, HOST_DRAFT_TOTAL_TIMEOUT_MS);
			const params: HostFetchParams = { method: "GET", url, headers: [] };
			const streamed = { ...params, stream: true };
			const refused = { code: "BAD_REQUEST" };
			await expect(host.request("host/fetch", params, { draft })).rejects.toMatchObject(refused);
			await expect(host.request("host/kv.get", { key: "a" }, { draft })).rejects.toMatchObject(
				refused,
			);
			for (const options of [
				{ timeoutMs: HOST_REQUEST_TIMEOUT_MS + 1 },
				{ draft, timeoutMs: HOST_DRAFT_TOTAL_TIMEOUT_MS + 1 },
				{ draft: {} as DraftCall },
				{
					get draft(): DraftCall {
						throw new Error("unreadable");
					},
				},
			])
				await expect(host.request("host/fetch", streamed, options)).rejects.toMatchObject(refused);
			expect(vi.getTimerCount()).toBe(2);
			draft.clear();
			expect(vi.getTimerCount()).toBe(0);
		},
	);
	it("applies both limits to a request of an in-memory host", async () => {
		const host = memoryHost(() => new Promise(() => {}));
		const draft = new DraftCall(() => {}, HOST_DRAFT_TOTAL_TIMEOUT_MS);
		const ended: string[] = [];
		const request = (timeoutMs?: number): void => {
			host
				.request(
					"host/fetch",
					{ method: "GET", url, headers: [], stream: true },
					{ draft, timeoutMs },
				)
				.catch((error) => ended.push(`${timeoutMs} ${error.code}`));
		};
		request();
		request(40_000);
		await pass(29_000);
		draft.reported();
		await pass(11_000);
		expect(ended).toEqual(["40000 TIMEOUT"]);
		await pass(18_999);
		expect(ended).toHaveLength(1);
		await pass(1);
		expect(ended).toEqual(["40000 TIMEOUT", "undefined TIMEOUT"]);
		expect(vi.getTimerCount()).toBe(0);
	});
});
