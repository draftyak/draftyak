import type { AiProfile } from "@draftyak/protocol/manifest/ai-http";
import { MESSAGES_ENDPOINT, RESPONSES_ENDPOINT } from "../plugins/broker/ai/index.ts";
import type { EndpointClassification } from "../policy/classification.ts";
import {
	type ProviderConsentTarget,
	type ProviderDestination,
	ProviderPolicyError,
} from "../policy/provider-values.ts";

// The owner names this profile's server, so only its address can tell where it is.
const COMPATIBLE = "chat-completions-v1";
type HostedProfile = Exclude<AiProfile, typeof COMPATIBLE>;
interface ProfileDestination {
	readonly destination: "cloud-no-train" | "cloud-consumer-plan";
	readonly endpoint: string;
}
type ProfileDestinations = Readonly<Partial<Record<HostedProfile, ProfileDestination>>>;

const to = (destination: ProfileDestination["destination"], endpoint: string): ProfileDestination =>
	Object.freeze({ destination, endpoint });

/** One line for each profile with a fixed address. A profile without a line is refused. */
export const PROFILE_DESTINATIONS: ProfileDestinations = Object.freeze({
	"messages-api-v1": to("cloud-no-train", MESSAGES_ENDPOINT),
	"responses-api-v1": to("cloud-no-train", RESPONSES_ENDPOINT),
} satisfies ProfileDestinations);

/** `address` is what the shared classifier found, never a name, a label or a plugin's answer. */
export function providerDestination(
	{ profileId, endpoint }: Pick<ProviderConsentTarget, "profileId" | "endpoint">,
	address: EndpointClassification["resolution"]["destination"],
): ProviderDestination {
	if (profileId === COMPATIBLE) {
		if (address === "local" || address === "local-network") return address;
		if (address === "cloud" && endpoint.startsWith("https://")) return address;
	} else if (address === "cloud" && Object.hasOwn(PROFILE_DESTINATIONS, profileId)) {
		const line = PROFILE_DESTINATIONS[profileId as HostedProfile];
		if (line?.endpoint === endpoint) return line.destination;
	}
	throw new ProviderPolicyError();
}
