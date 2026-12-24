import { getEventListeners } from "node:events";
import { ResponsesError } from "@draftyak/ai-responses-api";
import { PluginError } from "@draftyak/sdk/errors";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SiwcFailure } from "../../src/siwc/failure.ts";
import { siwcHandlers } from "../../src/siwc/handlers.ts";
import {
	CONSUMER_TIMEOUT_MS,
	MAX_ERROR_BYTES,
	MAX_METADATA_BYTES,
	MAX_WIRE_READS,
} from "../../src/siwc/limits.ts";
import { parsePlanModels, planModelsResponse, planProbe } from "../../src/siwc/models.ts";
import { PLAN_MODELS_URL } from "../../src/siwc/request.ts";
import { CANARY, chunked, context, liveModels } from "./helpers.ts";
import { HUB_SCHEMA, siwcHostileTable, verify } from "./reserved-modules.ts";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const JSON_TYPE: [string, string][] = [["content-type", "application/json"]];
const list = (body: string | Uint8Array, headers: [string, string][] = JSON_TYPE, size = 65_536) =>
	planModelsResponse(async () => chunked(body, size, headers));

/** Nine models with extra fields: seven listed, two hidden. */
function liveList(): { models: Record<string, unknown>[] } {
	return JSON.parse(liveModels(9, 7)) as { models: Record<string, unknown>[] };
}
const expected = Array.from({ length: 7 }, (_, index) => ({
	id: `dytest-plan-model${index === 0 ? "" : `-${index}`}`,
	name: `DYTEST Plan ${index}`,
}));

const transient = async (run: Promise<unknown>): Promise<void> => {
	const error = await run.then(
		() => undefined,
		(reason: unknown) => reason,
	);
	expect(error).toBeInstanceOf(ResponsesError);
	expect((error as ResponsesError).code).toBe("TRANSIENT");
};

describe("the plan model list", () => {
	it("maps the listed models in the server's order and drops the others", async () => {
		expect(parsePlanModels(await list(liveModels(9, 7)))).toEqual({ models: expected });
		const value = liveList();
		value.models.push(
			{ slug: "dytest-other", visibility: "other" },
			{ slug: "dytest-missing" },
			{ slug: "dytest-upper", visibility: "LIST" },
		);
		expect(parsePlanModels(value)).toEqual({ models: expected });
	});

	it("keeps the server's order, which no sort by slug, name or priority gives", async () => {
		const models = [
			{ slug: "dytest-c", display_name: "DYTEST Bravo", visibility: "list", priority: 5 },
			{ slug: "dytest-hidden-1", display_name: "DYTEST Hidden", visibility: "hide", priority: 0 },
			{ slug: "dytest-a", display_name: "DYTEST Delta", visibility: "list", priority: 9 },
			{ slug: "dytest-e", display_name: "DYTEST Alpha", visibility: "list", priority: 1 },
			{ slug: "dytest-hidden-2", display_name: "DYTEST Hush", visibility: "hide", priority: 2 },
			{ slug: "dytest-b", display_name: "DYTEST Echo", visibility: "list", priority: 7 },
			{ slug: "dytest-d", display_name: "DYTEST Charlie", visibility: "list", priority: 3 },
		];
		const listed = models.filter((model) => model.visibility === "list");
		const inOrder = listed.map(({ slug, display_name }) => ({ id: slug, name: display_name }));
		for (const key of ["slug", "display_name", "priority"] as const)
			for (const direction of [1, -1]) {
				const sorted = [...listed].sort(
					(a, b) => direction * (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0),
				);
				expect(sorted.map(({ slug }) => slug)).not.toEqual(listed.map(({ slug }) => slug));
			}
		const body = JSON.stringify({ models });
		expect(parsePlanModels(await list(body))).toEqual({ models: inOrder });
		const ctx = context((async () => chunked(body, 4_096, JSON_TYPE)) as never);
		expect(await siwcHandlers.listModels({}, ctx as never)).toEqual({ models: inOrder });
	});

	it.each(["application/json", "application/json; charset=utf-8"])(
		"reads a 567,356-byte list in 61 chunks with %s",
		async (type) => {
			const body = liveModels(9, 7, 567_356);
			expect(Buffer.byteLength(body)).toBe(567_356);
			const size = Math.ceil(567_356 / 61);
			expect(Math.ceil(567_356 / size)).toBe(61);
			expect(parsePlanModels(await list(body, [["content-type", type]], size))).toEqual({
				models: expected,
			});
		},
	);

	it.each([
		["the API-key shape", JSON.stringify({ object: "list", data: [{ object: "model", id: "m" }] })],
		["an array", "[]"],
		["an empty object", "{}"],
		["models as an object", JSON.stringify({ models: {} })],
		["models as null", JSON.stringify({ models: null })],
		["a non-object element", JSON.stringify({ models: [7] })],
		["a listed element without a slug", JSON.stringify({ models: [{ visibility: "list" }] })],
		[
			"a listed element whose slug isn't a string",
			JSON.stringify({ models: [{ slug: 7, visibility: "list" }] }),
		],
	])("refuses %s", async (_name, body) => {
		await transient(list(body).then(parsePlanModels));
	});

	it.each([
		["text that isn't JSON", new TextEncoder().encode("models")],
		["a duplicate key", new TextEncoder().encode('{"models":[],"models":[]}')],
		[
			"an escaped lone surrogate",
			new TextEncoder().encode(
				'{"models":[{"slug":"a","visibility":"list","display_name":"\\ud800"}]}',
			),
		],
		[
			"an encoded lone surrogate",
			Uint8Array.from([
				...new TextEncoder().encode('{"models":[],"x":"'),
				0xed,
				0xa0,
				0x80,
				...new TextEncoder().encode('"}'),
			]),
		],
		[
			"a byte-order mark",
			Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{"models":[]}')]),
		],
	])("refuses %s", async (_name, body) => {
		await transient(list(body));
	});

	it("reads a list of 40 models at the live list's size for each", async () => {
		const body = liveModels(40, 30, 40 * 63_040);
		expect(Buffer.byteLength(body)).toBe(2_521_600);
		expect(parsePlanModels(await list(body)).models).toHaveLength(30);
	});

	it("reads a list that carries no content-type, and refuses one that isn't strict JSON", async () => {
		const untyped = (body: string) => context((async () => chunked(body, 4_096)) as never) as never;
		expect(chunked("", 1).headers.has("content-type")).toBe(false);
		expect(await siwcHandlers.listModels({}, untyped(liveModels(9, 7)))).toEqual({
			models: expected,
		});
		expect(await siwcHandlers.probe({}, untyped(liveModels(9, 7)))).toEqual({ status: "ok" });
		for (const body of ["", "<html></html>", '{"models":[],"models":[]}'])
			await transient(list(body, []));
	});

	it.each([
		["an empty content-type", [["content-type", ""]] as [string, string][]],
		["text/event-stream", [["content-type", "text/event-stream"]] as [string, string][]],
		["text/html", [["content-type", "text/html"]] as [string, string][]],
	])("refuses a valid list with %s and cancels the body", async (_name, headers) => {
		let sent = false;
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (sent) controller.close();
				else {
					sent = true;
					controller.enqueue(new TextEncoder().encode(liveModels(9, 7)));
				}
			},
			cancel() {
				cancelled = true;
			},
		});
		await transient(planModelsResponse(async () => new Response(body, { status: 200, headers })));
		expect(cancelled).toBe(true);
	});

	it("stops reading a list over 8 MiB at the cap", async () => {
		let pulls = 0;
		let cancelled = false;
		const chunk = new Uint8Array(1_024).fill(0x20);
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					pulls++;
					controller.enqueue(chunk);
				},
				cancel() {
					cancelled = true;
				},
			},
			{ highWaterMark: 0 },
		);
		await transient(
			planModelsResponse(async () => new Response(body, { status: 200, headers: JSON_TYPE })),
		);
		expect(pulls).toBeLessThanOrEqual(MAX_METADATA_BYTES / chunk.byteLength + 2);
		expect(cancelled).toBe(true);
	});

	it("reads a list of exactly MAX_METADATA_BYTES and refuses one byte more", async () => {
		const body = liveModels(9, 7, MAX_METADATA_BYTES);
		expect(Buffer.byteLength(body)).toBe(MAX_METADATA_BYTES);
		expect(parsePlanModels(await list(body))).toEqual({ models: expected });
		await transient(list(liveModels(9, 7, MAX_METADATA_BYTES + 1)));
	});

	it("refuses more than MAX_WIRE_READS reads", async () => {
		const body = new TextEncoder().encode(liveModels(1, 1, MAX_WIRE_READS + 1));
		expect(body.byteLength).toBe(65_537);
		await transient(list(body, JSON_TYPE, 1));
	});

	it("reads exactly MAX_WIRE_READS reads and refuses one more", async () => {
		// A byte a read: one read per byte, and one more for the body's end.
		const body = liveModels(9, 7, MAX_WIRE_READS - 1);
		expect(Buffer.byteLength(body)).toBe(MAX_WIRE_READS - 1);
		expect(parsePlanModels(await list(body, JSON_TYPE, 1))).toEqual({ models: expected });
		await transient(list(liveModels(9, 7, MAX_WIRE_READS), JSON_TYPE, 1));
	});

	it("stops reading an error body at 64 KiB and keeps its status", async () => {
		let pulls = 0;
		let cancelled = false;
		const chunk = new Uint8Array(4_096).fill(0x20);
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					pulls++;
					controller.enqueue(chunk);
				},
				cancel() {
					cancelled = true;
				},
			},
			{ highWaterMark: 0 },
		);
		const error = await planModelsResponse(
			async () => new Response(body, { status: 500, headers: JSON_TYPE }),
		).catch((reason: unknown) => reason);
		expect(error).toMatchObject({ source: "http", facts: { status: 500, shape: "none" } });
		expect(cancelled).toBe(true);
		expect(pulls).toBeLessThanOrEqual(MAX_ERROR_BYTES / chunk.byteLength + 2);
	});

	it("keeps an error body of exactly MAX_ERROR_BYTES and drops one byte more", async () => {
		const body = (extra: number) => {
			const empty = JSON.stringify({ error: { code: "dytest_code", message: "" } });
			const message = "x".repeat(MAX_ERROR_BYTES - Buffer.byteLength(empty) + extra);
			return JSON.stringify({ error: { code: "dytest_code", message } });
		};
		expect(Buffer.byteLength(body(0))).toBe(MAX_ERROR_BYTES);
		const facts = async (text: string) => {
			const send = async () => chunked(text, 4_096, JSON_TYPE, 500);
			const error = await planModelsResponse(send).catch((reason: unknown) => reason);
			expect(error).toBeInstanceOf(SiwcFailure);
			return (error as SiwcFailure).facts;
		};
		expect(await facts(body(0))).toEqual({
			status: 500,
			apiCode: "dytest_code",
			shape: "error-object",
		});
		expect(await facts(body(1))).toEqual({ status: 500, shape: "none" });
	});

	it("ends a list still open at its own 30 s deadline and cancels the body", async () => {
		vi.useFakeTimers({
			toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
		});
		let pulls = 0;
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					if (pulls++ === 0) controller.enqueue(new TextEncoder().encode('{"models":['));
				},
				cancel() {
					cancelled = true;
				},
			},
			{ highWaterMark: 0 },
		);
		let end: unknown = "pending";
		void planModelsResponse(
			async () => new Response(body, { status: 200, headers: JSON_TYPE }),
		).then(
			() => {
				end = "resolved";
			},
			(error: unknown) => {
				end = error;
			},
		);
		await vi.advanceTimersByTimeAsync(CONSUMER_TIMEOUT_MS - 1);
		expect(end).toBe("pending");
		await vi.advanceTimersByTimeAsync(1);
		expect(end).toBeInstanceOf(ResponsesError);
		expect((end as ResponsesError).code).toBe("TRANSIENT");
		expect(cancelled).toBe(true);
	});

	it("leaves neither its 30 s timer nor its abort listener behind once it settles", async () => {
		vi.useFakeTimers({
			toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
		});
		const caller = new AbortController();
		const left = () => ({
			timers: vi.getTimerCount(),
			listeners: getEventListeners(caller.signal, "abort").length,
		});
		const value = await planModelsResponse(
			async () => chunked(liveModels(9, 7), 65_536, JSON_TYPE),
			caller.signal,
		);
		expect(parsePlanModels(value)).toEqual({ models: expected });
		expect(left()).toEqual({ timers: 0, listeners: 0 });
		const refused = await planModelsResponse(
			async () => chunked("{}", 65_536, JSON_TYPE, 500),
			caller.signal,
		).catch((error: unknown) => error);
		expect(refused).toMatchObject({ source: "http", facts: { status: 500 } });
		expect(left()).toEqual({ timers: 0, listeners: 0 });
	});

	it("ends a list whose clock passes 30 s between two reads, before its timer fires", async () => {
		let now = 1_000;
		const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
		let pulls = 0;
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					pulls++;
					if (pulls === 1) controller.enqueue(new TextEncoder().encode('{"models":['));
					else if (pulls === 2) {
						now += CONSUMER_TIMEOUT_MS + 1;
						controller.enqueue(new TextEncoder().encode("]}"));
					} else controller.close();
				},
				cancel() {
					cancelled = true;
				},
			},
			{ highWaterMark: 0 },
		);
		try {
			await transient(
				planModelsResponse(async () => new Response(body, { status: 200, headers: JSON_TYPE })),
			);
		} finally {
			clock.mockRestore();
		}
		expect(cancelled).toBe(true);
	});

	it("ends a caller abort mid-read as ABORTED and stops reading", async () => {
		const caller = new AbortController();
		let pulls = 0;
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					pulls++;
					if (pulls === 1) controller.enqueue(new TextEncoder().encode('{"models":['));
					else if (pulls === 2) caller.abort();
				},
				cancel() {
					cancelled = true;
				},
			},
			{ highWaterMark: 0 },
		);
		let end: unknown = "pending";
		void planModelsResponse(
			async () => new Response(body, { status: 200, headers: JSON_TYPE }),
			caller.signal,
		).then(
			() => {
				end = "resolved";
			},
			(error: unknown) => {
				end = error;
			},
		);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(end).toBeInstanceOf(ResponsesError);
		expect((end as ResponsesError).code).toBe("ABORTED");
		expect(cancelled).toBe(true);
		const seen = pulls;
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(pulls).toBe(seen);
	});

	it("sends nothing for a caller aborted before the call", async () => {
		const caller = new AbortController();
		caller.abort();
		const send = vi.fn(async () => chunked(liveModels(9, 7), 65_536, JSON_TYPE));
		const error = await planModelsResponse(send, caller.signal).catch((reason: unknown) => reason);
		expect(error).toBeInstanceOf(ResponsesError);
		expect((error as ResponsesError).code).toBe("ABORTED");
		expect(send).not.toHaveBeenCalled();
	});

	it("refuses listed slugs that aren't model ids, a duplicate and 501 entries", () => {
		for (const slug of ["has space", "a".repeat(257), "dytest-plán"])
			expect(() => parsePlanModels({ models: [{ slug, visibility: "list" }] })).toThrow(
				ResponsesError,
			);
		expect(() =>
			parsePlanModels({
				models: [
					{ slug: "dytest-a", visibility: "list" },
					{ slug: "dytest-a", visibility: "list" },
				],
			}),
		).toThrow(ResponsesError);
		const many = (count: number) => ({
			models: Array.from({ length: count }, (_, index) => ({
				slug: `dytest-${index}`,
				visibility: "list",
			})),
		});
		expect(parsePlanModels(many(500)).models).toHaveLength(500);
		expect(() => parsePlanModels(many(501))).toThrow(ResponsesError);
	});

	it("keeps an entry without a name when display_name isn't usable", () => {
		for (const display_name of ["n".repeat(129), 7, "\ud800 dytest", null])
			expect(
				parsePlanModels({ models: [{ slug: "dytest-a", visibility: "list", display_name }] }),
			).toEqual({ models: [{ id: "dytest-a" }] });
		expect(
			parsePlanModels({
				models: [{ slug: "dytest-a", visibility: "list", display_name: "😀".repeat(128) }],
			}),
		).toEqual({ models: [{ id: "dytest-a", name: "😀".repeat(128) }] });
	});

	it("gives an empty list, and a degraded probe, when nothing is listed", async () => {
		const value = await list(liveModels(2, 0));
		expect(parsePlanModels(value)).toEqual({ models: [] });
		expect(planProbe(value)).toEqual({ status: "degraded", detail: "no listed models" });
	});
});

describe("the model-list tools", () => {
	const table = siwcHostileTable({ schema: HUB_SCHEMA, canary: CANARY });

	it.each([
		["ai_models_list", undefined],
		["ai_probe", undefined],
		["ai_probe", "dytest-plan-model"],
		["ai_probe", "dytest-plan-model-3"],
	] as const)("%s %s sends one bodiless GET", async (tool, model) => {
		const calls: [unknown, RequestInit & { stream?: boolean }][] = [];
		const ctx = context((async (input: unknown, init: RequestInit & { stream?: boolean }) => {
			calls.push([input, init]);
			return chunked(liveModels(9, 7), 4_096, JSON_TYPE);
		}) as never);
		const result =
			tool === "ai_models_list"
				? await siwcHandlers.listModels({}, ctx as never)
				: await siwcHandlers.probe(model === undefined ? {} : { model }, ctx as never);
		expect(result).toEqual(tool === "ai_models_list" ? { models: expected } : { status: "ok" });
		expect(calls).toHaveLength(1);
		const [input, init] = calls[0] as [unknown, RequestInit & { stream?: boolean }];
		expect(input).toBe(PLAN_MODELS_URL);
		expect(input).toBe("https://api.openai.com/v1/models");
		expect(Object.keys(init).sort()).toEqual(["headers", "method", "signal", "stream"]);
		expect(init.method).toBe("GET");
		expect(init.body).toBeUndefined();
		expect(init.stream).toBe(true);
		const headers = init.headers as [string, string][];
		expect(headers).toEqual([
			["accept", "application/json"],
			["authorization", "Bearer brokered"],
		]);
		const request = { method: "GET", url: input as string, headers };
		const verdict = verify(request);
		expect(verdict.ok).toBe(true);
		expect(request).toEqual({
			method: table.valid.get.method,
			url: table.valid.get.url,
			headers: table.valid.get.headers,
		});
	});

	it.each([
		["the API-key shape", JSON.stringify({ object: "list", data: [{ object: "model", id: "m" }] })],
		["an empty object", "{}"],
		["models as null", JSON.stringify({ models: null })],
	])("ends both tools TRANSIENT for %s, never with an empty list", async (_name, body) => {
		const tools = [
			(ctx: never) => siwcHandlers.listModels({}, ctx),
			(ctx: never) => siwcHandlers.probe({}, ctx),
			(ctx: never) => siwcHandlers.probe({ model: "dytest-plan-model" }, ctx),
		];
		for (const tool of tools) {
			let calls = 0;
			const ctx = context((async () => {
				calls++;
				return chunked(body, 4_096, JSON_TYPE);
			}) as never);
			await expect(Promise.resolve(tool(ctx as never))).rejects.toMatchObject({
				result: { code: "TRANSIENT" },
			});
			expect(calls).toBe(1);
		}
	});

	it("probes a listed model ok and refuses a hidden or absent one", async () => {
		const value = liveList();
		expect(planProbe(value, "dytest-plan-model-6")).toEqual({ status: "ok" });
		expect(planProbe(value)).toEqual({ status: "ok" });
		for (const model of ["dytest-plan-model-7", "dytest-absent"]) {
			const ctx = context((async () => chunked(liveModels(9, 7), 4_096, JSON_TYPE)) as never);
			await expect(siwcHandlers.probe({ model }, ctx as never)).rejects.toMatchObject({
				result: { code: "INVALID_INPUT" },
			});
			expect(() => planProbe(value, model)).toThrow(PluginError);
		}
	});

	it("describes itself without a request", async () => {
		const fetch = vi.fn();
		expect(await siwcHandlers.describe({}, context(fetch as never) as never)).toEqual({
			name: "Responses ChatGPT plan",
			structuredOutput: "native",
		});
		expect(fetch).not.toHaveBeenCalled();
	});

	it("maps the hub's refusal of the GET, and keeps a plain error answer's status", async () => {
		const refusal = await planModelsResponse(
			async () =>
				new Response(JSON.stringify({ error: { type: "broker_refused", code: "UNAVAILABLE" } }), {
					status: 503,
					headers: [
						["content-type", "application/json"],
						["x-should-retry", "false"],
					],
				}),
		).catch((error: unknown) => error);
		expect(refusal).toMatchObject({ source: "broker", code: "UNAVAILABLE" });
		for (const status of [401, 503]) {
			const plain = await planModelsResponse(
				async () =>
					new Response(JSON.stringify({ error: { code: "dytest_code" } }), {
						status,
						headers: JSON_TYPE,
					}),
			).catch((error: unknown) => error);
			expect(plain).toBeInstanceOf(SiwcFailure);
			expect(plain).toMatchObject({ source: "http", facts: { status, apiCode: "dytest_code" } });
		}
		const big = await planModelsResponse(async () =>
			chunked(new Uint8Array(MAX_ERROR_BYTES + 1).fill(0x20), 4_096, JSON_TYPE, 500),
		).catch((error: unknown) => error);
		expect(big).toMatchObject({ source: "http", facts: { status: 500, shape: "none" } });
	});

	it("pins the reader's limits", () => {
		expect([CONSUMER_TIMEOUT_MS, MAX_ERROR_BYTES, MAX_METADATA_BYTES, MAX_WIRE_READS]).toEqual([
			30_000, 65_536, 8_388_608, 65_536,
		]);
	});
});
