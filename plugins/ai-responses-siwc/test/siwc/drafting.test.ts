import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HOST_MAX_ACTIVE_REQUESTS } from "@draftyak/protocol/host-channel";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	assertLoopbackGuard,
	echoBodyAnswer,
	echoHeaderAnswer,
	forgedRefusalAnswer,
	liveAnswers,
	liveListAnswer,
	type PlanBrokerHarness,
	type PlanOutage,
	planBrokerHarness,
	REDIRECT_LOCATION,
	redirectAnswer,
	resetAnswer,
	type ScriptAnswer,
	type UpstreamRequest,
} from "./harness.ts";
import {
	CANARY,
	canaryHits,
	liveDraftEvents,
	liveModels,
	type MountedReply,
	PLAN_DRAFT,
	PLAN_INPUT,
	PLAN_INSTANCE,
	PLAN_PIN,
	processSurfaces,
	recordOutput,
	sse,
} from "./helpers.ts";
import {
	HUB_SCHEMA,
	RESPONSES_SIWC_FIELDS,
	type ResponsesSiwcStep,
	type SiwcOperation,
	siwcDraftBody,
	siwcHostileTable,
} from "./reserved-modules.ts";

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

const ENDED = "request: ended after verification";
const BEFORE = "request: refused before verification";
const SPENT = "request: the call's one request is spent";
const table = siwcHostileTable({ schema: HUB_SCHEMA, canary: CANARY });
const harnesses: PlanBrokerHarness[] = [];

beforeAll(() => {
	assertLoopbackGuard();
});
afterAll(async () => {
	for (const harness of harnesses.splice(0)) await harness.close();
});

async function harnessOf(
	answers: ScriptAnswer = liveAnswers,
	outage?: PlanOutage,
): Promise<PlanBrokerHarness> {
	const harness = await planBrokerHarness({
		upstream: { kind: "script", answers },
		...(outage === undefined ? {} : { outage }),
	});
	harnesses.push(harness);
	return harness;
}

async function fakeHarnessOf(...steps: readonly ResponsesSiwcStep[]): Promise<PlanBrokerHarness> {
	const harness = await planBrokerHarness({ upstream: { kind: "fake", steps } });
	harnesses.push(harness);
	return harness;
}

type Tool = "ai_describe" | "ai_models_list" | "ai_probe" | "ai_draft_generate";
const argumentsOf = (tool: Tool, model?: string): Record<string, unknown> =>
	tool === "ai_draft_generate" ? { ...PLAN_INPUT } : tool === "ai_probe" && model ? { model } : {};

/** One tool call through the mounted plugin, inside a hub call to the plan instance. */
async function run(
	harness: PlanBrokerHarness,
	tool: Tool,
	options: { model?: string; progressToken?: string } = {},
): Promise<{ reply: MountedReply; reads: number }> {
	const before = harness.vaultReads();
	let reply: MountedReply = {};
	await harness.mount(async ({ ask }) => {
		reply = await harness.call(tool as SiwcOperation, () =>
			ask("tools/call", {
				name: tool,
				arguments: argumentsOf(tool, options.model),
				...(options.progressToken ? { _meta: { progressToken: options.progressToken } } : {}),
			}),
		);
	});
	return { reply, reads: harness.vaultReads() - before };
}

// The connection header is the hub's own choice, so no pin holds it.
const lowerRows = (request: UpstreamRequest): [string, string][] =>
	request.headers
		.map(([name, value]) => [name.toLowerCase(), value] as [string, string])
		.filter(([name]) => name !== "connection")
		.sort();
const sentBodies = (harness: PlanBrokerHarness): Buffer[] =>
	harness.frames
		.filter((frame) => frame.direction === "from-plugin" && frame.channel === "host")
		.map(
			(frame) => (frame.value as { params?: { body?: { base64?: string } } }).params?.body?.base64,
		)
		.filter((value): value is string => typeof value === "string")
		.map((value) => Buffer.from(value, "base64url"));

describe("the plan route through the hub", () => {
	it("drafts through the plugin, the host fetch, the plan guard and TLS", async () => {
		const harness = await harnessOf();
		const { reply, reads } = await run(harness, "ai_draft_generate");
		expect(reply.result?.structuredContent).toEqual({
			kind: "draft",
			model: PLAN_PIN.model,
			fallback: false,
			usage: { input: 120, output: 48 },
			output: PLAN_DRAFT,
		});
		expect(harness.upstream.requests).toHaveLength(1);
		const [request] = harness.upstream.requests as [UpstreamRequest];
		expect(request.method).toBe("POST");
		expect(request.target).toBe("/v1/responses");
		const [sent] = sentBodies(harness);
		const canonical = canonicalize(siwcDraftBody(PLAN_PIN, PLAN_INPUT));
		// The plan guard sends the canonical bytes of the request verify() rebuilt, not the plugin's.
		expect(sent && canonicalize(JSON.parse(sent.toString("utf8")))).toBe(canonical);
		expect(request.body.toString("utf8")).toBe(canonical);
		expect(lowerRows(request)).toEqual(
			[
				["accept", "application/json"],
				["accept-encoding", "identity"],
				["authorization", `Bearer ${harness.canaries.accessToken}`],
				["content-length", String(request.body.byteLength)],
				["content-type", "application/json"],
				["host", "api.openai.com"],
			].sort(),
		);
		for (const [name] of lowerRows(request))
			expect(name).not.toMatch(/^(?:user-agent|x-stainless-.*|cookie|openai-.*|x-api-key)$/);
		expect(harness.upstream.sni).toEqual(["api.openai.com"]);
		expect(reads).toBe(1);
		expect(harness.denials).toEqual([]);
	});

	it("drafts from the plan's fake with only the fields that the plan takes", async () => {
		const harness = await fakeHarnessOf({ kind: "model", model: "benign" });
		const { reply, reads } = await run(harness, "ai_draft_generate");
		expect(reply.result?.structuredContent).toMatchObject({
			kind: "draft",
			model: PLAN_PIN.model,
			fallback: false,
		});
		expect(harness.fake?.queued().responses).toBe(0);
		const received = harness.fake?.siwcRequests() ?? [];
		expect(received).toMatchObject([
			{ method: "POST", route: "responses", status: 200, outcome: "served", step: "model" },
		]);
		const fields = received[0]?.fields ?? [];
		expect(fields).toContain("model");
		for (const field of fields) expect(RESPONSES_SIWC_FIELDS).toContain(field);
		expect(reads).toBe(1);
		expect(harness.denials).toEqual([]);
	});

	it.each([301, 302, 303, 307, 308] as const)(
		"follows no %i from the plan's fake and sends no second request",
		async (status) => {
			const harness = await fakeHarnessOf({ kind: "redirect", status });
			const { reply, reads } = await run(harness, "ai_draft_generate");
			expect(harness.fake?.siwcRequests()).toMatchObject([{ status, step: "redirect" }]);
			expect(harness.upstream.requests).toHaveLength(1);
			expect(reads).toBe(1);
			expect(harness.resolved).not.toContain("redirect.dytest.example");
			expect(reply.result).toMatchObject({
				isError: true,
				structuredContent: { code: "TRANSIENT" },
			});
		},
	);

	it("drafts at once when the terminal event clears the hub's held-back tail", async () => {
		let token = "";
		const harness = await harnessOf((_request, response) => {
			response.removeHeader("content-type");
			// The broker holds back the last bytes, one fewer than the token's, until the upstream
			// ends: blank lines past them bring the terminal event and [DONE] to the plugin.
			response.write(
				`${sse(liveDraftEvents(PLAN_DRAFT))}data: [DONE]\n\n${"\n".repeat(token.length)}`,
			);
		});
		token = harness.canaries.accessToken;
		const { reply, reads } = await run(harness, "ai_draft_generate");
		expect(reply.result?.structuredContent).toMatchObject({ kind: "draft", output: PLAN_DRAFT });
		expect(reads).toBe(1);
		expect(harness.upstream.requests).toHaveLength(1);
		// Closing the call ends the stream still open upstream: the guard records it as ended after
		// verification, though the draft arrived.
		await vi.waitFor(() =>
			expect(harness.denials).toEqual([
				{ instance: PLAN_INSTANCE, operation: "ai_draft_generate", problems: [ENDED] },
			]),
		);
	});

	it("lists and probes with one bodiless GET each, and describes without one", async () => {
		const big = liveModels(9, 7, 200_000);
		const harness = await harnessOf((request, response) => {
			if (request.method === "GET") return liveListAnswer(big)(request, response);
			response.destroy();
		});
		const list = await run(harness, "ai_models_list");
		const listed = list.reply.result?.structuredContent as { models: unknown[] } | undefined;
		expect(listed?.models).toHaveLength(7);
		const chunks = harness.frames.filter(
			(frame) =>
				frame.channel === "host" &&
				(frame.value as { method?: string }).method === "host/stream.chunk",
		);
		expect(chunks.length).toBeGreaterThan(1);
		const probe = await run(harness, "ai_probe", { model: "dytest-plan-model-2" });
		expect(probe.reply.result?.structuredContent).toEqual({ status: "ok" });
		expect(harness.upstream.requests).toHaveLength(2);
		for (const request of harness.upstream.requests) {
			expect(request.method).toBe("GET");
			expect(request.target).toBe("/v1/models");
			expect(request.body.byteLength).toBe(0);
			expect(lowerRows(request)).toEqual(
				[
					["accept", "application/json"],
					["accept-encoding", "identity"],
					["authorization", `Bearer ${harness.canaries.accessToken}`],
					["host", "api.openai.com"],
				].sort(),
			);
		}
		expect(list.reads + probe.reads).toBe(2);
		expect(harness.denials).toEqual([]);
		const connections = harness.upstream.connections;
		const describe = await run(harness, "ai_describe");
		expect(describe.reply.result?.structuredContent).toEqual({
			name: "Responses ChatGPT plan",
			structuredOutput: "native",
		});
		expect(describe.reads).toBe(0);
		expect(harness.upstream.connections).toBe(connections);
		expect(harness.upstream.requests).toHaveLength(2);
	});

	const redirects = [301, 302, 303, 307, 308] as const;
	it.each(redirects)("never follows the table's redirect-%i", async (status) => {
		const entry = table.cases.find((item) => item.id === `redirect-${status}`);
		expect(entry).toMatchObject({
			kind: "broker",
			upstream: { status, location: REDIRECT_LOCATION },
		});
		const harness = await harnessOf(redirectAnswer(status));
		const { reply, reads } = await run(harness, "ai_draft_generate");
		expect(harness.upstream.requests).toHaveLength(1);
		expect(reads).toBe(1);
		expect(harness.resolved).not.toContain("redirect.dytest.example");
		expect(harness.denials).toEqual([
			{ instance: PLAN_INSTANCE, operation: "ai_draft_generate", problems: [ENDED] },
		]);
		// The hub's refusal carries nothing that tells it from an outage, so it ends retryable.
		expect(reply.result).toMatchObject({
			isError: true,
			structuredContent: { code: "TRANSIENT" },
		});
	});

	it.each([
		["post-retry-after-redirect", "ai_draft_generate"],
		["get-retry-after-redirect", "ai_models_list"],
		["get-retry-after-redirect", "ai_probe"],
	] as const)("sends no second request after the table's %s (%s)", async (id, tool) => {
		const entry = table.cases.find((item) => item.id === id);
		expect(entry).toMatchObject({ kind: "broker", problems: [ENDED, SPENT] });
		const harness = await harnessOf(redirectAnswer(307));
		const { reply, reads } = await run(
			harness,
			tool,
			tool === "ai_probe" ? { model: "dytest-plan-model" } : {},
		);
		expect(harness.upstream.requests).toHaveLength(1);
		expect(reads).toBe(1);
		expect(harness.denials).toEqual([
			{ instance: PLAN_INSTANCE, operation: tool, problems: [ENDED] },
		]);
		expect(harness.denials.flatMap((denial) => denial.problems)).not.toContain(SPENT);
		expect(harness.resolved).not.toContain("redirect.dytest.example");
		expect(reply.result).toMatchObject({
			isError: true,
			structuredContent: { code: "TRANSIENT" },
		});
	});

	const tools = ["ai_draft_generate", "ai_models_list", "ai_probe"] as const;
	// What each outage leaves on the hub's side: the guard's report, the credential leases, the
	// connections dialled and the requests the upstream received.
	const outages = [
		["a failed lookup", "dns", { problem: BEFORE, reads: 0, dials: 0, requests: 0 }],
		["a refused connection", "connection", { problem: ENDED, reads: 1, dials: 1, requests: 0 }],
		["an untrusted certificate", "tls", { problem: ENDED, reads: 1, dials: 1, requests: 0 }],
		["a reset before the headers", "reset", { problem: ENDED, reads: 1, dials: 1, requests: 1 }],
		[
			"the broker's request limit",
			"capacity",
			{ problem: BEFORE, reads: 0, dials: 0, requests: 0 },
		],
	] as const;
	it.each(
		outages.flatMap(([name, form, left]) => tools.map((tool) => [name, tool, form, left] as const)),
	)("%s ends %s TRANSIENT, as the hub's own refusals do", async (_name, tool, form, left) => {
		const harness =
			form === "reset" ? await harnessOf(resetAnswer) : await harnessOf(liveAnswers, form);
		const { reply, reads } = await run(
			harness,
			tool,
			tool === "ai_probe" ? { model: "dytest-plan-model" } : {},
		);
		expect(reply.result).toMatchObject({
			isError: true,
			structuredContent: { code: "TRANSIENT" },
		});
		expect(harness.denials).toEqual([
			{ instance: PLAN_INSTANCE, operation: tool, problems: [left.problem] },
		]);
		expect(reads).toBe(left.reads);
		expect(harness.dials).toHaveLength(left.dials);
		expect(harness.upstream.requests).toHaveLength(left.requests);
		// At the broker's limit, only the requests already holding it reached the lookup.
		expect(harness.resolved).toHaveLength(form === "capacity" ? HOST_MAX_ACTIVE_REQUESTS : 1);
	});

	it.each([
		[401, "AUTH_REVOKED"],
		[403, "PERMISSION_DENIED"],
		[503, "TRANSIENT"],
	] as const)("an upstream can't forge the hub's refusal with %i", async (status, code) => {
		for (const tool of ["ai_draft_generate", "ai_models_list"] as const) {
			const harness = await harnessOf(forgedRefusalAnswer(status));
			const { reply } = await run(harness, tool);
			expect(harness.upstream.requests).toHaveLength(1);
			for (const result of harness.hostResults) {
				const headers = (result as { headers: [string, string][] }).headers;
				expect(headers.map(([name]) => name.toLowerCase())).not.toContain("x-should-retry");
			}
			expect(reply.result).toMatchObject({ isError: true, structuredContent: { code } });
		}
	});
});

describe("the import scan", () => {
	const root = fileURLToPath(new URL("../../../../", import.meta.url));
	const LITERAL = /(["'`])openai(?:\/[^"'`\r\n]*)?\1/;
	const EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

	function walk(folder: string, files: string[]): void {
		for (const name of readdirSync(folder)) {
			if (name === "node_modules" || name === "dist") continue;
			const full = path.join(folder, name);
			const stat = lstatSync(full);
			if (stat.isSymbolicLink()) continue;
			if (stat.isDirectory()) walk(full, files);
			else if (stat.isFile() && EXTENSIONS.has(path.extname(name))) files.push(full);
		}
	}

	it("finds no openai literal in the hub or the plan hub package", () => {
		const files: string[] = [];
		for (const folder of ["apps/hub", "apps/hub-siwc"]) walk(path.join(root, folder), files);
		const relative = files.map((file) => path.relative(root, file).split(path.sep).join("/"));
		expect(relative).toContain("apps/hub/src/index.ts");
		expect(files.length).toBeGreaterThanOrEqual(100);
		const hits = files.filter((file) => LITERAL.test(readFileSync(file, "utf8")));
		expect(hits).toEqual([]);
		for (const folder of ["apps/hub", "apps/hub-siwc"]) {
			const manifest = JSON.parse(readFileSync(path.join(root, folder, "package.json"), "utf8"));
			for (const group of [
				"dependencies",
				"devDependencies",
				"peerDependencies",
				"optionalDependencies",
			])
				expect(Object.keys(manifest[group] ?? {})).not.toContain("openai");
		}
	});

	it.each([
		'import OpenAI from "openai";',
		"import type { X } from 'openai/resources';",
		"import 'openai';",
		'export * from "openai/core/streaming";',
		"const sdk = await import(`openai`);",
		'const sdk = require("openai");',
		'createRequire(import.meta.url)("openai/package.json");',
		'import.meta.resolve("openai");',
		'vi.mock("openai/core/streaming");',
	])("finds a planted literal: %s", (text) => {
		expect(LITERAL.test(text)).toBe(true);
	});
});

describe("canaries", () => {
	it("keeps the stored token on the API front's authorization header only", async () => {
		const output = recordOutput();
		const errors: unknown[] = [];
		const harnessList: PlanBrokerHarness[] = [];
		try {
			const benign = await harnessOf();
			harnessList.push(benign);
			for (const [tool, model] of [
				["ai_describe"],
				["ai_models_list"],
				["ai_probe", "dytest-plan-model"],
				["ai_draft_generate"],
			] as [Tool, string?][])
				await run(benign, tool, { ...(model ? { model } : {}), progressToken: "canary" }).catch(
					(error: unknown) => errors.push(error),
				);
			for (const answer of [echoHeaderAnswer, echoBodyAnswer]) {
				const echo = await harnessOf(answer);
				harnessList.push(echo);
				const { reply } = await run(echo, "ai_models_list");
				expect(reply.result).toMatchObject({ isError: true });
			}
		} finally {
			output.restore();
		}
		for (const harness of harnessList) {
			const token = harness.canaries.accessToken;
			for (const request of harness.upstream.requests) {
				const rows = request.headers.filter(([, value]) => value.includes(token));
				expect(rows).toEqual([["authorization", `Bearer ${token}`]]);
				expect(request.target).not.toContain(token);
				expect(request.body.toString("utf8")).not.toContain(token);
			}
			expect(
				canaryHits(
					{
						frames: harness.frames.map((frame) => frame.value),
						denials: harness.denials,
						output: output.lines,
						errors,
						...processSurfaces(),
					},
					[token],
				),
			).toEqual([]);
		}
	});

	it("sends the draft request's canary upstream only in the POST body", async () => {
		const output = recordOutput();
		let reply: MountedReply = {};
		const harness = await harnessOf();
		try {
			({ reply } = await run(harness, "ai_draft_generate"));
		} finally {
			output.restore();
		}
		const [request] = harness.upstream.requests as [UpstreamRequest];
		expect(request.body.toString("utf8")).toContain(CANARY);
		expect(
			canaryHits(
				{
					headers: harness.upstream.requests.map((item) => [item.target, item.headers]),
					denials: harness.denials,
					output: output.lines,
					result: [reply],
				},
				[CANARY],
			),
		).toEqual([]);
		expect(table.valid.post.body).toBeDefined();
	});
});
