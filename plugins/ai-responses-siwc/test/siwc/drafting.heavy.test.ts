import type { ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	assertLoopbackGuard,
	type PlanBrokerHarness,
	planBrokerHarness,
	type ScriptAnswer,
} from "./harness.ts";
import { liveDraftEvents, PLAN_DRAFT, PLAN_INPUT, type SseEvent, sse } from "./helpers.ts";

// The real vault, its lease counted: provider-http.ts captures the method when it loads.
vi.mock("../../../../apps/hub/src/credentials/vault.ts", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../../../apps/hub/src/credentials/vault.ts")>();
	const prototype = actual.CredentialVault.prototype;
	const counter = { reads: 0 };
	const lease = prototype.withCredential;
	prototype.withCredential = function (this: unknown, ...args: unknown[]) {
		counter.reads++;
		return Reflect.apply(lease, this, args);
	} as typeof lease;
	Object.defineProperty(prototype, Symbol.for("dytest.plan.vault-reads"), { value: counter });
	return { ...actual };
});

/** The slow model's gap on the real clock. */
const SLOW_GAP_MS = 11_000;
const harnesses: PlanBrokerHarness[] = [];

beforeAll(() => {
	assertLoopbackGuard();
});
afterAll(async () => {
	for (const harness of harnesses.splice(0)) await harness.close();
});

/**
 * The slow schedules: "edges" waits before the first delta and before response.completed;
 * "every-delta" waits before each delta.
 */
function slowDraft(
	gaps: "edges" | "every-delta",
	record: { deltas: number; aborted: boolean },
): ScriptAnswer {
	return async (_request, response: ServerResponse) => {
		const events = liveDraftEvents(PLAN_DRAFT);
		const firstDelta = events.findIndex((event) => event.type === "response.output_text.delta");
		const completed = events.length - 1;
		let open = true;
		response.once("close", () => {
			if (!response.writableFinished) record.aborted = true;
			open = false;
		});
		const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
		const write = (items: readonly SseEvent[]) => {
			if (!open) return;
			for (const item of items) if (item.type === "response.output_text.delta") record.deltas++;
			response.write(sse(items));
		};
		response.removeHeader("content-type");
		write(events.slice(0, firstDelta));
		if (gaps === "edges") {
			await wait(SLOW_GAP_MS);
			write(events.slice(firstDelta, completed));
			await wait(SLOW_GAP_MS);
			write(events.slice(completed));
		} else {
			for (let at = firstDelta; at < completed; at++) {
				const event = events[at] as SseEvent;
				if (event.type === "response.output_text.delta") await wait(SLOW_GAP_MS);
				if (!open) return;
				write([event]);
			}
			write(events.slice(completed));
		}
		if (open) response.end();
	};
}

async function timedDraft(harness: PlanBrokerHarness) {
	const progress: number[] = [];
	let started = 0;
	let reply: Record<string, unknown> | undefined;
	let ended = 0;
	await harness.mount(async ({ ask, notifications }) => {
		const push = notifications.push.bind(notifications);
		notifications.push = (...items: unknown[]) => {
			for (const item of items)
				if ((item as { method?: string }).method === "notifications/progress")
					progress.push(Date.now() - started);
			return push(...items);
		};
		// The clock starts with the call, after the plugin's first import and the server's start.
		started = Date.now();
		reply = (
			await harness.call("ai_draft_generate", () =>
				ask("tools/call", {
					name: "ai_draft_generate",
					arguments: { ...PLAN_INPUT },
					_meta: { progressToken: "slow" },
				}),
			)
		).result as Record<string, unknown>;
		ended = Date.now() - started;
		await new Promise((resolve) => setTimeout(resolve, 2_000));
	});
	return { progress, reply, ended };
}

/** The stream bytes the hub forwarded to the plugin. */
function forwardedBytes(harness: PlanBrokerHarness): Buffer {
	return Buffer.concat(
		harness.frames
			.map((frame) => frame.value as { method?: string; params?: { base64?: string } })
			.filter((value) => value.method === "host/stream.chunk")
			.map((value) => Buffer.from(value.params?.base64 ?? "", "base64url")),
	);
}

describe("slow plan streams on the real clock", () => {
	it("drafts across 22 s of gaps with progress at 0, 10 and 20 s", async () => {
		const record = { deltas: 0, aborted: false };
		const harness = await planBrokerHarness({
			upstream: { kind: "script", answers: slowDraft("edges", record) },
		});
		harnesses.push(harness);
		const { progress, reply, ended } = await timedDraft(harness);
		expect(reply).toMatchObject({ structuredContent: { kind: "draft", output: PLAN_DRAFT } });
		expect(ended).toBeGreaterThanOrEqual(2 * SLOW_GAP_MS - 1_000);
		expect(progress).toHaveLength(3);
		for (const [index, at] of progress.entries())
			expect(Math.abs(at - index * 10_000)).toBeLessThanOrEqual(1_000);
		expect(harness.upstream.requests).toHaveLength(1);
	}, 120_000);

	it("ends TRANSIENT at 30 s when a gap runs past it", async () => {
		const record = { deltas: 0, aborted: false };
		const harness = await planBrokerHarness({
			upstream: { kind: "script", answers: slowDraft("every-delta", record) },
		});
		harnesses.push(harness);
		const { progress, reply, ended } = await timedDraft(harness);
		expect(reply).toMatchObject({ isError: true, structuredContent: { code: "TRANSIENT" } });
		expect(Math.abs(ended - 30_000)).toBeLessThanOrEqual(1_000);
		expect(harness.upstream.requests).toHaveLength(1);
		expect(record.deltas).toBe(2);
		expect(progress.every((at) => at <= ended)).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 5_000));
		expect(record.aborted).toBe(true);
	}, 120_000);

	it("ends TRANSIENT at 30 s when the stream stays open after response.completed", async () => {
		const events = liveDraftEvents(PLAN_DRAFT);
		const text = Buffer.from(sse(events));
		let aborted = false;
		const harness = await planBrokerHarness({
			upstream: {
				kind: "script",
				answers: (_request, response) => {
					response.once("close", () => {
						aborted = !response.writableFinished;
					});
					response.removeHeader("content-type");
					response.write(text);
				},
			},
		});
		harnesses.push(harness);
		const { reply, ended } = await timedDraft(harness);
		expect(reply).toMatchObject({ isError: true, structuredContent: { code: "TRANSIENT" } });
		expect(Math.abs(ended - 30_000)).toBeLessThanOrEqual(1_000);
		// The broker holds back the last bytes, one fewer than the token's, until the upstream ends,
		// so the plugin never reads the terminal event that would end the stream at once.
		const held = Buffer.byteLength(harness.canaries.accessToken) - 1;
		const forwarded = forwardedBytes(harness);
		expect(forwarded.equals(text.subarray(0, text.byteLength - held))).toBe(true);
		expect(forwarded.toString()).not.toContain(sse(events.slice(-1)));
		expect(harness.upstream.requests).toHaveLength(1);
		await vi.waitFor(() => expect(aborted).toBe(true), { timeout: 5_000 });
	}, 120_000);
});
