import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as registry from "../../src/credentials/registry.ts";
import { CredentialRefreshError } from "../../src/credentials/vault.ts";
import {
	captureHubComposition,
	type HubComposed,
	type HubCompositionContext,
} from "../../src/kernel/composition.ts";
import { HUB_COMPOSITION_RUNTIME } from "../../src/kernel/composition-runtime.ts";
import { newId } from "../../src/kernel/ids.ts";
import { HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
import { createAiProfileRegistry } from "../../src/plugins/broker/ai/profile-registry.ts";
import { responsesSchema } from "../../src/plugins/broker/ai/schemas.ts";
import { AiVerificationError, refuse } from "../../src/plugins/broker/ai/types.ts";
import { builtinRegistrations } from "../../src/plugins/broker/ai/verifiers.ts";
import * as network from "../../src/plugins/broker/network/index.ts";
import { ProviderHttpError } from "../../src/plugins/broker/provider-http.ts";
import { BUNDLED_PLUGINS } from "../../src/plugins/installer/policy.ts";

let folder: string;
beforeAll(() => {
	folder = mkdtempSync(path.join(os.tmpdir(), "draftyak-composition-"));
	writeFileSync(path.join(folder, "file"), "");
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const composition = (): Record<string, unknown> => ({
	entry: { namespace: "notes", migrations: folder },
	credentialKinds: new registry.CredentialKindRegistry(),
	compose: async () => ({}),
});
const refused = (value: unknown): void => {
	expect(() => captureHubComposition(value)).toThrow(new TypeError("Hub composition refused"));
};

describe("a composition", () => {
	it("is captured once and composed on its own object", async () => {
		const context = Object.freeze({}) as HubCompositionContext,
			composed = Object.freeze({}) as HubComposed,
			calls: unknown[][] = [];
		const entry = { namespace: "notes", migrations: folder },
			credentialKinds = new registry.CredentialKindRegistry();
		const given = Object.freeze({
			entry,
			credentialKinds,
			compose(this: unknown, ...input: unknown[]) {
				calls.push([this, ...input]);
				return Promise.resolve(composed);
			},
		});
		const captured = captureHubComposition(given);
		entry.namespace = "audit";
		expect(captured).toEqual({
			entry: { namespace: "notes", migrations: folder },
			credentialKinds,
			compose: expect.any(Function),
		});
		expect(captured.credentialKinds).toBe(credentialKinds);
		expect([captured, captured.entry].every(Object.isFrozen)).toBe(true);
		expect(await captured.compose(context)).toBe(composed);
		expect(calls).toEqual([[given, context]]);
	});

	it.each<[string, (value: Record<string, unknown>) => unknown]>([
		["nothing", () => undefined],
		["an unfrozen object", (value) => value],
		["a missing member", ({ entry, compose }) => Object.freeze({ entry, compose })],
		["another member", (value) => Object.freeze({ ...value, close: () => undefined })],
		["a proxy", (value) => new Proxy(Object.freeze(value), {})],
		[
			"an accessor",
			(value) =>
				Object.freeze(Object.defineProperty({ ...value }, "entry", { get: () => value.entry })),
		],
		["a look-alike kind registry", (value) => Object.freeze({ ...value, credentialKinds: {} })],
		["a compose that is not a function", (value) => Object.freeze({ ...value, compose: {} })],
	])("is refused as %s", (_name, change) => refused(change(composition())));

	it.each<[string, () => unknown]>([
		["no entry", () => undefined],
		["another member", () => ({ namespace: "notes", migrations: folder, tables: [] })],
		["a malformed namespace", () => ({ namespace: "Notes_1", migrations: folder })],
		["a relative folder", () => ({ namespace: "notes", migrations: "migrations" })],
		["a missing folder", () => ({ namespace: "notes", migrations: path.join(folder, "none") })],
		["a file as the folder", () => ({ namespace: "notes", migrations: path.join(folder, "file") })],
	])("is refused with %s as its entry", (_name, entry) =>
		refused(Object.freeze({ ...composition(), entry: entry() })),
	);

	it.each([...Object.keys(HUB_NAMESPACES), "rawcontent", "chatcontent", "content"])(
		"can't take the hub's own namespace %s",
		(namespace) =>
			refused(Object.freeze({ ...composition(), entry: { namespace, migrations: folder } })),
	);
});

describe("the plugins of a composition", () => {
	const plan = Object.freeze({
		id: "ai-plan",
		kind: "ai-provider",
		profiles: Object.freeze(["responses-plan-v1"]),
	});
	const bringing = (plugins: unknown): unknown => Object.freeze({ ...composition(), plugins });

	it("are copied once, frozen, and taken again from the copy", () => {
		const profiles = ["responses-plan-v1"];
		const given = { id: "ai-plan", kind: "ai-provider", profiles };
		const captured = captureHubComposition(bringing([given]));
		given.id = "ai-messages-api";
		profiles[0] = "messages-api-v1";
		const { plugins = [] } = captured;
		expect(plugins).toEqual([plan]);
		const parts = [plugins, ...plugins, ...plugins.map((plugin) => plugin.profiles)];
		expect(parts.every(Object.isFrozen)).toBe(true);
		expect(captureHubComposition(captured).plugins).toEqual([plan]);
	});

	it("may be none", () => {
		expect(captureHubComposition(bringing([])).plugins).toEqual([]);
		expect(captureHubComposition(Object.freeze(composition()))).not.toHaveProperty("plugins");
	});

	it.each<[string, unknown]>([
		["something that is not a list", { 0: plan, length: 1 }],
		["a proxy", new Proxy([plan], {})],
		["a list with a gap", new Array(1)],
		["a plugin without a kind", [{ id: "ai-plan", profiles: plan.profiles }]],
		["a plugin with another member", [{ ...plan, entry: "index.mjs" }]],
		["a channel", [{ ...plan, kind: "channel" }]],
		["a malformed id", [{ ...plan, id: "../ai-plan" }]],
		["no profile", [{ ...plan, profiles: [] }]],
		["a profile that no manifest knows", [{ ...plan, profiles: ["responses-plan-v2"] }]],
		["a profile twice", [{ ...plan, profiles: [...plan.profiles, ...plan.profiles] }]],
		["a plugin twice", [plan, plan]],
		["a profile in two plugins", [plan, { ...plan, id: "ai-plan-too" }]],
	])("refuse %s", (_name, plugins) => refused(bringing(plugins)));

	it.each(BUNDLED_PLUGINS)("can't take the id or a profile of the hub's own $id", (own) => {
		refused(bringing([{ ...plan, id: own.id }]));
		for (const profile of own.profiles) refused(bringing([{ ...plan, profiles: [profile] }]));
	});

	it.each(builtinRegistrations)("can't take the hub's own profile $profile", ({ profile }) =>
		refused(bringing([{ ...plan, profiles: [...plan.profiles, profile] }])),
	);
});

it("hands a module exactly these hub functions", () => {
	const { captureEgressPolicy, resolveEgressAnswers, validateEgressAnswers } = network;
	const expected = {
		captureEgressPolicy,
		resolveEgressAnswers,
		validateEgressAnswers,
		createPinnedHttpsConnection: network.createPinnedHttpsConnection,
		createAiProfileRegistry,
		AiVerificationError,
		builtinRegistrations,
		refuse,
		responsesSchema,
		ProviderHttpError,
		CredentialRefusal: registry.CredentialRefusal,
		CredentialKindRegistry: registry.CredentialKindRegistry,
		CredentialRefreshError,
		newId,
	};
	expect(Object.keys(HUB_COMPOSITION_RUNTIME)).toEqual(Object.keys(expected));
	for (const [name, value] of Object.entries(expected))
		expect(HUB_COMPOSITION_RUNTIME[name as keyof typeof expected]).toBe(value);
	expect(Object.isFrozen(HUB_COMPOSITION_RUNTIME)).toBe(true);
});
