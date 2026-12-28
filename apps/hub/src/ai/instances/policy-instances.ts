import { AI_HTTP_PROFILES } from "@draftyak/protocol/manifest/ai-http";
import type { EgressPolicy } from "../../plugins/broker/network/index.ts";
import type { ProviderInstance, ProviderInstances } from "../../policy/instances.ts";
import type { AiInstanceReads } from "./store.ts";

/** Only where an address leads is asked under these rules; a request has the broker's own. */
const NETWORK: EgressPolicy = Object.freeze({
	deniedAddresses: Object.freeze([]),
	deniedPorts: Object.freeze([]),
	allowLocal: true,
});

/** The owner's instances as the approvals read them. One that is out of use reads as unknown. */
export function createPolicyInstances(instances: Pick<AiInstanceReads, "get">): ProviderInstances {
	return Object.freeze<ProviderInstances>({
		read(db, ownerUserId, instanceId): ProviderInstance | undefined {
			const found = instances.get(db, ownerUserId, instanceId);
			const profile = AI_HTTP_PROFILES.find((known) => known === found?.profile);
			if (found?.state !== "enabled" || profile === undefined) return undefined;
			return Object.freeze({
				id: found.id,
				revision: found.configurationRevision,
				name: found.providerName,
				profile,
				endpoint: found.endpoint,
				training: found.training,
			});
		},
		network: () => NETWORK,
	});
}
