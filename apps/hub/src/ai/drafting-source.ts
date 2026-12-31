import type { NativeDraftingSources } from "../api/device/drafting-context.ts";
import {
	type HubSession,
	nativeAiInstances,
	nativeAiProviders,
	nativeApprovals,
} from "../lifecycle/session.ts";
import type { ChosenDraftProvider } from "./drafting-service.ts";
import { PROVIDER_NETWORK } from "./instances/configuration.ts";
import { type AiProviderPool, CHOICE_REFUSALS } from "./providers/pool.ts";

const UNAVAILABLE = Object.freeze({ refused: CHOICE_REFUSALS.unavailable });

/**
 * What the running hub drafts with: the provider that its owner chose for an account, asked through
 * that provider's plugin. A new hub has no owner yet, so nothing opens before the first request.
 */
export function openNativeDraftingSources(session: HubSession): NativeDraftingSources {
	let pool: AiProviderPool | undefined;
	const chosenProvider: ChosenDraftProvider = (accountId) => {
		try {
			const { providers } = nativeApprovals(session).get();
			const { ownerUserId } = session.devices.currentState();
			if (!providers || ownerUserId === null) return UNAVAILABLE;
			// Its first use writes, which it can't do inside the transaction below.
			nativeAiInstances(session);
			const chosen = session.store.write((tx) => providers.chosen(tx, ownerUserId, accountId));
			return chosen.refusal === null
				? { instanceId: chosen.target.instanceId, revision: chosen.revision }
				: { refused: CHOICE_REFUSALS[chosen.refusal] };
		} catch {
			return UNAVAILABLE;
		}
	};
	return Object.freeze<NativeDraftingSources>({
		chosenProvider,
		network: PROVIDER_NETWORK,
		providers: Object.freeze({
			provider: async (accountId: string, instanceId: string) => {
				pool ??= nativeAiProviders(session);
				return pool.provider(accountId, instanceId);
			},
			close: async () => {
				await pool?.close();
			},
		}),
	});
}
