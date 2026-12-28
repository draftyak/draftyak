import { type BillingSlot, billingSlots } from "./ai-drafting/billing-slots.tsx";
import { addedParts } from "./ai-mode-parts.tsx";
import { PROVIDER_CHOICES } from "./ai-routing/add-provider.ts";
import { type ProviderSlot, providerSlots } from "./ai-routing/provider-slots.tsx";

export { type AiModeSlots, addAiMode } from "./ai-mode-store.ts";

/** The app's own modes, some of which need nothing shown. */
const own: ReadonlySet<string> = new Set(PROVIDER_CHOICES.map(({ mode }) => mode));

export function providerSlotOf(mode: string): ProviderSlot | undefined {
	if (!own.has(mode)) return addedParts(mode).provider;
	return providerSlots.find((slot) => slot.mode === mode);
}

export function billingSlotOf(mode: string | undefined): BillingSlot | undefined {
	if (mode !== undefined && !own.has(mode)) return addedParts(mode).billing;
	return billingSlots.find((slot) => slot.mode === mode);
}
