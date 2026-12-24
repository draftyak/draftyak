import path from "node:path";
import type { HostFetchResult, HostMethod } from "@draftyak/protocol/host-channel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as kvMemory from "../../../src/plugins/broker/channel/native-kv-memory.ts";
import {
	createPluginHostHandler,
	type PluginHostHandlerOptions,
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

function refused(): never {
	throw new supervision.PluginHostRefusal("DENIED");
}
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
		providerFetch: unreached,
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
	it("pass its fetch on to the provider that made the call, and nothing else", async () => {
		const providerFetch = vi.fn<PluginHostHandlerOptions["providerFetch"]>(async (params) =>
			params.method === "GET" ? REPLY : refused(),
		);
		const invocation = Object.freeze({ call: "DYTEST" });
		const { handle } = await setup("ai-provider", { providerFetch, onChanged: async () => {} });
		expect(
			await run(
				handle,
				[
					["host/fetch", READ],
					["host/fetch", { ...READ, method: "POST" }],
					["host/changed", {}],
				],
				{ invocation },
			),
		).toEqual([{ result: REPLY }, DENIED, { error: "UNSUPPORTED" }]);
		expect(providerFetch).toHaveBeenCalledTimes(2);
		const [params, context] = providerFetch.mock.calls[0] ?? unreached();
		expect(params).toMatchObject(READ);
		expect(context).toMatchObject({ kind: "ai-provider", instanceId: handle.instanceId });
		// The provider knows its own call by identity.
		expect(context.invocation).toBe(invocation);
	});
});

it("answers no other kind of plugin", async () => {
	vi.spyOn(supervision, "isCurrentSupervisedHostRequest").mockReturnValue(true);
	const { signal } = new AbortController();
	const handler = createPluginHostHandler({
		processFor: () => ({ signal }) as supervision.SupervisedProcess,
		channelFetch: async () => REPLY,
		providerFetch: async () => REPLY,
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
