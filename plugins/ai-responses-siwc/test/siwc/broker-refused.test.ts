import { ResponsesError } from "@draftyak/ai-responses-api";
import { PluginError } from "@draftyak/sdk/errors";
import { HostError } from "@draftyak/sdk/host";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	brokerRefusal,
	hostRefusal,
	PLAN_REFUSAL_CODES,
	PLAN_REFUSAL_STATUS,
	type PlanRefusalCode,
} from "../../src/siwc/broker-refused.ts";
import {
	failureFacts,
	SIWC_IDENTIFIER,
	SiwcFailure,
	siwcPluginError,
} from "../../src/siwc/failure.ts";
import { siwcHandlers } from "../../src/siwc/handlers.ts";
import { planModelsResponse } from "../../src/siwc/models.ts";
import { planDraftResponse } from "../../src/siwc/stream.ts";
import {
	CANARY,
	canaryHits,
	context,
	mountedPlan,
	PLAN_INPUT,
	recordOutput,
	streamBytes,
} from "./helpers.ts";

afterEach(() => {
	vi.unstubAllGlobals();
});

const H5_HEADERS: [string, string][] = [
	["content-type", "application/json"],
	["x-should-retry", "false"],
];
const h5Body = (code: unknown): string =>
	JSON.stringify({ error: { type: "broker_refused", code } });
const answer = (status: number, headers: [string, string][], text: string): Response =>
	new Response(text, { status, headers });
const EXPECTED: Readonly<Record<PlanRefusalCode, string>> = {
	REAUTH_REQUIRED: "AUTH_REVOKED",
	INVALID_CLIENT: "AUTH_REVOKED",
	PLAN_USAGE_DISABLED: "PERMISSION_DENIED",
	UNAVAILABLE: "TRANSIENT",
};
type Tool = "ai_draft_generate" | "ai_models_list" | "ai_probe";
const TOOLS: readonly Tool[] = ["ai_draft_generate", "ai_models_list", "ai_probe"];

/** The reader's failure for one answer, read as the tool's own route reads it. */
async function readerFailure(tool: Tool, response: Response): Promise<unknown> {
	const send = async (): Promise<Response> => response;
	try {
		if (tool === "ai_draft_generate") await planDraftResponse(send);
		else await planModelsResponse(send);
	} catch (error) {
		return error;
	}
	throw new Error("expected a failure");
}

/** The tool's end for one answer, and the requests it made. */
async function toolEnd(
	tool: Tool,
	make: () => Response,
): Promise<{ readonly error: unknown; readonly calls: number }> {
	let calls = 0;
	const fetch = async (): Promise<Response> => {
		calls++;
		return make();
	};
	const ctx = context(fetch as never);
	try {
		if (tool === "ai_draft_generate") await siwcHandlers.generateDraft(PLAN_INPUT, ctx as never);
		else if (tool === "ai_models_list") await siwcHandlers.listModels({}, ctx as never);
		else await siwcHandlers.probe({}, ctx as never);
	} catch (error) {
		return { error, calls };
	}
	throw new Error("expected the tool to fail");
}

const codeOf = (error: unknown): unknown => (error as PluginError).result?.code;

describe("the hub's inline refusal", () => {
	for (const code of PLAN_REFUSAL_CODES) {
		const status = PLAN_REFUSAL_STATUS[code];
		it.each(TOOLS)(`${code} with ${status} through %s`, async (tool) => {
			const failure = await readerFailure(tool, answer(status, H5_HEADERS, h5Body(code)));
			expect(failure).toBeInstanceOf(SiwcFailure);
			expect(failure).toMatchObject({
				source: "broker",
				code,
				facts: { status, shape: "error-object" },
			});
			const end = await toolEnd(tool, () => answer(status, H5_HEADERS, h5Body(code)));
			expect(end.calls).toBe(1);
			expect(end.error).toBeInstanceOf(PluginError);
			expect(codeOf(end.error)).toBe(EXPECTED[code]);
			expect((end.error as PluginError).result).not.toHaveProperty("detail");
		});
	}

	// The acceptance names broker_refused; any other code that isn't a session code is unknown.
	const unknown = [
		"DYTEST_UNKNOWN",
		"USAGE_LIMIT",
		"STREAM_FAILED",
		"PORT_IN_USE",
		"BROKER_REFUSED",
		"broker_refused",
		"reauth_required",
	];
	it.each(unknown.flatMap((code) => [401, 403, 503].map((status) => [code, status] as const)))(
		"%s with %i is BROKER_REFUSED",
		async (code, status) => {
			expect(brokerRefusal(status, new Headers(H5_HEADERS), h5Body(code))).toMatchObject({
				source: "broker",
				code: "BROKER_REFUSED",
				facts: { status },
			});
			for (const tool of TOOLS) {
				const end = await toolEnd(tool, () => answer(status, H5_HEADERS, h5Body(code)));
				expect(end.calls).toBe(1);
				expect(codeOf(end.error)).toBe("INVALID_INPUT");
			}
		},
	);

	// The code is never kept, so its shape doesn't matter.
	it.each([
		["an empty code", ""],
		["a code with a space", "broker refused"],
		["a code of 81 characters", "A".repeat(81)],
	])("%s in the exact form is BROKER_REFUSED", async (_name, code) => {
		for (const status of [401, 403, 503]) {
			const failure = brokerRefusal(status, new Headers(H5_HEADERS), h5Body(code));
			expect(failure).toMatchObject({ source: "broker", code: "BROKER_REFUSED" });
			expect(failure?.facts).toEqual({ status, shape: "error-object" });
			for (const tool of TOOLS) {
				const end = await toolEnd(tool, () => answer(status, H5_HEADERS, h5Body(code)));
				expect(end.calls).toBe(1);
				expect(codeOf(end.error)).toBe("INVALID_INPUT");
			}
		}
	});

	it.each([
		["REAUTH_REQUIRED", 403],
		["REAUTH_REQUIRED", 503],
		["UNAVAILABLE", 401],
		["UNAVAILABLE", 403],
		["PLAN_USAGE_DISABLED", 401],
		["PLAN_USAGE_DISABLED", 503],
		["INVALID_CLIENT", 401],
		["INVALID_CLIENT", 503],
	] as const)("%s with %i is BROKER_REFUSED", async (code, status) => {
		expect(brokerRefusal(status, new Headers(H5_HEADERS), h5Body(code))).toMatchObject({
			source: "broker",
			code: "BROKER_REFUSED",
		});
		const end = await toolEnd("ai_draft_generate", () => answer(status, H5_HEADERS, h5Body(code)));
		expect(codeOf(end.error)).toBe("INVALID_INPUT");
	});
});

describe("answers that aren't the hub's refusal", () => {
	const ordinary = async (status: number, headers: [string, string][], text: string) => {
		expect(brokerRefusal(status, new Headers(headers), text)).toBeUndefined();
		for (const tool of TOOLS) {
			const failure = await readerFailure(tool, answer(status, headers, text));
			if (status >= 200 && status < 300) {
				expect(failure).not.toBeInstanceOf(SiwcFailure);
				continue;
			}
			expect(failure).toBeInstanceOf(SiwcFailure);
			expect(failure).toMatchObject({ source: "http", code: null, facts: { status } });
		}
	};

	it.each([
		["no x-should-retry", [["content-type", "application/json"]]],
		[
			"x-should-retry true",
			[
				["content-type", "application/json"],
				["x-should-retry", "true"],
			],
		],
		[
			"x-should-retry FALSE",
			[
				["content-type", "application/json"],
				["x-should-retry", "FALSE"],
			],
		],
		[
			"text/plain",
			[
				["content-type", "text/plain"],
				["x-should-retry", "false"],
			],
		],
		[
			"a charset",
			[
				["content-type", "application/json; charset=utf-8"],
				["x-should-retry", "false"],
			],
		],
		["no content-type", [["x-should-retry", "false"]]],
		["an extra header", [...H5_HEADERS, ["retry-after", "1"]]],
	] as [string, [string, string][]][])(
		"the same body with %s is an ordinary error answer",
		async (_name, headers) => {
			for (const code of PLAN_REFUSAL_CODES)
				await ordinary(PLAN_REFUSAL_STATUS[code], headers, h5Body(code));
		},
	);

	const bodies: readonly [string, string][] = [
		[
			"type Broker_Refused",
			JSON.stringify({ error: { type: "Broker_Refused", code: "UNAVAILABLE" } }),
		],
		[
			"type with a space",
			JSON.stringify({ error: { type: " broker_refused", code: "UNAVAILABLE" } }),
		],
		[
			"type broker-refused",
			JSON.stringify({ error: { type: "broker-refused", code: "UNAVAILABLE" } }),
		],
		["error as a string", JSON.stringify({ error: "broker_refused" })],
		["error as an array", JSON.stringify({ error: ["broker_refused", "UNAVAILABLE"] })],
		["a numeric code", h5Body(7)],
		["a null code", h5Body(null)],
		["a code in an array", h5Body(["REAUTH_REQUIRED"])],
		["a code that is an object", h5Body({})],
		["no code", JSON.stringify({ error: { type: "broker_refused" } })],
		[
			"a message",
			JSON.stringify({ error: { type: "broker_refused", code: "UNAVAILABLE", message: "m" } }),
		],
		[
			"another member beside error",
			JSON.stringify({ error: { type: "broker_refused", code: "UNAVAILABLE" }, detail: "d" }),
		],
		[
			"other spacing",
			JSON.stringify({ error: { type: "broker_refused", code: "UNAVAILABLE" } }, null, 1),
		],
		["another order", JSON.stringify({ error: { code: "UNAVAILABLE", type: "broker_refused" } })],
		["text that isn't JSON", "broker_refused UNAVAILABLE"],
		[
			"a top-level array",
			JSON.stringify([{ error: { type: "broker_refused", code: "UNAVAILABLE" } }]),
		],
		[
			"a duplicate key",
			'{"error":{"type":"broker_refused","code":"UNAVAILABLE","code":"UNAVAILABLE"}}',
		],
	];
	it.each(bodies)("%s is an ordinary error answer", async (_name, text) => {
		for (const status of [401, 403, 503]) await ordinary(status, H5_HEADERS, text);
	});

	it("a 200 status is no broker refusal", async () => {
		expect(brokerRefusal(200, new Headers(H5_HEADERS), h5Body("UNAVAILABLE"))).toBeUndefined();
	});

	it.each([400, 429, 500, 502])(
		"the exact refusal with %i is an ordinary error answer",
		async (status) => {
			for (const code of PLAN_REFUSAL_CODES) await ordinary(status, H5_HEADERS, h5Body(code));
		},
	);

	it("keeps an answer's message canary out of the failure, logs, progress and the result", async () => {
		const output = recordOutput();
		const progress: unknown[] = [];
		const text = JSON.stringify({
			error: { type: "broker_refused", code: "UNAVAILABLE", message: CANARY },
		});
		const failures: unknown[] = [];
		const results: unknown[] = [];
		try {
			for (const tool of TOOLS)
				failures.push(await readerFailure(tool, answer(503, H5_HEADERS, text)));
			const ctx = {
				...context((async () => answer(503, H5_HEADERS, text)) as never),
				progress: async (value: number) => {
					progress.push(value);
				},
			};
			try {
				await siwcHandlers.generateDraft(PLAN_INPUT, ctx as never);
			} catch (error) {
				results.push(error, (error as PluginError).result);
			}
		} finally {
			output.restore();
		}
		expect(failures.every((failure) => failure instanceof SiwcFailure)).toBe(true);
		expect(
			canaryHits(
				{
					failures: failures.map((failure) => [
						(failure as Error).message,
						JSON.stringify(failure),
					]),
					output: output.lines,
					progress,
					results,
				},
				[CANARY],
			),
		).toEqual([]);
	});

	// Through the SDK's host fetch, inline and as host/stream.chunk frames. Without x-should-retry
	// the same status maps as an ordinary answer, to another code for all but REAUTH_REQUIRED.
	it.each([
		["REAUTH_REQUIRED", 401, "AUTH_REVOKED", "AUTH_REVOKED"],
		["INVALID_CLIENT", 403, "AUTH_REVOKED", "PERMISSION_DENIED"],
		["DYTEST_UNKNOWN", 503, "INVALID_INPUT", "TRANSIENT"],
	] as const)(
		"maps %s with %i through the host channel, inline or streamed, to %s",
		async (code, status, refused, ordinary) => {
			const bytes = new TextEncoder().encode(h5Body(code));
			for (const [headers, expected] of [
				[H5_HEADERS, refused],
				[[["content-type", "application/json"]], ordinary],
			] as [[string, string][], string][]) {
				const ends: unknown[] = [];
				for (const mode of ["inline", "stream"] as const) {
					for (const tool of TOOLS) {
						await mountedPlan(
							(_method, _params) =>
								mode === "inline"
									? {
											status,
											headers,
											body: { base64: Buffer.from(bytes).toString("base64url") },
										}
									: { status, headers, streamId: `stream-${tool}` },
							async ({ ask, host }) => {
								const reply = ask("tools/call", {
									name: tool,
									arguments: tool === "ai_draft_generate" ? PLAN_INPUT : {},
								});
								if (mode === "stream") {
									await new Promise((resolve) => setTimeout(resolve, 20));
									streamBytes(host, `stream-${tool}`, bytes);
								}
								ends.push((await reply).result?.structuredContent);
							},
						);
					}
				}
				expect(ends).toEqual(Array.from({ length: 6 }, () => ({ code: expected })));
			}
		},
	);
});

describe("host refusals", () => {
	const rejecting = (reason: unknown) => {
		let calls = 0;
		const fetch = async (): Promise<Response> => {
			calls++;
			throw reason;
		};
		return { fetch, calls: () => calls };
	};

	// The hub's error is the same for a refusal and an outage on its side, so neither is final.
	it.each(["DENIED", "BAD_REQUEST", "UNSUPPORTED", "TIMEOUT", "TOO_LARGE"] as const)(
		"HostError %s gives STREAM_INTERRUPTED and TRANSIENT after one request",
		async (code) => {
			const signal = new AbortController().signal;
			expect(hostRefusal(new HostError(code), signal)).toMatchObject({
				source: "host",
				code: "STREAM_INTERRUPTED",
			});
			for (const tool of TOOLS) {
				const sent = rejecting(new HostError(code));
				const ctx = context(sent.fetch as never);
				const run =
					tool === "ai_draft_generate"
						? siwcHandlers.generateDraft(PLAN_INPUT, ctx as never)
						: tool === "ai_models_list"
							? siwcHandlers.listModels({}, ctx as never)
							: siwcHandlers.probe({}, ctx as never);
				await expect(run).rejects.toMatchObject({ result: { code: "TRANSIENT" } });
				expect(sent.calls()).toBe(1);
			}
		},
	);

	it("a non-host error gives STREAM_INTERRUPTED, and a caller abort ABORTED", async () => {
		const live = new AbortController();
		expect(hostRefusal(new Error("hub refusal"), live.signal)).toMatchObject({
			source: "host",
			code: "STREAM_INTERRUPTED",
		});
		const caller = new AbortController();
		caller.abort();
		const aborted = hostRefusal(new HostError("DENIED"), caller.signal);
		expect(aborted).toBeInstanceOf(ResponsesError);
		expect((aborted as ResponsesError).code).toBe("ABORTED");
		for (const tool of TOOLS) {
			const sent = rejecting(new TypeError("ProviderHttpError stand-in"));
			const ctx = context(sent.fetch as never);
			const run =
				tool === "ai_draft_generate"
					? siwcHandlers.generateDraft(PLAN_INPUT, ctx as never)
					: tool === "ai_models_list"
						? siwcHandlers.listModels({}, ctx as never)
						: siwcHandlers.probe({}, ctx as never);
			await expect(run).rejects.toMatchObject({ result: { code: "TRANSIENT" } });
			expect(sent.calls()).toBe(1);
		}
	});
});

describe("an error answer's retry-after", () => {
	const now = Date.UTC(2026, 0, 1);
	const limited = (hint: string): Response =>
		answer(
			429,
			[
				["content-type", "application/json"],
				["retry-after", hint],
			],
			"{}",
		);
	const atNow = async (check: () => Promise<void>): Promise<void> => {
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			await check();
		} finally {
			clock.mockRestore();
		}
	};

	it.each([
		["0", 0],
		["2", 2_000],
		["Thu, 01 Jan 2026 00:00:10 GMT", 10_000],
		["Wed, 31 Dec 2025 23:59:50 GMT", 0],
	] as const)("reads %s as %i ms against the clock", (hint, retryAfterMs) =>
		atNow(async () => {
			expect(failureFacts(429, new Headers({ "retry-after": hint }), undefined)).toMatchObject({
				retryAfterMs,
			});
			for (const tool of TOOLS) {
				expect(await readerFailure(tool, limited(hint))).toMatchObject({
					source: "http",
					facts: { status: 429, retryAfterMs },
				});
				const end = await toolEnd(tool, () => limited(hint));
				expect((end.error as PluginError).result).toEqual({ code: "RATE_LIMITED", retryAfterMs });
			}
		}),
	);

	it.each([
		["the wrong weekday", "Fri, 01 Jan 2026 00:00:10 GMT"],
		["a day the month lacks", "Sat, 31 Feb 2026 00:00:10 GMT"],
		["day 32", "Thu, 32 Jan 2026 00:00:10 GMT"],
		["another zone", "Thu, 01 Jan 2026 00:00:10 UTC"],
		["a lower-case weekday", "thu, 01 Jan 2026 00:00:10 GMT"],
		["an ISO date", "2026-01-01T00:00:10Z"],
		["a fraction", "1.5"],
		["a sign", "+2"],
	])("keeps no hint from %s", (_name, hint) =>
		atNow(async () => {
			expect(failureFacts(429, new Headers({ "retry-after": hint }), undefined)).not.toHaveProperty(
				"retryAfterMs",
			);
			for (const tool of TOOLS) {
				const end = await toolEnd(tool, () => limited(hint));
				expect((end.error as PluginError).result).toEqual({ code: "RATE_LIMITED" });
			}
		}),
	);
});

describe("the provisional error table", () => {
	it("pins the session codes and their statuses", () => {
		expect(PLAN_REFUSAL_CODES).toEqual([
			"REAUTH_REQUIRED",
			"INVALID_CLIENT",
			"PLAN_USAGE_DISABLED",
			"UNAVAILABLE",
		]);
		expect(PLAN_REFUSAL_STATUS).toEqual({
			REAUTH_REQUIRED: 401,
			INVALID_CLIENT: 403,
			PLAN_USAGE_DISABLED: 403,
			UNAVAILABLE: 503,
		});
	});

	it.each([
		["broker", "REAUTH_REQUIRED", "AUTH_REVOKED"],
		["broker", "INVALID_CLIENT", "AUTH_REVOKED"],
		["broker", "PLAN_USAGE_DISABLED", "PERMISSION_DENIED"],
		["broker", "UNAVAILABLE", "TRANSIENT"],
		["broker", "BROKER_REFUSED", "INVALID_INPUT"],
		["host", "BROKER_REFUSED", "TRANSIENT"],
		["host", "STREAM_INTERRUPTED", "TRANSIENT"],
		["event", null, "TRANSIENT"],
		["stream", "STREAM_INTERRUPTED", "TRANSIENT"],
	] as const)("%s %s gives %s", (source, code, expected) => {
		const result = siwcPluginError(new SiwcFailure(source, code, { status: 401 })).result;
		expect(result).toEqual({ code: expected });
	});

	it.each([
		[400, undefined, undefined, "TRANSIENT"],
		[401, undefined, undefined, "AUTH_REVOKED"],
		[403, undefined, undefined, "PERMISSION_DENIED"],
		[429, undefined, 2_000, "RATE_LIMITED"],
		[500, undefined, undefined, "TRANSIENT"],
		[400, "insufficient_quota", undefined, "QUOTA_EXCEEDED"],
		[400, "invalid_api_key", undefined, "AUTH_REVOKED"],
		[400, "permission_denied", undefined, "PERMISSION_DENIED"],
		[400, "rate_limit_exceeded", undefined, "RATE_LIMITED"],
	] as const)(
		"http %i %s maps as normalizeError does",
		(status, apiCode, retryAfterMs, expected) => {
			const result = siwcPluginError(
				new SiwcFailure("http", null, {
					status,
					shape: "error-object",
					...(apiCode === undefined ? {} : { apiCode }),
					...(retryAfterMs === undefined ? {} : { retryAfterMs }),
				}),
			).result;
			expect(result).toEqual({
				code: expected,
				...(retryAfterMs === undefined ? {} : { retryAfterMs }),
			});
		},
	);

	it.each([
		["http", 404, undefined],
		["http", 404, "dytest_code"],
		["http", 404, "model_not_found"],
		["http", 403, "model_not_found"],
		["http", 400, "model_not_found"],
		["event", 200, "model_not_found"],
	] as const)(
		"%s %i %s gives INVALID_INPUT: the plan lacks the model",
		(source, status, apiCode) => {
			const failure = new SiwcFailure(source, null, {
				status,
				...(apiCode === undefined ? {} : { apiCode }),
			});
			expect(siwcPluginError(failure).result).toEqual({ code: "INVALID_INPUT" });
		},
	);

	it("passes a PluginError through and keeps carried codes", () => {
		const invalid = new PluginError("INVALID_INPUT");
		expect(siwcPluginError(invalid)).toBe(invalid);
		expect(siwcPluginError({ code: "RATE_LIMITED", retryAfterMs: 5 }).result).toEqual({
			code: "RATE_LIMITED",
			retryAfterMs: 5,
		});
		expect(siwcPluginError({ result: { code: "QUOTA_EXCEEDED" } }).result).toEqual({
			code: "QUOTA_EXCEEDED",
		});
		expect(siwcPluginError({ error: { code: "AUTH_REVOKED" } }).result).toEqual({
			code: "AUTH_REVOKED",
		});
		expect(siwcPluginError(new ResponsesError("RATE_LIMITED", 2_000)).result).toEqual({
			code: "RATE_LIMITED",
			retryAfterMs: 2_000,
		});
		expect(siwcPluginError(new ResponsesError("ABORTED")).result).toEqual({ code: "TRANSIENT" });
		for (const other of [new Error(CANARY), CANARY, null, undefined, 7, { code: "nope" }])
			expect(siwcPluginError(other).result).toEqual({ code: "TRANSIENT" });
	});

	it("keeps only identifier-shaped upstream strings", () => {
		expect(SIWC_IDENTIFIER.source).toBe("^[A-Za-z0-9_.[\\]-]{1,80}$");
		const kept = (value: string): unknown =>
			new SiwcFailure("event", null, { apiCode: value }).facts.apiCode;
		expect(kept("a".repeat(80))).toBe("a".repeat(80));
		expect(kept("a".repeat(81))).toBeUndefined();
		expect(kept("has space")).toBeUndefined();
		expect(kept("[0]")).toBe("[0]");
		expect(kept("bad,punctuation")).toBeUndefined();
		const param = (value: string): unknown =>
			new SiwcFailure("event", null, { param: value }).facts.param;
		expect(param("p".repeat(80))).toBe("p".repeat(80));
		expect(param("p".repeat(81))).toBeUndefined();
		expect(param(`${CANARY} input`)).toBeUndefined();
		expect(param("input[0]")).toBe("input[0]");
	});

	it.each(["broker", "host", "http", "event", "stream"] as const)(
		"names only the source in a %s failure's message",
		(source) => {
			const failure = new SiwcFailure(source, null, {
				status: 500,
				apiCode: "dytest_code",
				param: "model",
			});
			expect(failure.message).toBe(`siwc: ${source}`);
		},
	);
});
