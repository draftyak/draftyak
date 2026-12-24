import { manualClock } from "@draftyak/fakes/faults";
import { createResponsesApiFake } from "@draftyak/fakes/responses-api";
import { PluginErrorCode } from "@draftyak/protocol/errors";
import { PluginError } from "@draftyak/sdk/errors";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PLAN_REFUSAL_STATUS } from "../../src/siwc/broker-refused.ts";
import { PLAN_ERRORS, type PlanChoice, planChoice, planError } from "../../src/siwc/errors.ts";
import { SiwcFailure } from "../../src/siwc/failure.ts";
import { siwcHandlers } from "../../src/siwc/handlers.ts";
import { chunked, context, PLAN_INPUT, sse } from "./helpers.ts";
import {
	createSiwcAuthFake,
	HUB_SCHEMA,
	RESPONSES_SIWC_ERRORS,
	type ResponsesSiwcErrorCode,
	type ResponsesSiwcFake,
	SIWC_AUTH_PLAN_SCOPE,
	SIWC_AUTH_SCOPES,
	withSiwc,
} from "./reserved-modules.ts";

afterEach(() => {
	vi.unstubAllGlobals();
});

type Tool = "ai_draft_generate" | "ai_models_list" | "ai_probe";
type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
interface End {
	readonly result: unknown;
	readonly choice: PlanChoice | null;
}
const TOOLS: readonly Tool[] = ["ai_draft_generate", "ai_models_list", "ai_probe"];
const LISTS: readonly Tool[] = ["ai_models_list", "ai_probe"];
const HOST_ID = "urn:uuid:5f0c6f9e-1d2b-4c3a-8e4f-0a1b2c3d4e5f";

// Each documented error, the code its tool call ends with and what that leaves to the owner.
const DOCUMENTED: readonly (readonly [ResponsesSiwcErrorCode, PluginErrorCode, PlanChoice])[] = [
	["subscription_sharing_usage_limit_exceeded", "QUOTA_EXCEEDED", "manage-usage"],
	["subscription_sharing_usage_unavailable", "TRANSIENT", "wait"],
	["subscription_sharing_user_unavailable", "TRANSIENT", "wait"],
	["subscription_sharing_user_not_eligible", "PERMISSION_DENIED", "use-api-key"],
	["subscription_sharing_unsupported_capability", "UNSUPPORTED", "use-api-key"],
	["subscription_sharing_route_not_supported", "UNSUPPORTED", "use-api-key"],
	["subscription_sharing_invalid_user", "AUTH_REVOKED", "sign-in"],
	["chatpass_v2_scope_not_authorized", "PERMISSION_DENIED", "use-api-key"],
	["chatpass_v2_invalid_authorization_context", "PERMISSION_DENIED", "use-api-key"],
];

/** The plan route's fake, reached with a bearer its sign-in fake issued for these scopes. */
function route(scopes: readonly string[] = SIWC_AUTH_SCOPES): {
	readonly api: ResponsesSiwcFake;
	readonly fetch: Fetch;
} {
	const clock = manualClock(Date.UTC(2026, 11, 24));
	const auth = createSiwcAuthFake({ clock });
	const api = withSiwc(createResponsesApiFake({ clock }), auth, { schema: HUB_SCHEMA });
	const { accessToken } = auth.issueTokens(auth.registerClient({ hostId: HOST_ID }), scopes);
	const fetch: Fetch = (input, init) => {
		const headers = new Headers(init?.headers);
		headers.set("authorization", `Bearer ${accessToken}`);
		return api.fetch(input, { ...init, headers });
	};
	return { api, fetch };
}

/** How one tool call ends: the whole error result the hub gets, and the choice read from it. */
async function end(tool: Tool, fetch: Fetch): Promise<End> {
	const ctx = context(fetch as never) as never;
	const run =
		tool === "ai_draft_generate"
			? siwcHandlers.generateDraft(PLAN_INPUT, ctx)
			: tool === "ai_models_list"
				? siwcHandlers.listModels({}, ctx)
				: siwcHandlers.probe({}, ctx);
	const error: unknown = await Promise.resolve(run).then(
		() => new Error("expected the tool to fail"),
		(reason: unknown) => reason,
	);
	if (!(error instanceof PluginError)) throw error;
	return { result: error.result, choice: planChoice(error.result.code) };
}

const answering =
	(status: number, headers: Record<string, string>, body: unknown): Fetch =>
	async () =>
		new Response(JSON.stringify(body), { status, headers });

describe("the plan's documented errors", () => {
	it("holds exactly the documented codes, frozen", () => {
		expect(PLAN_ERRORS).toEqual(Object.fromEntries(DOCUMENTED.map(([code, end]) => [code, end])));
		expect(Object.keys(PLAN_ERRORS).sort()).toEqual(Object.keys(RESPONSES_SIWC_ERRORS).sort());
		expect(Object.isFrozen(PLAN_ERRORS)).toBe(true);
	});

	it.each(DOCUMENTED)("%s as a status ends every tool %s, with %s", async (code, ends, choice) => {
		const { api, fetch } = route();
		api.enqueue({ kind: "error", code, form: "http" });
		api.enqueueModels({ kind: "error", code, times: 2 });
		for (const tool of TOOLS)
			expect(await end(tool, fetch)).toEqual({ result: { code: ends }, choice });
		expect(api.siwcRequests().map(({ route, status }) => [route, status])).toEqual([
			["responses", RESPONSES_SIWC_ERRORS[code]],
			["models", RESPONSES_SIWC_ERRORS[code]],
			["models", RESPONSES_SIWC_ERRORS[code]],
		]);
	});

	it.each(DOCUMENTED)("%s inside a stream ends a draft %s, with %s", async (code, ends, choice) => {
		const { api, fetch } = route();
		const forms = [
			{ event: "response.failed", after: "metadata" },
			{ event: "response.failed", after: "deltas" },
			{ event: "error", after: "metadata" },
		] as const;
		for (const form of forms) {
			api.enqueue({ kind: "error", code, form: "stream", ...form });
			expect(await end("ai_draft_generate", fetch)).toEqual({ result: { code: ends }, choice });
		}
		expect(api.siwcRequests().map(({ status }) => status)).toEqual([200, 200, 200]);
	});

	it("keeps the limit's retry hint, and nothing else the answer said", async () => {
		const code = "subscription_sharing_usage_limit_exceeded";
		const limited = answering(
			429,
			{ "content-type": "application/json", "retry-after": "30" },
			{ error: { message: "DYTEST text", type: "DYTEST_type", param: "DYTEST_param", code } },
		);
		for (const tool of TOOLS)
			expect(await end(tool, limited)).toEqual({
				result: { code: "QUOTA_EXCEEDED", retryAfterMs: 30_000 },
				choice: "manage-usage",
			});
	});

	it("offers an API key when the grant lacks the plan scope", async () => {
		const { api, fetch } = route(
			SIWC_AUTH_SCOPES.filter((scope) => scope !== SIWC_AUTH_PLAN_SCOPE),
		);
		for (const tool of TOOLS)
			expect(await end(tool, fetch)).toEqual({
				result: { code: "PERMISSION_DENIED" },
				choice: "use-api-key",
			});
		expect(api.siwcRequests().map(({ reason }) => reason)).toEqual(["scope", "scope", "scope"]);
	});

	it.each(["constructor", "__proto__", "toString", "DYTEST_new_code"])(
		"leaves the undocumented code %s to its status",
		async (apiCode) => {
			const failed = (source: "http" | "event", status?: number) =>
				planError(new SiwcFailure(source, null, { apiCode, status })).result;
			expect(failed("http", 403)).toEqual({ code: "PERMISSION_DENIED" });
			expect(failed("http", 503)).toEqual({ code: "TRANSIENT" });
			expect(failed("event")).toEqual({ code: "TRANSIENT" });
		},
	);

	it("reads a documented code only from the API's own answers", () => {
		const apiCode = "subscription_sharing_usage_limit_exceeded";
		for (const [source, code] of [
			["broker", "UNAVAILABLE"],
			["host", "STREAM_INTERRUPTED"],
			["stream", "STREAM_INTERRUPTED"],
		] as const)
			expect(planError(new SiwcFailure(source, code, { apiCode })).result).toEqual({
				code: "TRANSIENT",
			});
	});
});

describe("the hub's credential refusals", () => {
	const refusal = (status: number, code: string): Fetch =>
		answering(
			status,
			{ "content-type": "application/json", "x-should-retry": "false" },
			{ error: { type: "broker_refused", code } },
		);

	it.each([
		["REAUTH_REQUIRED", "AUTH_REVOKED", "sign-in"],
		["INVALID_CLIENT", "AUTH_REVOKED", "sign-in"],
		["PLAN_USAGE_DISABLED", "PERMISSION_DENIED", "use-api-key"],
		["UNAVAILABLE", "TRANSIENT", "wait"],
	] as const)("%s ends every tool %s, with %s", async (code, ends, choice) => {
		for (const tool of TOOLS)
			expect(await end(tool, refusal(PLAN_REFUSAL_STATUS[code], code))).toEqual({
				result: { code: ends },
				choice,
			});
	});

	it("offers nothing for any other refusal of the hub's", async () => {
		for (const tool of TOOLS)
			expect(await end(tool, refusal(403, "DYTEST_UNKNOWN"))).toEqual({
				result: { code: "INVALID_INPUT" },
				choice: null,
			});
	});
});

describe("the owner's choice", () => {
	it.each([
		[401, "AUTH_REVOKED", "sign-in"],
		[403, "PERMISSION_DENIED", "use-api-key"],
		[503, "TRANSIENT", "wait"],
	] as const)(
		"follows a direct admission refusal's %i: %s, with %s",
		async (status, code, choice) => {
			const { api, fetch } = route();
			api.enqueue({ kind: "admission", status });
			api.enqueueModels({ kind: "admission", status, times: LISTS.length });
			for (const tool of TOOLS)
				expect(await end(tool, fetch)).toEqual({ result: { code }, choice });
		},
	);

	it("is no wait for a model the plan doesn't have, and stays one for any other 400", async () => {
		const json = { "content-type": "application/json" };
		const error = (code: string | null) => ({
			error: { message: "DYTEST text", type: "invalid_request_error", param: "model", code },
		});
		const missing: readonly Fetch[] = [
			...[400, 403, 404].map((status) => answering(status, json, error("model_not_found"))),
			answering(404, json, error(null)),
			answering(404, json, { detail: "DYTEST text" }),
			async () => chunked(sse([{ type: "error", ...error("model_not_found") }]), 65_536),
		];
		for (const fetch of missing)
			expect(await end("ai_draft_generate", fetch)).toEqual({
				result: { code: "INVALID_INPUT" },
				choice: null,
			});
		for (const body of [error(null), error("context_length_exceeded"), { detail: "DYTEST text" }])
			expect(await end("ai_draft_generate", answering(400, json, body))).toEqual({
				result: { code: "TRANSIENT" },
				choice: "wait",
			});
	});

	it("is read from the code alone, and none is offered where none would help", () => {
		expect(
			Object.fromEntries(PluginErrorCode.options.map((code) => [code, planChoice(code)])),
		).toEqual({
			AUTH_EXPIRED: "sign-in",
			AUTH_REVOKED: "sign-in",
			RATE_LIMITED: "wait",
			QUOTA_EXCEEDED: "manage-usage",
			CURSOR_EXPIRED: null,
			NOT_FOUND: null,
			PERMISSION_DENIED: "use-api-key",
			TRANSIENT: "wait",
			INVALID_INPUT: null,
			UNSUPPORTED: "use-api-key",
			SEND_REJECTED: null,
			SEND_UNCERTAIN: null,
		});
		for (const code of ["constructor", "__proto__", "toString"])
			expect(planChoice(code as PluginErrorCode)).toBeNull();
	});
});
