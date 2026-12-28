import type {
	ProviderConsentAcknowledgement,
	ProviderConsentTarget,
	ProviderDestination,
} from "../policy/provider-values.ts";

export type RouteRefusal =
	| "may-train"
	| "no-opt-in"
	| "destination-changed"
	| "training-off-missing"
	| "provider-not-named";

/** What the owner allowed: the place shown at the time, and what was confirmed. */
export interface RoutePermission extends ProviderConsentAcknowledgement {
	readonly destination: ProviderDestination;
}

/**
 * The first reason why content may not go to this destination, or null. Data only: the routing rule
 * says which destination it is, and devices and stored records are checked elsewhere.
 */
export function routeRefusal(
	{ provider, training }: Pick<ProviderConsentTarget, "provider" | "training">,
	destination: ProviderDestination,
	given: RoutePermission | null,
): RouteRefusal | null {
	if (training !== "no-train") return "may-train";
	if (destination === "local") return null;
	if (given === null) return "no-opt-in";
	if (given.destination !== destination) return "destination-changed";
	if (!given.trainingOffAcknowledged) return "training-off-missing";
	return provider === "slack" && !given.providerNamed ? "provider-not-named" : null;
}
