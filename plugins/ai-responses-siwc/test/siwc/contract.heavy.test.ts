import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { aiProviderV1 } from "@draftyak/protocol/ai-provider-v1";
import { extensionDeclaration } from "@draftyak/protocol/extension";
import { HOST_REQUEST_TIMEOUT_MS } from "@draftyak/protocol/host-channel";
import { encodePluginBootstrap } from "@draftyak/sdk";
import { describe, expect, it } from "vitest";
import {
	CANARY,
	canaryHits,
	liveDraftEvents,
	liveModels,
	PLAN_DRAFT,
	PLAN_INPUT,
	PLAN_INSTANCE,
	PLAN_PIN,
	sse,
} from "./helpers.ts";
import { verify } from "./reserved-modules.ts";
import {
	observeStdioFixture,
	type ScriptedAnswer,
	type ScriptedHost,
	STDIO_FIXTURE_STARTUP_MS,
	scriptedHost,
	stdioFixtureRequestDeadline,
	type UpstreamCall,
} from "./stdio.ts";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const entry = fileURLToPath(new URL("../../src/siwc/plugin.ts", import.meta.url));
const OPENAI_ENV = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID", "OPENAI_PROJECT_ID"];

const encoder = new TextEncoder();
const answerFor = (call: UpstreamCall): ScriptedAnswer =>
	call.method === "GET"
		? {
				status: 200,
				headers: [["content-type", "application/json"]],
				body: encoder.encode(liveModels(9, 7, 120_000)),
			}
		: { status: 200, headers: [], body: encoder.encode(sse(liveDraftEvents(PLAN_DRAFT))) };

interface ChildRun {
	readonly ask: (
		method: string,
		params?: Record<string, unknown>,
	) => Promise<Record<string, unknown>>;
	readonly host: ScriptedHost;
	readonly notifications: Record<string, unknown>[];
	readonly env: Record<string, string | undefined>;
	readonly argv: readonly string[];
}

const mcpLine = (id: number, method: string, params: Record<string, unknown> = {}): string =>
	`${JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, ...(params._meta as object) } } })}\n`;

/** The plan plugin's entry as a child under production flags, with nothing written to it yet. */
function startEntry(extraEnv: Record<string, string> = {}) {
	const argv = [
		"--permission",
		`--allow-fs-read=${root}`,
		"--disallow-code-generation-from-strings",
		entry,
	];
	const env: Record<string, string | undefined> = {
		SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT,
		TEMP: tmpdir(),
		TMP: tmpdir(),
		...Object.fromEntries(OPENAI_ENV.map((name) => [name, `${CANARY}-${name.toLowerCase()}`])),
		...extraEnv,
	};
	const child = spawn(process.execPath, argv, {
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
		env,
	});
	return { child, argv, env };
}

/** The entry served by the scripted host, which first writes the instance's bootstrap frame. */
async function inChild(
	bearer: string,
	run: (child: ChildRun) => Promise<void>,
	options: {
		readonly env?: Record<string, string>;
		readonly config?: Record<string, unknown>;
	} = {},
): Promise<void> {
	const { child, argv, env } = startEntry(options.env);
	const fixture = observeStdioFixture(child);
	const host = scriptedHost({ child, bearer, answer: answerFor });
	host.write(encodePluginBootstrap({ id: PLAN_INSTANCE, config: options.config ?? {} }));
	const lines = createInterface({ input: child.stdout });
	const output = lines[Symbol.asyncIterator]();
	const notifications: Record<string, unknown>[] = [];
	let id = 0;
	const ask = async (method: string, params: Record<string, unknown> = {}) => {
		const current = ++id;
		const deadline =
			current === 1 ? performance.now() + STDIO_FIXTURE_STARTUP_MS : stdioFixtureRequestDeadline();
		host.write(mcpLine(current, method, params));
		for (;;) {
			const line = await fixture.nextLine(output, method, current, deadline);
			if (host.handle(line)) continue;
			const frame = JSON.parse(line) as Record<string, unknown>;
			if (frame.method) {
				notifications.push(frame);
				continue;
			}
			fixture.checkId(frame.id, current, method);
			expect(frame.error).toBeUndefined();
			return frame.result as Record<string, unknown>;
		}
	};
	try {
		await run({ ask, host, notifications, env, argv });
	} finally {
		child.stdin.end();
		child.kill();
		await fixture.stopped;
	}
}

const call = (
	ask: ChildRun["ask"],
	name: string,
	args: Record<string, unknown> = {},
	meta?: object,
) => ask("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) });

describe("the plan plugin in process mode", () => {
	// Pending until the testkit admits the plan profile and the plan route's fake can serve it,
	// and until runConformance exists; the scripted-host cases below don't stand in for them.
	it.todo("passes aiProviderContract() in process mode with the plan route's fake");
	it.todo("passes runConformance in process mode");

	it("serves the four tools and drafts through the scripted host", async () => {
		const bearer = `DYTEST-${randomBytes(24).toString("hex")}`;
		await inChild(bearer, async ({ ask, host, notifications, env, argv }) => {
			const discover = await ask("server/discover");
			expect((discover.capabilities as { extensions?: unknown }).extensions).toEqual({
				[aiProviderV1.id]: extensionDeclaration(aiProviderV1),
			});
			const list = (await ask("tools/list")).tools as { name: string }[];
			expect(list.map(({ name }) => name).sort()).toEqual([
				"ai_describe",
				"ai_draft_generate",
				"ai_models_list",
				"ai_probe",
			]);
			expect((await call(ask, "ai_describe")).structuredContent).toEqual({
				name: "Responses ChatGPT plan",
				structuredOutput: "native",
			});
			expect(host.hostFetches).toEqual([]);
			const models = (await call(ask, "ai_models_list")).structuredContent as {
				models: unknown[];
			};
			expect(models.models).toHaveLength(7);
			expect(host.hostFetches).toHaveLength(1);
			const [get] = host.hostFetches;
			expect(Object.keys(get ?? {}).sort()).toEqual(["headers", "method", "stream", "url"]);
			expect(get).toMatchObject({
				method: "GET",
				url: "https://api.openai.com/v1/models",
				stream: true,
			});
			expect(get?.headers).toEqual([
				["accept", "application/json"],
				["authorization", "Bearer brokered"],
			]);
			expect(
				(await call(ask, "ai_probe", { model: "dytest-plan-model-1" })).structuredContent,
			).toEqual({ status: "ok" });
			expect(host.hostFetches).toHaveLength(2);
			const drafted = await call(
				ask,
				"ai_draft_generate",
				{ ...PLAN_INPUT },
				{ progressToken: "plan" },
			);
			expect(drafted.structuredContent).toMatchObject({ kind: "draft", output: PLAN_DRAFT });
			expect(host.hostFetches).toHaveLength(3);
			const post = host.hostFetches[2];
			expect(Object.keys(post ?? {}).sort()).toEqual([
				"body",
				"headers",
				"method",
				"stream",
				"url",
			]);
			expect(post).toMatchObject({
				method: "POST",
				url: "https://api.openai.com/v1/responses",
				stream: true,
			});
			const body =
				post?.body && "base64" in post.body
					? JSON.parse(Buffer.from(post.body.base64, "base64url").toString("utf8"))
					: undefined;
			expect(
				verify(
					{ method: "POST", url: post?.url ?? "", headers: post?.headers ?? [], body },
					PLAN_PIN,
					PLAN_INPUT,
				).ok,
			).toBe(true);
			expect(
				notifications.filter((frame) => frame.method === "notifications/progress").length,
			).toBeGreaterThan(0);
			// The canary bearer reaches the upstream side only, once per request.
			for (const sent of host.upstream)
				expect(sent.headers.filter(([, value]) => value.includes(bearer))).toEqual([
					["authorization", `Bearer ${bearer}`],
				]);
			expect(argv.join(" ")).not.toContain(bearer);
			expect(Object.values(env).join(" ")).not.toContain(bearer);
			expect(
				canaryHits(
					{
						stdout: host.stdoutBytes.map((bytes) => bytes.toString("utf8")),
						stderr: host.stderrBytes.map((bytes) => bytes.toString("utf8")),
						stdin: host.stdinBytes.map((bytes) => bytes.toString("utf8")),
					},
					[bearer],
				),
			).toEqual([]);
		});
	}, 120_000);

	it("refuses OPENAI_CUSTOM_HEADERS with no host frame", async () => {
		const bearer = `DYTEST-${randomBytes(24).toString("hex")}`;
		await inChild(
			bearer,
			async ({ ask, host }) => {
				await ask("server/discover");
				const result = await call(ask, "ai_draft_generate", { ...PLAN_INPUT });
				expect(result).toMatchObject({
					isError: true,
					structuredContent: { code: "INVALID_INPUT" },
				});
				expect(host.hostFetches).toEqual([]);
			},
			{ env: { OPENAI_CUSTOM_HEADERS: `x-dytest: ${CANARY}` } },
		);
	}, 120_000);

	it("drafts with the effort its bootstrap frame configures", async () => {
		const bearer = `DYTEST-${randomBytes(24).toString("hex")}`;
		const pin = { ...PLAN_PIN, effort: "high" } as const;
		await inChild(
			bearer,
			async ({ ask, host }) => {
				await ask("server/discover");
				const drafted = await call(ask, "ai_draft_generate", { ...PLAN_INPUT });
				expect(drafted.structuredContent).toMatchObject({ kind: "draft", output: PLAN_DRAFT });
				expect(host.hostFetches).toHaveLength(1);
				const [post] = host.hostFetches;
				const body =
					post?.body && "base64" in post.body
						? JSON.parse(Buffer.from(post.body.base64, "base64url").toString("utf8"))
						: undefined;
				expect(body?.reasoning).toEqual({ effort: "high" });
				expect(
					verify(
						{ method: "POST", url: post?.url ?? "", headers: post?.headers ?? [], body },
						pin,
						PLAN_INPUT,
					).ok,
				).toBe(true);
			},
			{ config: { effort: pin.effort } },
		);
	}, 120_000);

	it.each([
		["its first line is an MCP request", mcpLine(1, "server/discover")],
		[
			"its bootstrap frame holds another setting",
			encodePluginBootstrap({ id: PLAN_INSTANCE, config: { effort: "high", mode: CANARY } }),
		],
		["nothing comes before the first-frame deadline", undefined],
	] as const)(
		"closes without an answer when %s",
		async (_name, first) => {
			const { child } = startEntry();
			const fixture = observeStdioFixture(child);
			const stdout: Buffer[] = [];
			child.stdout.on("data", (chunk: Buffer) => stdout.push(Buffer.from(chunk)));
			if (first) child.stdin.write(first);
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const closed = await Promise.race([
					fixture.stopped.then(() => true),
					new Promise<boolean>((resolve) => {
						timer = setTimeout(
							() => resolve(false),
							HOST_REQUEST_TIMEOUT_MS + STDIO_FIXTURE_STARTUP_MS,
						);
					}),
				]);
				expect(closed).toBe(true);
				expect(child.signalCode).toBeNull();
				expect(child.exitCode).not.toBe(0);
				expect(Buffer.concat(stdout).byteLength).toBe(0);
				expect(fixture.stderrText()).not.toContain(CANARY);
			} finally {
				clearTimeout(timer);
				child.stdin.end();
				child.kill();
				await fixture.stopped;
			}
		},
		120_000,
	);

	it("closes when its bootstrap frame comes again", async () => {
		const { child } = startEntry();
		const fixture = observeStdioFixture(child);
		const lines = createInterface({ input: child.stdout });
		const output = lines[Symbol.asyncIterator]();
		const frame = encodePluginBootstrap({ id: PLAN_INSTANCE, config: {} });
		try {
			child.stdin.write(frame + mcpLine(1, "server/discover"));
			const deadline = performance.now() + STDIO_FIXTURE_STARTUP_MS;
			const line = await fixture.nextLine(output, "server/discover", 1, deadline);
			expect(JSON.parse(line).id).toBe(1);
			child.stdin.end(frame + mcpLine(2, "server/discover"));
			expect((await output.next()).done).toBe(true);
			await fixture.stopped;
			expect(child.signalCode).toBeNull();
			expect(fixture.stderrText()).toBe("");
		} finally {
			child.stdin.end();
			child.kill();
			await fixture.stopped;
		}
	}, 120_000);
});
