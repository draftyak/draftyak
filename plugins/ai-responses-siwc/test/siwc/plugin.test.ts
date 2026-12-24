import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { aiProviderV1 } from "@draftyak/protocol/ai-provider-v1";
import { extensionDeclaration } from "@draftyak/protocol/extension";
import { validateManifest } from "@draftyak/protocol/manifest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInstance, createPlugin, planManifest } from "../../src/siwc/plugin.ts";
import { CANARY, mountedPlan } from "./helpers.ts";

const read = (name: string): Record<string, unknown> =>
	JSON.parse(readFileSync(new URL(`../../${name}`, import.meta.url), "utf8"));

// The sign-in's fixed values, as literals that a test below holds to the sign-in call's vectors.
const VALUES = Object.freeze({
	issuer: "https://auth.openai.com",
	resource: "https://api.openai.com/v1",
	scopes: [
		"openid",
		"profile",
		"email",
		"offline_access",
		"resource.invoke",
		"chatgpt.tokens.use.direct",
	],
	planScope: "chatgpt.tokens.use.direct",
});

const PINNED = {
	id: "ai-responses-siwc",
	version: "0.0.0",
	sdk: "1.0.0",
	runtime: "node",
	kind: "ai-provider",
	contract: { extension: "io.github.draftyak/ai-provider", version: 1 },
	isolation: "standard",
	auth: {
		kind: "oauth2-dynamic-agent",
		scopes: VALUES.scopes,
		requiredGrantedScopes: ["openid"],
		issuer: VALUES.issuer,
		resource: VALUES.resource,
	},
	credentials: { mode: "brokered", urlSecrets: [] },
	permissions: {},
	dataClasses: ["gmail.metadata", "gmail.content", "slack.metadata", "slack.content"],
	egress: { profile: "responses-plan-v1" },
	license: "Apache-2.0",
};

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function isDeepFrozen(value: unknown): boolean {
	if (typeof value !== "object" || value === null) return true;
	return Object.isFrozen(value) && Object.values(value).every(isDeepFrozen);
}

describe("the plan plugin's manifest", () => {
	it("validates and equals the pinned literal, with only openid required", () => {
		const manifest = read("draftyak.plugin.json");
		expect(validateManifest(manifest)).toEqual({ ok: true, manifest: PINNED });
		expect(manifest).toEqual(PINNED);
		const auth = manifest.auth as { requiredGrantedScopes: string[] };
		expect(auth.requiredGrantedScopes).not.toContain("chatgpt.tokens.use.direct");
		expect(auth.requiredGrantedScopes).not.toContain("offline_access");
	});

	it("follows the pairing rule between the plan's auth and its profile", () => {
		const manifest = read("draftyak.plugin.json");
		expect(
			validateManifest({
				...manifest,
				auth: { kind: "api-key", scopes: [], requiredGrantedScopes: [] },
			}),
		).toEqual({ ok: false, problems: [{ code: "MANIFEST_POLICY_INVALID" }] });
		expect(validateManifest({ ...manifest, egress: { profile: "responses-api-v1" } })).toEqual({
			ok: false,
			problems: [{ code: "MANIFEST_POLICY_INVALID" }],
		});
		expect(
			validateManifest({
				...manifest,
				auth: {
					kind: "api-key",
					scopes: [],
					requiredGrantedScopes: [],
					issuer: VALUES.issuer,
					resource: VALUES.resource,
				},
			}),
		).toEqual({ ok: false, problems: [{ code: "MANIFEST_INVALID" }] });
	});

	it("pins the fixed values the sign-in call's vectors record", () => {
		const file = "../../packages/protocol-siwc/spec/vectors/siwc-l2/values.json";
		expect(read(file).values).toMatchObject(VALUES);
	});

	it("holds the sign-in's fixed issuer, resource and scopes, without the plan scope required", () => {
		const auth = read("draftyak.plugin.json").auth as Record<string, unknown>;
		expect(auth.issuer).toBe(VALUES.issuer);
		expect(auth.resource).toBe(VALUES.resource);
		expect(auth.scopes).toEqual(VALUES.scopes);
		expect(auth.requiredGrantedScopes).not.toContain(VALUES.planScope);
	});

	it("exports the validated manifest deep-frozen", () => {
		expect(isDeepFrozen(planManifest)).toBe(true);
		const checked = validateManifest(read("draftyak.plugin.json"));
		expect(checked.ok && checked.manifest).toEqual(planManifest);
	});
});

describe("the package manifest", () => {
	it("holds exactly the four kit scripts and no reserved dependency", () => {
		const manifest = read("package.json") as {
			scripts: Record<string, string>;
			[group: string]: unknown;
		};
		expect(new Set(Object.keys(manifest.scripts))).toEqual(
			new Set(["typecheck", "test", "test:heavy", "test:live"]),
		);
		expect(manifest.scripts).toEqual({
			typecheck: "node ../../spikes/kit/run.ts --typecheck",
			test: "node ../../spikes/kit/run.ts",
			"test:heavy": "node ../../spikes/kit/run.ts --heavy",
			"test:live": "node ../../spikes/kit/run.ts --live",
		});
		const reserved = /siwc|dynamic[-_]agent/i;
		for (const group of [
			"dependencies",
			"devDependencies",
			"peerDependencies",
			"optionalDependencies",
		]) {
			const entries = Object.entries((manifest[group] ?? {}) as Record<string, string>);
			for (const [name, specifier] of entries) {
				expect(reserved.test(name), name).toBe(false);
				expect(reserved.test(specifier), name).toBe(false);
			}
		}
	});
});

describe("the plan plugin's entry", () => {
	const unexpected = (): never => {
		throw new Error("Unexpected host request");
	};

	it("takes no mode and serves exactly the four tools under the ai-provider extension", async () => {
		expect(createPlugin.length).toBe(0);
		expect(createPlugin().plugin).toBe("ai-responses-siwc");
		await mountedPlan(unexpected, async ({ ask }) => {
			const discover = await ask("server/discover");
			expect(
				(discover.result?.capabilities as { extensions?: unknown } | undefined)?.extensions,
			).toEqual({ [aiProviderV1.id]: extensionDeclaration(aiProviderV1) });
			const list = await ask("tools/list");
			expect(list.result?.tools?.map(({ name }) => name).sort()).toEqual([
				"ai_describe",
				"ai_draft_generate",
				"ai_models_list",
				"ai_probe",
			]);
		});
	});

	it("takes an effort as an instance's one setting and refuses others without repeating them", () => {
		for (const config of [{}, { effort: "high" }])
			expect(createInstance({ config }).plugin).toBe("ai-responses-siwc");
		for (const config of [
			{ effort: CANARY },
			{ effort: null },
			{ [CANARY]: true },
			{ mode: "api-key" },
			{ effort: "high", model: CANARY },
		]) {
			let refusal: unknown;
			try {
				createInstance({ config });
			} catch (error) {
				refusal = error;
			}
			expect(refusal).toMatchObject({ code: "INVALID_INPUT" });
			expect(inspect(refusal, { depth: null, showHidden: true })).not.toContain(CANARY);
		}
	});

	it("sends nothing at import, start-up, discovery or ten idle minutes", async () => {
		vi.useFakeTimers({
			toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
		});
		const requests: unknown[] = [];
		await import("../../src/siwc/plugin.ts");
		await mountedPlan(
			(method, params) => {
				requests.push({ method, params });
				return unexpected();
			},
			async ({ ask, frames }) => {
				await ask("server/discover");
				await ask("tools/list");
				await vi.advanceTimersByTimeAsync(10 * 60_000);
				expect(requests).toEqual([]);
				expect(frames.filter((frame) => frame.channel === "host")).toEqual([]);
			},
		);
		expect(requests).toEqual([]);
	});
});
