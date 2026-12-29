import { inspect } from "node:util";
import { AI_HTTP_PROFILES, type AiProfile } from "@draftyak/protocol/manifest/ai-http";
import { describe, expect, it } from "vitest";
import {
	assertProviderCallOrigin,
	ON_DEMAND_PROFILES,
	type ProviderCallOrigin,
	ProviderCallRefusedError,
	type ProviderOperation,
} from "../../src/ai/providers/on-demand.ts";

// Chosen so that these tests hold when ON_DEMAND_PROFILES gets entries.
const listed: AiProfile = "messages-api-v1";
const unlisted = AI_HTTP_PROFILES.find(
	(profile) => profile !== listed && !ON_DEMAND_PROFILES.includes(profile),
) as AiProfile;
const ownerActions = [
	["ai_draft_generate", "owner-draft"],
	["ai_probe", "owner-test"],
	["ai_models_list", "owner-model-picker"],
] as const;
const automatic = [
	"startup",
	"restart",
	"timer",
	"configuration-change",
	"dns-change",
	"auto-draft",
] as const;
const refused = "PROVIDER_CALL_REFUSED";

function outcome(profile: unknown, operation: unknown, origin: unknown): unknown {
	try {
		assertProviderCallOrigin(
			profile as AiProfile,
			operation as ProviderOperation,
			origin as ProviderCallOrigin,
			listed,
		);
		return "allowed";
	} catch (error) {
		return (error as ProviderCallRefusedError).code;
	}
}

describe("a profile listed as on demand", () => {
	it.each(ownerActions)("runs %s when the owner asks for it through %s", (operation, origin) => {
		expect(outcome(listed, operation, origin)).toBe("allowed");
	});

	it.each(automatic)("runs nothing when the call comes from %s", (origin) => {
		for (const [operation] of ownerActions)
			expect(outcome(listed, operation, origin)).toBe(refused);
	});

	it("runs only the operation that belongs to the owner's action", () => {
		for (const [operation, own] of ownerActions)
			for (const [, origin] of ownerActions)
				expect(outcome(listed, operation, origin)).toBe(origin === own ? "allowed" : refused);
	});
});

describe("any profile", () => {
	it("may also run automatically when it isn't listed", () => {
		for (const [operation, own] of ownerActions)
			for (const origin of [own, ...automatic])
				expect(outcome(unlisted, operation, origin)).toBe("allowed");
	});

	it.each([listed, unlisted])("is refused for an unknown origin or operation: %s", (profile) => {
		for (const origin of [undefined, null, "", "owner", "Auto-Draft", "toString", ["auto-draft"]])
			expect(outcome(profile, "ai_draft_generate", origin)).toBe(refused);
		for (const operation of [undefined, null, "", "ai_describe", "toString", ["ai_probe"]])
			expect(outcome(profile, operation, "owner-test")).toBe(refused);
		expect(outcome(profile, undefined, undefined)).toBe(refused);
	});

	it("is refused when the contract doesn't name it, so a misspelled id can't pass as unlisted", () => {
		for (const profile of [
			undefined,
			null,
			"",
			"DYTEST-profile",
			`${listed} `,
			"toString",
			[listed],
		])
			for (const origin of ["owner-draft", "auto-draft"])
				expect(outcome(profile, "ai_draft_generate", origin)).toBe(refused);
	});

	it("is refused with a fixed error that repeats nothing from the call", () => {
		const canary = "DYTEST-canary";
		let error: unknown;
		try {
			assertProviderCallOrigin(
				canary as AiProfile,
				canary as ProviderOperation,
				canary as ProviderCallOrigin,
			);
		} catch (thrown) {
			error = thrown;
		}
		expect(error).toBeInstanceOf(ProviderCallRefusedError);
		expect(error).toMatchObject({ code: refused, message: "Provider call refused" });
		expect(inspect(error)).not.toContain(canary);
	});
});

describe("ON_DEMAND_PROFILES", () => {
	it("keeps the profile that spends the owner's subscription to the owner's own actions", () => {
		const plan: AiProfile = "responses-plan-v1";
		for (const [operation, own] of ownerActions) {
			expect(() => assertProviderCallOrigin(plan, operation, own)).not.toThrow();
			for (const origin of automatic)
				expect(() => assertProviderCallOrigin(plan, operation, origin)).toThrow(
					ProviderCallRefusedError,
				);
		}
	});

	it("applies to every call, whatever the last argument is", () => {
		for (const profile of AI_HTTP_PROFILES)
			for (const other of [undefined, profile === listed ? unlisted : listed]) {
				const call = () =>
					assertProviderCallOrigin(profile, "ai_draft_generate", "auto-draft", other);
				if (ON_DEMAND_PROFILES.includes(profile)) expect(call).toThrow(ProviderCallRefusedError);
				else expect(call).not.toThrow();
			}
	});

	it("can't be changed at run time", () => {
		const list = ON_DEMAND_PROFILES as AiProfile[];
		const before = [...list];
		expect(() => list.push(unlisted)).toThrow(TypeError);
		expect(() => list.pop()).toThrow(TypeError);
		expect(() => {
			list[0] = unlisted;
		}).toThrow(TypeError);
		expect(ON_DEMAND_PROFILES).toEqual(before);
	});
});
