import { buildRequest, EFFORTS, type Effort } from "@draftyak/ai-responses-api";
import { ProviderHttpError } from "@draftyak/hub";
import { aiProviderV1 } from "@draftyak/protocol/ai-provider-v1";
import { canonicalize } from "@draftyak/protocol/jcs";
import { HostError } from "@draftyak/sdk/host";
import { afterEach, describe, expect, it, vi } from "vitest";
import { siwcHandlers } from "../../src/siwc/handlers.ts";
import { CONSUMER_TIMEOUT_MS } from "../../src/siwc/limits.ts";
import { PLAN_MODELS_URL, PLAN_RESPONSES_URL, planFetch } from "../../src/siwc/request.ts";
import {
	CANARY,
	canaryHits,
	chunked,
	context,
	liveDraftEvents,
	mountedPlan,
	PLAN_DRAFT,
	PLAN_INPUT,
	PLAN_INSTANCE,
	PLAN_PIN,
	recordOutput,
	sse,
} from "./helpers.ts";
import {
	HUB_SCHEMA,
	SIWC_MODELS_URL,
	SIWC_RESPONSES_URL,
	siwcDraftBody,
	siwcHostileTable,
	verify,
} from "./reserved-modules.ts";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

interface Sent {
	readonly url: string;
	readonly method: string;
	readonly headers: [string, string][];
	readonly bytes: Buffer;
	readonly stream: unknown;
	readonly keys: string[];
}
const liveBody = (): string => sse(liveDraftEvents(PLAN_DRAFT));
const inlineDraft = () => ({
	status: 200,
	headers: [],
	body: { base64: Buffer.from(liveBody()).toString("base64url") },
});

/** One mounted ai_draft_generate; the host answers each host/fetch with `answer`. */
async function draftThroughHost(
	options: {
		readonly effort?: unknown;
		readonly input?: unknown;
		readonly answer?: () => unknown;
	} = {},
): Promise<{ readonly sent: Sent[]; readonly reply: unknown; readonly hostFrames: number }> {
	const sent: Sent[] = [];
	let reply: unknown;
	const frames = await mountedPlan(
		(method, params) => {
			expect(method).toBe("host/fetch");
			const value = params as {
				url: string;
				method: string;
				headers: [string, string][];
				body?: { base64: string };
				stream?: unknown;
			};
			sent.push({
				url: value.url,
				method: value.method,
				headers: value.headers,
				bytes: Buffer.from(value.body?.base64 ?? "", "base64url"),
				stream: value.stream,
				keys: Object.keys(value).sort(),
			});
			return (options.answer ?? inlineDraft)();
		},
		async ({ ask }) => {
			reply = (
				await ask("tools/call", {
					name: "ai_draft_generate",
					arguments: options.input ?? PLAN_INPUT,
				})
			).result;
		},
		options.effort === undefined
			? {}
			: { instance: { id: PLAN_INSTANCE, config: { effort: options.effort } } },
	);
	for (const request of sent)
		expect(request.keys).toEqual(["body", "headers", "method", "stream", "url"]);
	return { sent, reply, hostFrames: frames.filter((frame) => frame.channel === "host").length };
}

describe("the plan draft request", () => {
	it.each([undefined, ...EFFORTS])("equals the hub's plan body with effort %s", async (effort) => {
		const { sent, reply } = await draftThroughHost({ effort });
		expect(reply).toMatchObject({ structuredContent: { kind: "draft", output: PLAN_DRAFT } });
		expect(sent).toHaveLength(1);
		const [request] = sent as [Sent];
		const pin = effort === undefined ? PLAN_PIN : { ...PLAN_PIN, effort: effort as Effort };
		const body = JSON.parse(request.bytes.toString("utf8"));
		expect(canonicalize(body)).toBe(canonicalize(siwcDraftBody(pin, PLAN_INPUT)));
		const verdict = verify(
			{ method: request.method, url: request.url, headers: request.headers, body },
			pin,
			PLAN_INPUT,
		);
		expect(verdict.ok).toBe(true);
		if (verdict.ok)
			expect(verdict.request).toEqual({
				method: request.method,
				url: request.url,
				headers: request.headers,
				body,
			});
	});

	it("equals the hostile table's valid POST for its pin and draft", async () => {
		const table = siwcHostileTable({ schema: HUB_SCHEMA, canary: CANARY });
		const { sent } = await draftThroughHost({
			effort: table.pin.effort,
			input: table.draft,
			answer: () => ({
				status: 200,
				headers: [],
				body: {
					base64: Buffer.from(
						sse(liveDraftEvents(PLAN_DRAFT, { model: table.pin.model })),
					).toString("base64url"),
				},
			}),
		});
		const [request] = sent as [Sent];
		expect(JSON.parse(request.bytes.toString("utf8"))).toEqual(table.valid.post.body);
		expect(request.headers).toEqual([
			["accept", "application/json"],
			["authorization", "Bearer brokered"],
			["content-type", "application/json"],
		]);
	});

	it("holds only the plan's fields and headers", async () => {
		for (const effort of [undefined, "medium"]) {
			const { sent } = await draftThroughHost({ effort });
			const [request] = sent as [Sent];
			const body = JSON.parse(request.bytes.toString("utf8")) as Record<string, unknown>;
			expect(Object.keys(body).sort()).toEqual(
				[
					"model",
					"instructions",
					"input",
					"text",
					"stream",
					"store",
					...(effort === undefined ? [] : ["reasoning"]),
				].sort(),
			);
			expect(body.input).toEqual([{ role: "user", content: PLAN_INPUT.prompt }]);
			expect(body.instructions).toBe(PLAN_INPUT.system);
			expect(body.text).toEqual({
				format: { type: "json_schema", name: "draft_output", strict: true, schema: HUB_SCHEMA },
			});
			const names = request.headers.map(([name]) => name.toLowerCase());
			for (const name of names)
				expect(name).not.toMatch(
					/^(?:user-agent|x-stainless-.*|openai-organization|openai-project|idempotency-key|x-api-key)$/,
				);
			expect(request.headers.filter(([name]) => name === "authorization")).toEqual([
				["authorization", "Bearer brokered"],
			]);
		}
	});

	it("makes one host fetch per draft, and follows and repeats nothing", async () => {
		const { sent } = await draftThroughHost();
		expect(sent).toHaveLength(1);
		const [request] = sent as [Sent];
		expect(request.method).toBe("POST");
		expect(request.url).toBe("https://api.openai.com/v1/responses");
		expect(new URL(request.url).search).toBe("");
		expect(request.stream).toBe(true);
		for (const [status, headers, expected] of [
			[500, [["content-type", "application/json"]], { code: "TRANSIENT" }],
			[
				429,
				[
					["content-type", "application/json"],
					["retry-after", "2"],
				],
				{ code: "RATE_LIMITED", retryAfterMs: 2_000 },
			],
			[307, [["location", "https://redirect.dytest.example/next"]], { code: "TRANSIENT" }],
		] as const) {
			const answered = await draftThroughHost({
				answer: () => ({
					status,
					headers,
					body: { base64: Buffer.from(JSON.stringify({ error: {} })).toString("base64url") },
				}),
			});
			expect(answered.sent).toHaveLength(1);
			expect(answered.reply).toMatchObject({ isError: true, structuredContent: expected });
		}
	});

	it("refuses OPENAI_CUSTOM_HEADERS and ignores the other OPENAI_ settings", async () => {
		vi.stubEnv("OPENAI_CUSTOM_HEADERS", `x-dytest: ${CANARY}`);
		const refused = await draftThroughHost();
		expect(refused.sent).toHaveLength(0);
		expect(refused.reply).toMatchObject({
			isError: true,
			structuredContent: { code: "INVALID_INPUT" },
		});
		vi.unstubAllEnvs();
		const canaries = [
			"OPENAI_API_KEY",
			"OPENAI_BASE_URL",
			"OPENAI_ORG_ID",
			"OPENAI_PROJECT_ID",
		].map((name) => {
			const value = `${CANARY}${name.toLowerCase()}`;
			vi.stubEnv(name, name === "OPENAI_BASE_URL" ? `https://${value}.example/v1` : value);
			return value;
		});
		const { sent, reply } = await draftThroughHost();
		expect(reply).toMatchObject({ structuredContent: { kind: "draft" } });
		const [request] = sent as [Sent];
		expect(request.url).toBe(PLAN_RESPONSES_URL);
		expect(request.headers).toContainEqual(["authorization", "Bearer brokered"]);
		const text = JSON.stringify(request.headers) + request.url + request.bytes.toString("utf8");
		for (const canary of canaries) expect(text).not.toContain(canary);
	});

	it.each(["extreme", "", 1, "MAX"])(
		"refuses the instance effort %j before any I/O",
		async (effort) => {
			const { sent, reply } = await draftThroughHost({ effort });
			expect(sent).toHaveLength(0);
			expect(reply).toMatchObject({ isError: true, structuredContent: { code: "INVALID_INPUT" } });
		},
	);

	it.each([
		["a system of 100,001 code points", { ...PLAN_INPUT, system: "s".repeat(100_001) }],
		["a prompt of 1,000,001 code points", { ...PLAN_INPUT, prompt: "p".repeat(1_000_001) }],
		["contextIds c4", { ...PLAN_INPUT, contextIds: ["c4"] }],
		["a model with a space", { ...PLAN_INPUT, model: "dytest plan" }],
	])("refuses %s before any I/O", async (_name, input) => {
		const { sent, reply } = await draftThroughHost({ input });
		expect(sent).toHaveLength(0);
		// The MCP layer refuses the arguments before the tool runs; the handler's own check ends
		// INVALID_INPUT.
		expect(reply).toMatchObject({ isError: true });
		expect(JSON.stringify(reply)).toContain("Input validation error");
		expect(aiProviderV1.tools.ai_draft_generate.input.safeParse(input).success).toBe(false);
		const fetch = vi.fn();
		await expect(
			siwcHandlers.generateDraft(input as never, context(fetch as never) as never),
		).rejects.toMatchObject({ result: { code: "INVALID_INPUT" } });
		expect(fetch).not.toHaveBeenCalled();
	});

	it("refuses a body over the inline limit with no host frame, and sends one at it", async () => {
		const sized = (bytes: number) => {
			const base = Buffer.byteLength(JSON.stringify(buildRequest(PLAN_INPUT, {}).body));
			return { ...PLAN_INPUT, prompt: PLAN_INPUT.prompt + "x".repeat(bytes - base) };
		};
		const exact = sized(65_536);
		expect(Buffer.byteLength(JSON.stringify(buildRequest(exact, {}).body))).toBe(65_536);
		const over = sized(65_537);
		const refused = await draftThroughHost({ input: over });
		expect(refused.sent).toHaveLength(0);
		expect(refused.hostFrames).toBe(0);
		expect(refused.reply).toMatchObject({
			isError: true,
			structuredContent: { code: "INVALID_INPUT" },
		});
		const fetch = vi.fn();
		await expect(
			siwcHandlers.generateDraft(over, context(fetch as never) as never),
		).rejects.toMatchObject({ result: { code: "INVALID_INPUT" } });
		expect(fetch).not.toHaveBeenCalled();
		const sent = await draftThroughHost({ input: exact });
		expect(sent.sent).toHaveLength(1);
		expect(sent.sent[0]?.bytes.byteLength).toBe(65_536);
		// Within the limit in UTF-16 code units, over it in bytes.
		const units = JSON.stringify(buildRequest(PLAN_INPUT, {}).body).length;
		const wide = { ...PLAN_INPUT, prompt: PLAN_INPUT.prompt + "é".repeat(65_536 - units) };
		const wideBody = JSON.stringify(buildRequest(wide, {}).body);
		expect(wideBody.length).toBe(65_536);
		expect(Buffer.byteLength(wideBody)).toBeGreaterThan(65_536);
		const wideRefused = await draftThroughHost({ input: wide });
		expect(wideRefused.sent).toHaveLength(0);
		expect(wideRefused.hostFrames).toBe(0);
		expect(wideRefused.reply).toMatchObject({
			isError: true,
			structuredContent: { code: "INVALID_INPUT" },
		});
		const wideFetch = vi.fn();
		await expect(
			siwcHandlers.generateDraft(wide, context(wideFetch as never) as never),
		).rejects.toMatchObject({ result: { code: "INVALID_INPUT" } });
		expect(wideFetch).not.toHaveBeenCalled();
		// With an effort set, the measured body holds its reasoning field.
		const effort = "xhigh";
		const sizedWith = (bytes: number) => {
			const base = Buffer.byteLength(JSON.stringify(buildRequest(PLAN_INPUT, { effort }).body));
			return { ...PLAN_INPUT, prompt: PLAN_INPUT.prompt + "x".repeat(bytes - base) };
		};
		const effortExact = sizedWith(65_536);
		expect(Buffer.byteLength(JSON.stringify(buildRequest(effortExact, { effort }).body))).toBe(
			65_536,
		);
		const effortOver = sizedWith(65_537);
		expect(Buffer.byteLength(JSON.stringify(buildRequest(effortOver, {}).body))).toBeLessThan(
			65_536,
		);
		const effortRefused = await draftThroughHost({ input: effortOver, effort });
		expect(effortRefused.sent).toHaveLength(0);
		expect(effortRefused.hostFrames).toBe(0);
		expect(effortRefused.reply).toMatchObject({
			isError: true,
			structuredContent: { code: "INVALID_INPUT" },
		});
		const effortFetch = vi.fn();
		const instance = { id: PLAN_INSTANCE, config: { effort } };
		await expect(
			siwcHandlers.generateDraft(
				effortOver,
				context(effortFetch as never, undefined, instance) as never,
			),
		).rejects.toMatchObject({ result: { code: "INVALID_INPUT" } });
		expect(effortFetch).not.toHaveBeenCalled();
		const effortSent = await draftThroughHost({ input: effortExact, effort });
		expect(effortSent.sent).toHaveLength(1);
		expect(effortSent.sent[0]?.bytes.byteLength).toBe(65_536);
	});

	it("drops a draft's reference to a context id the request didn't list", async () => {
		const cited = JSON.stringify({ ...PLAN_DRAFT, contextRefs: ["c1", "c2"] });
		const fetch = async () => chunked(sse(liveDraftEvents(cited)), 65_536);
		const outcome = await siwcHandlers.generateDraft(PLAN_INPUT, context(fetch as never) as never);
		expect(outcome).toMatchObject({ kind: "draft" });
		expect((outcome as { output: { contextRefs: unknown } }).output.contextRefs).toEqual(["c1"]);
	});

	it("keeps the draft request's canary in the request body only", async () => {
		const output = recordOutput();
		const progress: unknown[] = [];
		const errors: unknown[] = [];
		let sent: Sent[] = [];
		let reply: unknown;
		try {
			({ sent, reply } = await draftThroughHost({
				answer: () => ({
					status: 500,
					headers: [["content-type", "application/json"]],
					body: { base64: Buffer.from('{"error":{}}').toString("base64url") },
				}),
			}));
			const ctx = {
				...context((async () => {
					throw new HostError("DENIED");
				}) as never),
				progress: async (value: number) => {
					progress.push(value);
				},
			};
			await Promise.resolve(siwcHandlers.generateDraft(PLAN_INPUT, ctx as never)).catch(
				(error: unknown) => {
					errors.push(error, (error as { result?: unknown }).result);
				},
			);
		} finally {
			output.restore();
		}
		expect(sent[0]?.bytes.toString("utf8")).toContain(CANARY);
		expect(
			canaryHits(
				{
					headers: sent.map((request) => request.headers),
					url: sent.map((request) => request.url),
					reply: [reply],
					errors,
					progress,
					output: output.lines,
				},
				[CANARY],
			),
		).toEqual([]);
	});

	describe("host fetch rejections", () => {
		const reject = (reason: unknown) => {
			let calls = 0;
			return {
				fetch: (async () => {
					calls++;
					throw reason;
				}) as never,
				calls: () => calls,
			};
		};
		it.each([
			[new HostError("DENIED"), "TRANSIENT"],
			[new HostError("BAD_REQUEST"), "TRANSIENT"],
			[new HostError("UNSUPPORTED"), "TRANSIENT"],
			[new ProviderHttpError(), "TRANSIENT"],
			[new HostError("TIMEOUT"), "TRANSIENT"],
			[new HostError("TOO_LARGE"), "TRANSIENT"],
		] as const)("%s ends %s after one call", async (reason, code) => {
			const sent = reject(reason);
			await expect(
				siwcHandlers.generateDraft(PLAN_INPUT, context(sent.fetch) as never),
			).rejects.toMatchObject({ result: { code } });
			expect(sent.calls()).toBe(1);
		});

		it("sends nothing after an abort, and ends TRANSIENT after an abort mid-call", async () => {
			const before = new AbortController();
			before.abort();
			const fetch = vi.fn();
			await expect(
				siwcHandlers.generateDraft(PLAN_INPUT, context(fetch as never, before.signal) as never),
			).rejects.toMatchObject({ result: { code: "TRANSIENT" } });
			expect(fetch).not.toHaveBeenCalled();
			const during = new AbortController();
			let calls = 0;
			const pending = (async (_input: unknown, init: RequestInit) => {
				calls++;
				queueMicrotask(() => during.abort());
				return new Promise<Response>((_resolve, rejectFetch) => {
					init.signal?.addEventListener("abort", () => rejectFetch(new HostError("DENIED")));
				});
			}) as never;
			await expect(
				siwcHandlers.generateDraft(PLAN_INPUT, context(pending, during.signal) as never),
			).rejects.toMatchObject({ result: { code: "TRANSIENT" } });
			expect(calls).toBe(1);
		});

		/** A host fetch that never answers and rejects at once when its signal aborts, as stdio does. */
		const rejectingOnAbort = () => {
			let calls = 0;
			const fetch = ((_input: unknown, init: RequestInit) => {
				calls++;
				return new Promise<Response>((_resolve, rejectFetch) => {
					init.signal?.addEventListener("abort", () => rejectFetch(new HostError("DENIED")), {
						once: true,
					});
				});
			}) as never;
			return { fetch, calls: () => calls };
		};

		it("keeps no rejection that the call's own abort caused", async () => {
			const own = rejectingOnAbort();
			const plan = planFetch(context(own.fetch));
			const controller = new AbortController();
			const pending = plan.fetch(PLAN_MODELS_URL, { signal: controller.signal });
			controller.abort();
			await expect(pending).rejects.toBeInstanceOf(HostError);
			expect(plan.rejection()).toBeUndefined();
			const refusing = planFetch(
				context((async () => {
					throw new HostError("DENIED");
				}) as never),
			);
			await expect(
				refusing.fetch(PLAN_MODELS_URL, { signal: new AbortController().signal }),
			).rejects.toBeInstanceOf(HostError);
			expect(refusing.rejection()?.reason).toBeInstanceOf(HostError);
		});

		it.each(["ai_draft_generate", "ai_models_list", "ai_probe"] as const)(
			"ends %s TRANSIENT when the reader's own deadline aborts the pending host fetch",
			async (tool) => {
				vi.useFakeTimers({
					toFake: [
						"setTimeout",
						"clearTimeout",
						"setInterval",
						"clearInterval",
						"Date",
						"performance",
					],
				});
				const sent = rejectingOnAbort();
				const ctx = context(sent.fetch);
				const run =
					tool === "ai_draft_generate"
						? siwcHandlers.generateDraft(PLAN_INPUT, ctx as never)
						: tool === "ai_models_list"
							? siwcHandlers.listModels({}, ctx as never)
							: siwcHandlers.probe({}, ctx as never);
				const end = Promise.resolve(run).then(
					() => "resolved",
					(error: unknown) => error,
				);
				await vi.advanceTimersByTimeAsync(CONSUMER_TIMEOUT_MS);
				expect(await end).toMatchObject({ result: { code: "TRANSIENT" } });
				expect(sent.calls()).toBe(1);
			},
		);
	});

	it("names the hub's plan URLs", () => {
		expect(PLAN_RESPONSES_URL).toBe(SIWC_RESPONSES_URL);
		expect(PLAN_MODELS_URL).toBe(SIWC_MODELS_URL);
	});
});
