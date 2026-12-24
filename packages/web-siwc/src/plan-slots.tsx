import type { AiModeSlots } from "../../../apps/web/src/index.ts";
import type { PlanHost } from "./host.ts";
import { PlanBilling, PlanFailure, PlanProvider } from "./plan-parts.tsx";

/** The billing mode of an instance that drafts on the owner's ChatGPT plan, as the hub names it. */
export const PLAN_MODE = "siwc";

/** The plan's entry for each AI screen, which the app adds once it has loaded this package. */
export function planSlots(host: PlanHost): AiModeSlots {
	return {
		provider: {
			mode: PLAN_MODE,
			component: ({ instanceId }) => (
				<PlanProvider key={instanceId} host={host} instanceId={instanceId} />
			),
		},
		billing: {
			mode: PLAN_MODE,
			label: "ChatGPT plan",
			component: ({ instanceId }) => (
				<PlanBilling key={instanceId} host={host} instanceId={instanceId} />
			),
			failure: ({ instanceId, reason }) => (
				<PlanFailure key={instanceId} host={host} instanceId={instanceId} reason={reason} />
			),
		},
		plugin: {
			id: "ai-responses-siwc",
			label: "ChatGPT plan",
			profiles: ["responses-plan-v1"],
		},
	};
}
