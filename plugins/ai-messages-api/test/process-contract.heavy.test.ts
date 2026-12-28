import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "tsdown";
import { afterAll, afterEach, expect } from "vitest";
import { aiProviderContract } from "../../../packages/plugin-testkit/src/contracts/ai-provider.ts";
import { bindProcessPlugin } from "../../../packages/plugin-testkit/src/index.ts";
import { createMessagesContractFixture } from "../../../packages/plugin-testkit/test/fixtures/ai-provider-messages-http/fixture.ts";
import { describeFirstFrame } from "../../../packages/sdk/test/entry-first-frame.ts";
import manifest from "../draftyak.plugin.json" with { type: "json" };
import { draftFormat } from "../src/format.ts";
import { createPlugin } from "../src/main.ts";

const entry = new URL("../src/main.ts", import.meta.url);
const settings = { effort: "high", maxTokens: 2_048 } as const;

/** The entry file and all it needs, as an installed copy holds them. */
const directory = await mkdtemp(path.join(await realpath(tmpdir()), "draftyak-messages-process-"));
afterAll(() => rm(directory, { recursive: true, force: true }));
await build({
	config: false,
	tsconfig: false,
	cwd: fileURLToPath(new URL("../", import.meta.url)),
	entry: { main: fileURLToPath(entry) },
	outDir: directory,
	format: "esm",
	platform: "node",
	target: "node26",
	fixedExtension: true,
	deps: { alwaysBundle: (id) => !isBuiltin(id) },
	dts: false,
	sourcemap: false,
	clean: false,
	exports: false,
	report: false,
	logLevel: "silent",
});

const plugin = bindProcessPlugin(
	{ manifest, entry: createPlugin({ config: {} }) },
	{ directory, entry: "main.mjs", files: await readdir(directory), config: settings },
);
const contracts: ReturnType<typeof createMessagesContractFixture>[] = [];
const requests: Readonly<Record<string, readonly string[]>> = {
	checkAiProviderSurface: [],
	checkAiProviderModels: ["GET /v1/models"],
	checkAiProviderProbe: ["GET /v1/models/claude-sonnet-5-5"],
	checkAiProviderOutput: ["POST /v1/messages"],
	checkAiProviderProgress: ["POST /v1/messages"],
};

afterEach(({ task }) => {
	const calls = contracts.splice(0).flatMap((contract) => contract.calls);
	const expected = requests[task.name];
	if (!expected) return;
	expect(calls.map(({ method, url }) => `${method} ${new URL(url).pathname}`)).toEqual(expected);
	for (const { body } of calls.filter(({ method }) => method === "POST"))
		expect(JSON.parse(body)).toMatchObject({
			max_tokens: settings.maxTokens,
			output_config: { effort: settings.effort },
		});
});

await aiProviderContract({
	plugin,
	mode: "process",
	fixtures() {
		const contract = createMessagesContractFixture();
		contracts.push(contract);
		const fixtures = contract.fixtures();
		return {
			...fixtures,
			progress: [{ progress: 0 }],
			// The request has to match these to the byte, the instance's settings among them.
			messagesHttp: fixtures.messagesHttp?.map((binding) =>
				binding.operation === "ai_draft_generate"
					? { ...binding, ...settings, schema: draftFormat.schema }
					: binding,
			),
		};
	},
});

describeFirstFrame(entry, settings, (value) => ({ effort: value }));
