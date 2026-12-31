// @vitest-environment node
import { PluginErrorCode } from "@draftyak/protocol/errors";
import { expect, it } from "vitest";
import { planChoice as pluginChoice } from "../../../plugins/ai-responses-siwc/src/siwc/errors.ts";
import { planChoice } from "../src/plan-choice.ts";

it("gives the plugin's own choice for every error code", () => {
	const codes = PluginErrorCode.options;
	expect(codes.length).toBeGreaterThan(0);
	for (const code of codes) expect([code, planChoice(code)]).toEqual([code, pluginChoice(code)]);
});

it("has no choice for a reason that isn't a plugin's error", () => {
	for (const reason of ["", "refusal", "PROVIDER_POLICY_REFUSED", "constructor", "__proto__"])
		expect(planChoice(reason)).toBeNull();
});
