import { AI_HTTP_PROFILES } from "@draftyak/protocol/manifest/ai-http";
import { describe, expect, it } from "vitest";
import {
	type AiProfileRegistration,
	type AiProfileRegistry,
	AiVerificationError,
	aiProfileDestination,
	builtinRegistrations,
	createAiProfileRegistry,
	createBuiltinAiProfileRegistry,
	MESSAGES_ENDPOINT,
	RESPONSES_ENDPOINT,
} from "../../../../src/plugins/broker/ai/index.ts";

const HOSTED = "https://composed.example.com/v1/responses";
/** The hub's own registrations and one more profile, as an optional module adds it. */
const composed = (extra: Readonly<Record<string, unknown>> = {}): AiProfileRegistry =>
	createAiProfileRegistry([
		...builtinRegistrations,
		{
			profile: "responses-plan-v1",
			verify: () => undefined,
			...extra,
		} as AiProfileRegistration,
	]);

describe("the address a profile's drafts go to", () => {
	it("is fixed by a hosted registration and left to the owner of a compatible server", () => {
		const registry = createBuiltinAiProfileRegistry();
		const fixed = (endpoint: string) => ({ kind: "fixed", endpoint });
		expect(AI_HTTP_PROFILES.map((id) => [id, aiProfileDestination(registry, id)])).toEqual([
			["messages-api-v1", fixed("https://api.anthropic.com/v1/messages")],
			["responses-api-v1", fixed("https://api.openai.com/v1/responses")],
			["chat-completions-v1", { kind: "owner" }],
			["responses-plan-v1", undefined],
		]);
		expect([MESSAGES_ENDPOINT, RESPONSES_ENDPOINT]).toEqual([
			"https://api.anthropic.com/v1/messages",
			"https://api.openai.com/v1/responses",
		]);
		expect(aiProfileDestination(composed({ endpoint: HOSTED }), "responses-plan-v1")).toEqual(
			fixed(HOSTED),
		);
		// A registration without one still verifies requests, but nobody can say where they go.
		expect(aiProfileDestination(composed(), "responses-plan-v1")).toBeUndefined();
	});

	it("comes from a registry the hub made, by an exact id", () => {
		const registry = createBuiltinAiProfileRegistry();
		for (const id of ["", "Messages-api-v1", "__proto__", null, undefined, ["messages-api-v1"]])
			expect(aiProfileDestination(registry, id)).toBeUndefined();
		for (const foreign of [{}, { ...registry }, new Proxy(registry, {})])
			expect(() => aiProfileDestination(foreign as AiProfileRegistry, "messages-api-v1")).toThrow(
				AiVerificationError,
			);
	});

	it.each([
		["plain http", "http://composed.example.com/v1/responses"],
		["another scheme", "ftp://composed.example.com/v1/responses"],
		["a user name", "https://user@composed.example.com/v1/responses"],
		["a password", "https://:DYTEST-secret@composed.example.com/v1/responses"],
		["a query", `${HOSTED}?beta=true`],
		["an empty query", `${HOSTED}?`],
		["a fragment", `${HOSTED}#part`],
		["another spelling", "https://Composed.example.com/v1/responses"],
		["no address", "responses"],
		["too many characters", `${HOSTED}/${"a".repeat(2_048)}`],
		["nothing", ""],
		["undefined", undefined],
		["an object", { toString: (): string => HOSTED }],
	])("is never one with %s", (_, endpoint) => {
		expect(() => composed({ endpoint })).toThrow(AiVerificationError);
	});

	it("is never named by a registration of the profile whose owner names it", () => {
		const registrations = builtinRegistrations.map((entry) => ({ ...entry, endpoint: HOSTED }));
		expect(() => createAiProfileRegistry(registrations)).toThrow(AiVerificationError);
		const hosted = registrations.map((entry, index) =>
			entry.profile === "chat-completions-v1" ? builtinRegistrations[index] : entry,
		);
		expect(() => createAiProfileRegistry(hosted as readonly AiProfileRegistration[])).not.toThrow();
	});
});
