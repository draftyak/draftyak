import path from "node:path";
import type {
	HostFetchResult,
	HostMethod,
	HostNotification,
} from "@draftyak/protocol/host-channel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as kvMemory from "../../../src/plugins/broker/channel/native-kv-memory.ts";
import {
	createPluginHostHandler,
	type PluginHostHandlerOptions,
	type ProviderHostCall,
} from "../../../src/plugins/broker/host.ts";
import type { ChannelHostFetch } from "../../../src/plugins/broker/host-fetch.ts";
import * as supervision from "../../../src/plugins/supervisor/index.ts";
import * as processMemory from "../../../src/plugins/supervisor/memory.ts";
import { FakeClock, settle } from "../../kernel/fake-clock.ts";
import {
	epoch,
	generation,
	lineBundle,
	makeRoots,
	type Roots,
	ulid,
} from "../supervisor-helpers.ts";

type Provider = PluginHostHandlerOptions["provider"];
type Step = readonly [method: HostMethod, params: unknown] | "notification";

const READ = {
	method: "GET",
	url: "https://dytest.invalid/read",
	headers: [["accept", "application/json"]],
} as const;
const REPLY: HostFetchResult = {
	status: 200,
	headers: [["content-type", "application/json"]],
	body: { base64: "e30" },
};
const CALL: ProviderHostCall = {
	profile: "chat-completions-v1",
	binding: Object.freeze({ draft: "DYTEST-draft" }),
	reference: "DYTEST-reference",
	credential: { ownerKind: "provider", ownerId: ulid(), kind: "provider-key" },
};
/** The hub's pause between two syncs of one instance. */
const PAUSE_MS = 2_000;
const DONE = { result: null };
const DENIED = { error: "DENIED" };

let roots: Roots;
let supervisors: supervision.PluginSupervisor[];

beforeEach(() => {
	roots = makeRoots();
	supervisors = [];
	// These tests exercise real plugin IO, not the per-OS memory reader.
	vi.spyOn(processMemory, "createSampler").mockImplementation(() => ({
		sample: async (pids) => new Map(pids.map((pid) => [pid, 64 << 20])),
		close() {},
	}));
});

afterEach(async () => {
	try {
		for (const supervisor of supervisors)
			expect((await supervisor.close()).cleanupFailures).toBe(0);
		roots.cleanup();
	} finally {
		vi.restoreAllMocks();
	}
});

function unreached(): never {
	throw new Error("DYTEST unreached");
}

/** A real plugin process behind the handler; every port not given fails when it is reached. */
async function setup(
	kind: supervision.PluginKind,
	ports: Partial<Omit<PluginHostHandlerOptions, "processFor">> = {},
) {
	const handles = new Map<string, supervision.SupervisedProcess>();
	const clock = new FakeClock();
	const handler = createPluginHostHandler({
		processFor: (context) => handles.get(context.instanceId),
		channelFetch: unreached,
		provider: { execute: unreached, stream: unreached },
		providerCallFor: unreached,
		onChanged: unreached,
		clock,
		...ports,
	});
	const supervisor = await supervision.createPluginSupervisor({
		dataRoot: roots.dataRoot,
		stdioRoot: roots.stdioRoot,
		host: handler,
		clock: new FakeClock(),
	});
	supervisors.push(supervisor);
	const bundle = lineBundle(path.join(roots.bundles, ulid()), {
		tools: ["run", "channel_sync", "ai_draft_generate"],
	});
	const activate = (name: string) =>
		supervisor.activate(generation(bundle, { kind, generation: name }), { epoch: epoch() });
	const adopt = (activation: supervision.PluginActivation, id = ulid()) => {
		const handle = activation.instance(id);
		handles.set(id, handle);
		return handle;
	};
	const activation = await activate("g1");
	return { handler, clock, handles, activate, adopt, activation, handle: adopt(activation) };
}

/** Has the plugin send these host requests one after another; returns what it received. */
async function run(
	handle: supervision.SupervisedProcess,
	steps: readonly Step[],
	options: supervision.CallToolOptions = {},
): Promise<unknown[]> {
	const { outcomes } = (await handle.callTool(
		"run",
		{
			do: "host-steps",
			steps: steps.map((step) =>
				step === "notification"
					? { notification: true }
					: { request: { method: step[0], params: step[1] } },
			),
		},
		options,
	)) as { outcomes: unknown[] };
	return outcomes;
}

/** A channel fetch that stays open until `reply`, which keeps its request context live. */
function heldFetch() {
	const live = Promise.withResolvers<supervision.PluginHostRequestContext>();
	const reply = Promise.withResolvers<HostFetchResult>();
	const channelFetch = vi.fn<ChannelHostFetch>((_params, context) => {
		live.resolve(context);
		return reply.promise;
	});
	return { channelFetch, live: live.promise, reply };
}

describe("host requests of a channel plugin", () => {
	it("answers every method except the socket ones, which are refused as unsupported", async () => {
		const onChanged = vi.fn(async () => {});
		const { handle } = await setup("channel", { channelFetch: async () => REPLY, onChanged });
		expect(
			await run(handle, [
				["host/fetch", READ],
				["host/kv.get", { key: "k" }],
				["host/kv.set", { key: "k", value: { seen: [1, null] } }],
				["host/kv.get", { key: "k" }],
				["host/kv.delete", { key: "k" }],
				["host/kv.get", { key: "k" }],
				["host/changed", { cursor: "DYTEST-cursor" }],
				["host/log", { level: "info", message: "DYTEST" }],
				["host/progress", { token: "t", progress: 1, total: 2 }],
				["host/ws.open", { url: "wss://wss-primary.slack.com/link/?ticket=DYTEST" }],
				["host/ws.send", { socketId: "s", envelopeId: "e" }],
				["host/ws.close", { socketId: "s" }],
			]),
		).toEqual([
			{ result: REPLY },
			{ result: { value: null } },
			DONE,
			{ result: { value: { seen: [1, null] } } },
			DONE,
			{ result: { value: null } },
			DONE,
			DONE,
			DONE,
			{ error: "UNSUPPORTED" },
			{ error: "UNSUPPORTED" },
			{ error: "UNSUPPORTED" },
		]);
		// The hub learns which instance changed, never the plugin's cursor.
		expect(onChanged.mock.calls).toEqual([[handle.instanceId]]);
	});

	it("returns a fetch refusal as its fixed code and any other failure as a denial", async () => {
		const channelFetch = vi
			.fn<ChannelHostFetch>()
			.mockRejectedValueOnce(new supervision.PluginHostRefusal("TOO_LARGE"))
			.mockRejectedValueOnce(new Error("DYTEST private detail"));
		const { handle } = await setup("channel", { channelFetch });
		expect(
			await run(handle, [
				["host/fetch", READ],
				["host/fetch", READ],
			]),
		).toEqual([{ error: "TOO_LARGE" }, DENIED]);
		expect(channelFetch.mock.calls[0]).toEqual([
			READ,
			expect.objectContaining({ instanceId: handle.instanceId, generation: "g1" }),
		]);
	});

	it("refuses a request that is not, or no longer, a live one of the calling process", async () => {
		const held = heldFetch();
		const { handler, handles, adopt, activation, handle } = await setup("channel", held);
		const call = run(handle, [["host/fetch", READ]]);
		const context = await held.live;
		const ask = (from: supervision.PluginHostRequestContext) =>
			handler.request("host/kv.set", { key: "k", value: 1 }, from);
		const refused = { name: "PluginHostRefusal", code: "DENIED" };
		await expect(ask(context)).resolves.toBeNull();
		await expect(ask({ ...context })).rejects.toMatchObject(refused);
		handles.delete(handle.instanceId);
		await expect(ask(context)).rejects.toMatchObject(refused);
		handles.set(handle.instanceId, adopt(activation));
		await expect(ask(context)).rejects.toMatchObject(refused);
		handles.set(handle.instanceId, handle);
		held.reply.resolve(REPLY);
		expect(await call).toEqual([{ result: REPLY }]);
		await expect(ask(context)).rejects.toMatchObject(refused);
	});

	it("refuses unknown methods, wrong shapes and values over the limit", async () => {
		const held = heldFetch();
		const { handler, handle } = await setup("channel", held);
		const call = run(handle, [["host/fetch", READ]]);
		const context = await held.live;
		const refusal = (method: string, params: unknown) =>
			handler
				.request(method as HostMethod, params as never, context)
				.then(unreached, (error: unknown) => (error as supervision.PluginHostRefusal).code);
		for (const method of ["host/shell", "toString", "__proto__"])
			expect(await refusal(method, {})).toBe("UNSUPPORTED");
		expect(await refusal("host/kv.get", {})).toBe("BAD_REQUEST");
		expect(await refusal("host/kv.get", { key: "k", instance: ulid() })).toBe("BAD_REQUEST");
		expect(await refusal("host/log", { level: "fatal", message: "DYTEST" })).toBe("BAD_REQUEST");
		expect(await refusal("host/fetch", { ...READ, method: "TRACE" })).toBe("BAD_REQUEST");
		expect(await refusal("host/kv.set", { key: "k", value: "x".repeat(65_536) })).toBe("TOO_LARGE");
		expect(held.channelFetch).toHaveBeenCalledTimes(1);
		held.reply.resolve(REPLY);
		await call;
	});

	it("keeps an instance's keys over a restart and hides them from another instance", async () => {
		const { activation, adopt, handle } = await setup("channel");
		const other = adopt(activation);
		const read: Step = ["host/kv.get", { key: "k" }];
		await run(handle, [["host/kv.set", { key: "k", value: "DYTEST-first" }]]);
		expect(await run(other, [read])).toEqual([{ result: { value: null } }]);
		await run(other, [["host/kv.set", { key: "k", value: "DYTEST-second" }]]);
		await handle.stop();
		expect(await run(handle, [read])).toEqual([{ result: { value: "DYTEST-first" } }]);
	});

	it("gives an ended generation no answer, stops its fetch and forgets its keys", async () => {
		const memories = vi.spyOn(kvMemory, "createNativeKvMemory");
		const held = heldFetch();
		const { handler, activate, adopt, activation, handle } = await setup("channel", held);
		await run(handle, [["host/kv.set", { key: "k", value: "DYTEST" }]]);
		const call = expect(run(handle, [["host/fetch", READ]])).rejects.toThrow();
		const context = await held.live;
		const revoked = activation.revoke("upgrade");
		expect(context.signal.aborted).toBe(true);
		await expect(handler.request("host/kv.get", { key: "k" }, context)).rejects.toMatchObject({
			code: "DENIED",
		});
		await Promise.all([call, revoked]);
		expect(memories).toHaveBeenCalledTimes(1);
		const memory: kvMemory.NativeKvMemory = memories.mock.results[0]?.value;
		expect(() => memory.get(handle, "k")).toThrow("CHANNEL_KV_MEMORY_CLOSED");
		const next = adopt(await activate("g2"), handle.instanceId);
		expect(await run(next, [["host/kv.get", { key: "k" }]])).toEqual([{ result: { value: null } }]);
	});

	it("runs one sync at a time, and one more for all changes reported meanwhile", async () => {
		const syncs: PromiseWithResolvers<void>[] = [];
		const onChanged = vi.fn(() => {
			const sync = Promise.withResolvers<void>();
			syncs.push(sync);
			return sync.promise;
		});
		const { clock, activate, adopt, activation, handle } = await setup("channel", { onChanged });
		const changed: Step = ["host/changed", {}];
		// All three are answered while the first sync still runs.
		expect(await run(handle, [changed, changed, changed])).toEqual([DONE, DONE, DONE]);
		expect(onChanged).toHaveBeenCalledTimes(1);
		syncs[0]?.reject(new Error("DYTEST sync failed"));
		await settle();
		clock.advance(PAUSE_MS);
		await settle();
		expect(onChanged).toHaveBeenCalledTimes(2);
		// The next generation of the same instance joins the running sync too.
		await activation.revoke("upgrade");
		const next = adopt(await activate("g2"), handle.instanceId);
		expect(await run(next, [changed])).toEqual([DONE]);
		expect(onChanged).toHaveBeenCalledTimes(2);
		// The pause after a sync ends early when the generation that asked for it does.
		syncs[1]?.resolve();
		await settle();
		expect(onChanged).toHaveBeenCalledTimes(3);
		syncs[2]?.resolve();
		await settle();
		clock.advance(PAUSE_MS);
		await settle();
		expect(onChanged).toHaveBeenCalledTimes(3);
		await run(next, [changed]);
		expect(onChanged).toHaveBeenCalledTimes(4);
	});

	it("pauses between two syncs of an instance that keeps reporting changes", async () => {
		const onChanged = vi.fn(async () => {});
		const { clock, activation, adopt, handle } = await setup("channel", { onChanged });
		const changed: Step = ["host/changed", {}];
		for (let round = 1; round <= 3; round++) {
			await run(handle, [changed, changed]);
			clock.advance(PAUSE_MS - 1);
			await run(handle, [changed]);
			expect(onChanged).toHaveBeenCalledTimes(round);
			clock.advance(1);
			await settle();
			expect(onChanged).toHaveBeenCalledTimes(round + 1);
		}
		await run(adopt(activation), [changed]);
		expect(onChanged).toHaveBeenCalledTimes(5);
	});

	it("counts an instance's log messages by level", async () => {
		const { handler, activation, adopt, handle } = await setup("channel");
		const log = (level: string): Step => ["host/log", { level, message: "DYTEST" }];
		await run(handle, [log("error"), log("info"), log("info")]);
		expect(handler.logCounts(handle)).toEqual({ debug: 0, info: 2, warn: 0, error: 1 });
		expect(handler.logCounts(adopt(activation))).toEqual({ debug: 0, info: 0, warn: 0, error: 0 });
	});
});

describe("host requests of an AI plugin", () => {
	const POST = { ...READ, method: "POST", body: { base64: "e30" } } as const;

	it("reach the provider with the hub's own call data, and only during that call", async () => {
		const execute = vi.fn<Provider["execute"]>(async () => REPLY);
		const invocation = Object.freeze({ call: "DYTEST" });
		const own = new AbortController().signal;
		const { handle } = await setup("ai-provider", {
			provider: { execute, stream: unreached },
			providerCallFor: (context) =>
				context.invocation === invocation ? { ...CALL, metadataSignal: own } : undefined,
		});
		expect(await run(handle, [["host/fetch", POST]])).toEqual([DENIED]);
		expect(await run(handle, [["host/fetch", POST]], { invocation })).toEqual([{ result: REPLY }]);
		expect(execute.mock.calls).toEqual([
			[
				CALL.profile,
				{ method: "POST", url: POST.url, headers: POST.headers, body: Buffer.from("{}") },
				CALL.binding,
				CALL.reference,
				CALL.credential,
				own,
				expect.any(Function),
			],
		]);
		// The broker compares both by identity.
		expect(execute.mock.calls[0]?.[2]).toBe(CALL.binding);
		expect(execute.mock.calls[0]?.[5]).toBe(own);
	});

	it("are refused for tickets, saved bodies, blobs and account changes", async () => {
		const { handle } = await setup("ai-provider", {
			provider: { execute: async () => REPLY, stream: unreached },
			providerCallFor: () => CALL,
			onChanged: async () => {},
		});
		expect(
			await run(handle, [
				["host/fetch", { ...POST, sendTicket: "DYTEST-ticket" }],
				["host/fetch", { ...READ, saveAs: "blob" }],
				["host/fetch", { ...READ, saveAs: { kind: "base64url-json-member", member: "raw" } }],
				["host/fetch", { ...POST, body: { ref: ulid() } }],
				["host/changed", {}],
				["host/fetch", POST],
			]),
		).toEqual([DENIED, DENIED, DENIED, DENIED, { error: "UNSUPPORTED" }, { result: REPLY }]);
	});

	it("have four provider requests open at most and leave the rest to other plugins", async () => {
		const open: PromiseWithResolvers<HostFetchResult>[] = [];
		const execute = vi.fn<Provider["execute"]>(() => {
			const reply = Promise.withResolvers<HostFetchResult>();
			open.push(reply);
			return reply.promise;
		});
		const { activation, adopt, handle } = await setup("ai-provider", {
			provider: { execute, stream: unreached },
			providerCallFor: () => CALL,
		});
		const many = async (caller: supervision.SupervisedProcess, count: number) => {
			const requests = Array.from({ length: count }, () => ({
				method: "host/fetch",
				params: POST,
			}));
			const reply = await caller.callTool("run", { do: "host-many", requests });
			return (reply as { answers: unknown[] }).answers;
		};
		const reached = (count: number) =>
			vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(count), 10_000);
		const first = many(handle, 5);
		await reached(4);
		const other = many(adopt(activation), 1);
		await reached(5);
		for (const reply of open.splice(0)) reply.resolve(REPLY);
		const answered = { result: REPLY };
		expect(await first).toEqual([answered, answered, answered, answered, { error: "TOO_LARGE" }]);
		expect(await other).toEqual([answered]);
		const again = many(handle, 4);
		await reached(9);
		for (const reply of open.splice(0)) reply.resolve(REPLY);
		expect(await again).toEqual([answered, answered, answered, answered]);
	});

	it("stop the provider's request when the call ends", async () => {
		const reached = Promise.withResolvers<void>();
		const execute = vi.fn<Provider["execute"]>(() => {
			reached.resolve();
			return new Promise(() => {});
		});
		const { handle } = await setup("ai-provider", {
			provider: { execute, stream: unreached },
			providerCallFor: () => CALL,
		});
		const caller = new AbortController();
		const call = expect(
			run(handle, [["host/fetch", POST]], { signal: caller.signal }),
		).rejects.toMatchObject({ code: "CALL_CANCELLED" });
		await reached.promise;
		const [, , , , , signal, fence] = execute.mock.calls[0] ?? unreached();
		expect(signal.aborted).toBe(false);
		expect(fence?.()).toBeUndefined();
		caller.abort();
		await call;
		expect(signal.aborted).toBe(true);
		expect(fence).toThrow(supervision.PluginHostRefusal);
	});

	const chunk = (sequence: number, done: boolean): HostNotification => ({
		jsonrpc: "2.0",
		method: "host/stream.chunk",
		params: { streamId: "s1", sequence, base64: "e30", done },
	});

	/** A provider stream that sends `chunks` once it is started, and what became of it. */
	function streamed(chunks: readonly HostNotification[]) {
		const seen: { signal?: AbortSignal; startedAfterReply?: boolean } = {};
		const context = Promise.withResolvers<supervision.PluginHostRequestContext>();
		const started = Promise.withResolvers<void>();
		const sent = Promise.withResolvers<void>();
		const progress = vi.fn();
		let replied = false;
		const ports = {
			providerCallFor: (from: supervision.PluginHostRequestContext) => {
				context.resolve(from);
				from.replyWritten.then(
					() => {
						replied = true;
					},
					() => {},
				);
				return CALL;
			},
			provider: {
				execute: unreached,
				stream: vi.fn<Provider["stream"]>(
					(_profile, _candidate, _call, _ref, _key, signal, sink) => {
						seen.signal = signal;
						return {
							response: Promise.resolve({ status: 200, headers: [], streamId: "s1" }),
							completion: started.promise.then(async () => {
								for (const next of chunks) await sink(next, signal);
								sent.resolve();
							}),
							start() {
								seen.startedAfterReply = replied;
								started.resolve();
							},
							progress,
							cancel() {},
						};
					},
				),
			},
		};
		return { ports, seen, progress, context: context.promise, sent: sent.promise };
	}

	it("get a stream only after its reply, and its last chunk is no cut-off", async () => {
		const { ports, seen, context } = streamed([chunk(0, false), chunk(1, true)]);
		const { handle } = await setup("ai-provider", ports);
		expect(
			await run(handle, [
				["host/fetch", { ...POST, stream: true }],
				"notification",
				"notification",
			]),
		).toEqual([
			{ result: { status: 200, headers: [], streamId: "s1" } },
			chunk(0, false),
			chunk(1, true),
		]);
		expect(seen.startedAfterReply).toBe(true);
		expect((await context).signal.aborted).toBe(true);
		expect(seen.signal?.aborted).toBe(false);
	});

	it("hear of every report of their draft", async () => {
		const { ports, progress, context } = streamed([]);
		const { handle } = await setup("ai-provider", ports);
		const fetch = { ...POST, stream: true };
		const call = handle.callTool("ai_draft_generate", { do: "draft", fetch });
		const live = await context;
		await live.replyWritten;
		const say = (data: string): Promise<void> =>
			live.notify({
				jsonrpc: "2.0",
				method: "host/ws.message",
				params: { socketId: "test", data },
			});
		for (const [count, report] of ["{}", "host/progress"].entries()) {
			await say(report);
			await vi.waitFor(() => expect(progress).toHaveBeenCalledTimes(count + 1));
		}
		await say("answer");
		await call;
		expect(progress).toHaveBeenCalledTimes(2);
	});

	it("cut a running stream off when the call ends", async () => {
		const { ports, seen, sent } = streamed([chunk(0, false)]);
		const { handle } = await setup("ai-provider", ports);
		const caller = new AbortController();
		const call = expect(
			run(handle, [["host/fetch", { ...POST, stream: true }], "notification", "notification"], {
				signal: caller.signal,
			}),
		).rejects.toMatchObject({ code: "CALL_CANCELLED" });
		await sent;
		expect(seen.signal?.aborted).toBe(false);
		caller.abort();
		await call;
		expect(seen.signal?.aborted).toBe(true);
	});
});

it("answers no other kind of plugin", async () => {
	vi.spyOn(supervision, "isCurrentSupervisedHostRequest").mockReturnValue(true);
	const { signal } = new AbortController();
	const handler = createPluginHostHandler({
		processFor: () => ({ signal }) as supervision.SupervisedProcess,
		channelFetch: async () => REPLY,
		provider: { execute: async () => REPLY, stream: unreached },
		providerCallFor: () => CALL,
		onChanged: async () => {},
		clock: new FakeClock(),
	});
	const context = { kind: "tool", signal } as unknown as supervision.PluginHostRequestContext;
	await expect(handler.request("host/fetch", READ, context)).rejects.toMatchObject({
		code: "DENIED",
	});
	await expect(handler.request("host/kv.get", { key: "k" }, context)).rejects.toMatchObject({
		code: "DENIED",
	});
});
