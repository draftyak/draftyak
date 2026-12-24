import {
	type AiProviderFixtures,
	bindProcessPlugin,
	createMockHub,
	type MockHub,
	MockHubError,
} from "@draftyak/plugin-testkit";
import { aiProviderContract } from "@draftyak/plugin-testkit/contracts/ai-provider";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { describeFirstFrame } from "../../../packages/sdk/test/entry-first-frame.ts";
import { plugin, prepareProcessContractFiles } from "./fixtures/process-contract/bundle.ts";
import { makeProcessContractFixtures } from "./fixtures/process-contract/fixture.ts";

const requestsTo = (upstreams: AiProviderFixtures["upstreams"]): string[] =>
	upstreams.flatMap(({ recorder }) =>
		recorder.takeRequests().map(({ method, target }) => `${method} ${target}`),
	);

const settings = { mode: "api-key", effort: "high" } as const;
describeFirstFrame(new URL("../src/plugin.ts", import.meta.url), settings, (value) => ({
	...settings,
	[value]: true,
}));

const packed = await prepareProcessContractFiles();

try {
	// Contract registration completes now; its checks and owned children run later.
	afterAll(() => packed.dispose());
	it("refuses process mode without an explicit process binding", async () => {
		const fixtures = await makeProcessContractFixtures();
		let unexpected: MockHub | undefined;
		try {
			unexpected = createMockHub({
				mode: "process",
				plugin,
				upstreams: fixtures.upstreams,
				...(fixtures.responsesHttp === undefined ? {} : { responsesHttp: fixtures.responsesHttp }),
			});
		} catch (error) {
			expect(error).toBeInstanceOf(MockHubError);
			expect(error).toMatchObject({ code: "PROCESS_BINDING_REQUIRED" });
			return;
		} finally {
			await unexpected?.close();
		}
		throw new Error("An unbound process plugin was accepted");
	});
	const bound = bindProcessPlugin(plugin, { ...packed.source, config: settings });
	const { request } = await makeProcessContractFixtures();
	const expectedRequests = new Map<string, readonly string[]>([
		["checkAiProviderSurface", []],
		["checkAiProviderModels", ["GET /v1/models"]],
		["checkAiProviderProbe", [`GET /v1/models/${request.model}`]],
		["checkAiProviderOutput", ["POST /v1/responses"]],
		["checkAiProviderProgress", ["POST /v1/responses"]],
	]);
	const checked: AiProviderFixtures[] = [];
	afterEach(({ task }) => {
		// The scripted upstream answers every matching request, so only its record shows a repeat.
		for (const { upstreams } of checked.splice(0))
			expect(requestsTo(upstreams)).toEqual(expectedRequests.get(task.name));
	});
	await aiProviderContract({
		plugin: bound,
		mode: "process",
		async fixtures() {
			const { responsesHttp, ...fixtures } = await makeProcessContractFixtures();
			checked.push(fixtures);
			// The draft's request has to match its binding to the byte, the effort among it.
			return {
				...fixtures,
				responsesHttp: responsesHttp?.map((binding) =>
					binding.operation === "ai_draft_generate"
						? { ...binding, effort: settings.effort }
						: binding,
				),
			};
		},
	});
	const origin = "https://api.openai.com" as const;
	describe.each(["absent", "mismatched"] as const)("with %s trusted HTTP bindings", (kind) => {
		it.each([
			["ai_models_list", {}, { operation: "ai_probe", origin, model: request.model }],
			[
				"ai_probe",
				{ model: request.model },
				{ operation: "ai_probe", origin, model: "m79-other-model" },
			],
			[
				"ai_draft_generate",
				{ ...request },
				{
					operation: "ai_draft_generate",
					origin,
					draft: { ...request, prompt: "Another trusted prompt." },
				},
			],
		] as const)("refuses %s before upstream dispatch", async (tool, input, other) => {
			const { upstreams } = await makeProcessContractFixtures();
			const hub = createMockHub({
				mode: "process",
				plugin: bound,
				upstreams,
				...(kind === "absent" ? {} : { responsesHttp: [other] }),
			});
			try {
				expect(await hub.call(tool, input)).toMatchObject({
					isError: true,
					structuredContent: { code: "TRANSIENT" },
				});
				expect(hub.host.denials).toMatchObject([{ method: "host/fetch", reason: "OFF_RULE" }]);
				expect(requestsTo(upstreams)).toEqual([]);
			} finally {
				await hub.close();
			}
		});
	});
} catch (registrationError) {
	try {
		await packed.dispose();
	} catch (cleanupError) {
		throw new AggregateError(
			[registrationError, cleanupError],
			"Process-contract registration and packing cleanup failed",
		);
	}
	throw registrationError;
}
