import path from "node:path";
import {
	HOST_DRAFT_IDLE_TIMEOUT_MS,
	HOST_DRAFT_TOTAL_TIMEOUT_MS,
	HOST_REQUEST_TIMEOUT_MS,
	type HostFetchParams,
} from "@draftyak/protocol/host-channel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	PluginHostRefusal,
	type PluginHostRequestContext,
	type PluginSupervisor,
	PluginSupervisorError,
} from "../../src/plugins/supervisor/index.ts";
import * as memory from "../../src/plugins/supervisor/memory.ts";
import {
	CALL_MS,
	CANCEL_GRACE_MS,
	LIVENESS_TIMEOUT_MS,
} from "../../src/plugins/supervisor/policy.ts";
import { FakeClock, settle } from "../kernel/fake-clock.ts";
import {
	epoch,
	generation,
	harness,
	lineBundle,
	makeRoots,
	type Roots,
	recordingHost,
	ulid,
	until,
} from "./supervisor-helpers.ts";

const STREAMED = {
	method: "POST",
	url: "https://model.example.com/v1/messages",
	headers: [],
	stream: true,
} satisfies HostFetchParams;
const PLAIN = { ...STREAMED, stream: false };
const REPORT = "{}";
let roots: Roots;
let clock: FakeClock;
let supervisor: PluginSupervisor | undefined;

beforeEach(() => {
	roots = makeRoots();
	clock = new FakeClock();
	vi.spyOn(memory, "createSampler").mockImplementation(() => ({
		sample: async (list) => new Map(list.map((pid) => [pid, 64 << 20])),
		close() {},
	}));
});
afterEach(async () => {
	await supervisor?.close();
	supervisor = undefined;
	vi.restoreAllMocks();
	roots.cleanup();
});

/**
 * Moves time, then lets the real process answer a liveness check that has begun. It is known by its
 * 10 s, so no step may leave another timer exactly that much.
 */
async function pass(ms: number): Promise<void> {
	clock.advance(ms);
	await settle();
	await until(() => !clock.pending().some((wait) => wait.ms === LIVENESS_TIMEOUT_MS));
}

/** One real plugin process on the test's clock. Each call sends one host/fetch, then waits. */
async function plugin() {
	let refusing = false;
	const contexts: PluginHostRequestContext[] = [];
	const host = recordingHost(({ method, params, context }) => {
		if (method === "host/fetch") {
			contexts.push(context);
			return (params as HostFetchParams).stream === true
				? { status: 200, headers: [], streamId: `s${contexts.length}` }
				: new Promise(() => {});
		}
		if (method === "host/progress" && refusing) throw new PluginHostRefusal("DENIED");
		return null;
	});
	const opened = await harness(roots, host, clock);
	supervisor = opened.supervisor;
	const bundle = lineBundle(path.join(roots.bundles, "draft"), {
		tools: ["run", "ai_draft_generate"],
	});
	const activation = await supervisor.activate(generation(bundle), { epoch: epoch() });
	const handle = activation.instance(ulid());
	await handle.callTool("run", {});
	const logged = (): number => host.calls.filter(({ method }) => method === "host/log").length;
	const call = (tool = "ai_draft_generate", fetch: HostFetchParams = STREAMED) => {
		const controller = new AbortController();
		const state: { ended?: string } = {};
		void handle
			.callTool(tool, { do: "draft", fetch }, { signal: controller.signal })
			.then(
				() => "answered",
				(error: unknown) => (error instanceof PluginSupervisorError ? error.code : String(error)),
			)
			.then((ended) => {
				state.ended = ended;
			});
		return { controller, state };
	};
	const asked = async (index = 0): Promise<PluginHostRequestContext> => {
		await until(() => contexts.length > index);
		const context = contexts[index] as PluginHostRequestContext;
		if (context.onReport !== undefined) await context.replyWritten;
		return context;
	};
	const chunk = (context: PluginHostRequestContext, sequence: number): Promise<void> =>
		context.notify({
			jsonrpc: "2.0",
			method: "host/stream.chunk",
			params: {
				streamId: `s${contexts.indexOf(context) + 1}`,
				sequence,
				base64: "YQ",
				done: false,
			},
		});
	const say = (context: PluginHostRequestContext, data: string): Promise<void> =>
		context.notify({
			jsonrpc: "2.0",
			method: "host/ws.message",
			params: { socketId: "test", data },
		});
	return {
		handle,
		events: opened.events,
		call,
		asked,
		chunk,
		say,
		refuse() {
			refusing = true;
		},
		/** The plugin reports, and the hub has read it. */
		async report(context: PluginHostRequestContext, data: string): Promise<void> {
			const before = logged();
			await say(context, data);
			await until(() => logged() > before);
			await settle();
		},
	};
}

describe("a draft's time", () => {
	it("goes on while chunks are delivered, and ends after ten minutes", async () => {
		const f = await plugin();
		const { state } = f.call();
		const context = await f.asked();
		for (let sequence = 0; sequence < 20; sequence++) {
			await pass(29_000);
			await f.chunk(context, sequence);
		}
		await pass(HOST_DRAFT_TOTAL_TIMEOUT_MS - 20 * 29_000 - 1);
		await f.chunk(context, 20);
		expect(state.ended).toBeUndefined();
		expect(context.signal.aborted).toBe(false);
		await pass(1);
		expect(state.ended).toBe("CALL_TIMEOUT");
		expect(context.signal.aborted).toBe(true);
	});

	it.each([REPORT, "host/progress"])(
		"goes on while the plugin reports, though no data comes: %s",
		async (report) => {
			const f = await plugin();
			const { state } = f.call();
			const context = await f.asked();
			let reports = 0;
			context.onReport?.(() => {
				reports++;
				throw new Error("a listener's own failure");
			});
			for (let count = 1; count <= 20; count++) {
				await pass(29_000);
				await f.report(context, report);
				expect(reports).toBe(count);
			}
			await pass(HOST_DRAFT_TOTAL_TIMEOUT_MS - 20 * 29_000 - 1);
			expect(state.ended).toBeUndefined();
			expect(context.signal.aborted).toBe(false);
			await pass(1);
			expect(state.ended).toBe("CALL_TIMEOUT");
			expect(context.signal.aborted).toBe(true);
		},
	);

	it("ends after 30 seconds without progress", async () => {
		const f = await plugin();
		const { state } = f.call();
		const context = await f.asked();
		await pass(29_000);
		await f.chunk(context, 0);
		await pass(HOST_DRAFT_IDLE_TIMEOUT_MS - 1);
		expect(state.ended).toBeUndefined();
		await pass(1);
		expect(state.ended).toBe("CALL_TIMEOUT");
		expect(context.signal.aborted).toBe(true);
		await pass(CANCEL_GRACE_MS);
		await until(() => f.events.some((event) => event.type === "crashed"));
	});

	it.each([
		["one the hub refused", "host/progress"],
		["one of another call", '{"progressToken":"progress-h1"}'],
		["one without a number", '{"progress":"1"}'],
	])("counts no report like %s", async (_name, report) => {
		const f = await plugin();
		f.refuse();
		const { state } = f.call();
		const context = await f.asked();
		await pass(29_000);
		await f.report(context, report);
		expect(state.ended).toBeUndefined();
		await pass(1_000);
		expect(state.ended).toBe("CALL_TIMEOUT");
	});

	it.each([0, 1, 2])("counts nothing after a cancel that follows %i chunks", async (chunks) => {
		const f = await plugin();
		const { controller, state } = f.call();
		const context = await f.asked();
		for (let sequence = 0; sequence < chunks; sequence++) {
			await pass(29_000);
			await f.chunk(context, sequence);
		}
		await f.say(context, REPORT);
		controller.abort();
		await settle();
		expect(state.ended).toBe("CALL_CANCELLED");
		expect(context.signal.aborted).toBe(true);
		await expect(f.chunk(context, chunks)).rejects.toMatchObject({ code: "HOST_CONTEXT_ENDED" });
		await pass(CANCEL_GRACE_MS);
		await until(() => f.events.some((event) => event.type === "stopped"));
		expect(clock.pending().some((wait) => wait.ms === HOST_DRAFT_TOTAL_TIMEOUT_MS)).toBe(false);
	});

	it("starts its 30 seconds when it is sent, not while it waits behind another", async () => {
		const f = await plugin();
		const first = f.call();
		const second = f.call();
		const context = await f.asked();
		for (let sequence = 0; sequence < 4; sequence++) {
			await pass(29_000);
			await f.chunk(context, sequence);
		}
		await f.say(context, "answer");
		await f.asked(1);
		expect(first.state.ended).toBe("answered");
		await pass(HOST_DRAFT_IDLE_TIMEOUT_MS - 1);
		expect(second.state.ended).toBeUndefined();
		await pass(1);
		expect(second.state.ended).toBe("CALL_TIMEOUT");
	});
});

describe("the limits of everything else", () => {
	it("ends a request without a stream after 30 seconds, though the draft goes on", async () => {
		const f = await plugin();
		const { state } = f.call("ai_draft_generate", PLAIN);
		const context = await f.asked();
		expect(context.onReport).toBeUndefined();
		for (let count = 0; count < 2; count++) {
			await pass(12_000);
			await f.report(context, REPORT);
		}
		await pass(HOST_REQUEST_TIMEOUT_MS - 24_001);
		expect(context.signal.aborted).toBe(false);
		await pass(1);
		expect(context.signal.aborted).toBe(true);
		expect(state.ended).toBeUndefined();
	});

	it("ends another tool's call and its stream after 30 seconds", async () => {
		const f = await plugin();
		const { state } = f.call("run");
		const context = await f.asked();
		expect(context.onReport).toBeUndefined();
		await context.replyWritten;
		for (let sequence = 0; sequence < 2; sequence++) {
			await pass(12_000);
			await f.chunk(context, sequence);
			await f.report(context, "host/progress");
		}
		await pass(CALL_MS - 24_001);
		expect(state.ended).toBeUndefined();
		await pass(1);
		expect(state.ended).toBe("CALL_TIMEOUT");
		expect(context.signal.aborted).toBe(true);
	});

	it("refuses more than ten minutes for a draft", async () => {
		const { handle } = await plugin();
		const timeoutMs = HOST_DRAFT_TOTAL_TIMEOUT_MS + 1;
		await expect(handle.callTool("ai_draft_generate", {}, { timeoutMs })).rejects.toMatchObject({
			code: "REQUEST_INVALID",
		});
	});
});
