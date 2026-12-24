import { type BillingSlot, billingSlots } from "./ai-drafting/billing-slots.tsx";
import { type ProviderSlot, providerSlots } from "./ai-routing/provider-slots.tsx";

/** A billing mode's entry for each AI screen. Both name the same mode. */
export interface AiModeSlots {
	readonly provider: ProviderSlot;
	readonly billing: BillingSlot;
}

const added: AiModeSlots[] = [];

export function providerSlotOf(mode: string): ProviderSlot | undefined {
	return [...providerSlots, ...added.map(({ provider }) => provider)].find(
		(slot) => slot.mode === mode,
	);
}

export function billingSlotOf(mode: string | undefined): BillingSlot | undefined {
	return [...billingSlots, ...added.map(({ billing }) => billing)].find(
		(slot) => slot.mode === mode,
	);
}

/**
 * The one way in for a mode that a package outside the app brings. The app's entry calls it before
 * an AI screen mounts. A mode that has a slot already is refused, so nothing stands in for it.
 */
export function addAiMode({ provider, billing }: AiModeSlots): () => void {
	const { mode } = provider;
	if (billing.mode !== mode || providerSlotOf(mode) !== undefined)
		throw new TypeError("AI mode refused");
	const slots: AiModeSlots = { provider, billing };
	added.push(slots);
	return () => {
		const at = added.indexOf(slots);
		if (at !== -1) added.splice(at, 1);
	};
}
