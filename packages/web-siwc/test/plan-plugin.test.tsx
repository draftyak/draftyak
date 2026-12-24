// @vitest-environment node
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { planSlots } from "../src/index.ts";
import { planHost, planState } from "./support/plan.tsx";

const manifest = JSON.parse(
	readFileSync(
		new URL("../../../plugins/ai-responses-siwc/draftyak.plugin.json", import.meta.url),
		"utf8",
	),
) as { readonly id: string; readonly egress: { readonly profile: string } };

it("brings the plan's plugin with the facts of its own manifest", () => {
	expect(planSlots(planHost(planState()).host).plugin).toEqual({
		id: manifest.id,
		label: "ChatGPT plan",
		profiles: [manifest.egress.profile],
	});
});
