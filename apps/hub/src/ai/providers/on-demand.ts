import { AI_HTTP_PROFILES, type AiProfile } from "@draftyak/protocol/manifest/ai-http";

/** Called only when the owner asks. A frozen array, because a frozen Set still accepts add(). */
export const ON_DEMAND_PROFILES: readonly AiProfile[] = Object.freeze(["responses-plan-v1"]);

const OWNER_ACTIONS = {
	ai_draft_generate: "owner-draft",
	ai_probe: "owner-test",
	ai_models_list: "owner-model-picker",
} as const;
const AUTOMATIC_ORIGINS = [
	"startup",
	"restart",
	"timer",
	"configuration-change",
	"dns-change",
	"auto-draft",
] as const;
const OPERATIONS: readonly string[] = Object.keys(OWNER_ACTIONS);
const ORIGINS: readonly string[] = [...Object.values(OWNER_ACTIONS), ...AUTOMATIC_ORIGINS];

export type ProviderOperation = keyof typeof OWNER_ACTIONS;
/** What causes this call now: a draft resumed after a restart comes from "restart". */
export type ProviderCallOrigin =
	| (typeof OWNER_ACTIONS)[ProviderOperation]
	| (typeof AUTOMATIC_ORIGINS)[number];

export class ProviderCallRefusedError extends Error {
	readonly code = "PROVIDER_CALL_REFUSED";
	constructor() {
		super("Provider call refused");
		this.name = "ProviderCallRefusedError";
	}
}

/** Call this before every provider call, repairs included. Only tests pass the last argument. */
export function assertProviderCallOrigin(
	profile: AiProfile,
	operation: ProviderOperation,
	origin: ProviderCallOrigin,
	alsoOnDemand?: AiProfile,
): void {
	const onDemand = profile === alsoOnDemand || ON_DEMAND_PROFILES.includes(profile);
	if (
		!AI_HTTP_PROFILES.includes(profile) ||
		!OPERATIONS.includes(operation) ||
		!ORIGINS.includes(origin) ||
		(onDemand && origin !== OWNER_ACTIONS[operation])
	)
		throw new ProviderCallRefusedError();
}
