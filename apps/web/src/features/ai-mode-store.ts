import { createSnapshotStore, type SnapshotStore } from "../platform/snapshot-store.ts";
import { type BillingSlot, billingSlots } from "./ai-drafting/billing-slots.tsx";
import { type ProviderSlot, providerSlots } from "./ai-routing/provider-slots.tsx";

/** A billing mode's entry for each AI screen. Both name the same mode. */
export interface AiModeSlots {
	readonly provider: ProviderSlot;
	readonly billing: BillingSlot;
}

export interface AiModes {
	readonly added: readonly AiModeSlots[];
	/** How far the app's optional module is; "none" while no app loads one. */
	readonly module: "none" | "loading" | "loaded" | "failed";
}

export const aiModes: SnapshotStore<AiModes> = createSnapshotStore<AiModes>({
	added: [],
	module: "none",
});

export function publishAiModes(changes: Partial<AiModes>): void {
	aiModes.publish({ ...aiModes.getSnapshot(), ...changes });
}

/**
 * The one way in for a mode that a package outside the app brings. A mode that has a slot already is
 * refused, so nothing stands in for it.
 */
export function addAiMode({ provider, billing }: AiModeSlots): () => void {
	const { mode } = provider;
	const { added } = aiModes.getSnapshot();
	const taken = [...providerSlots, ...billingSlots, ...added.map((slots) => slots.provider)];
	if (billing.mode !== mode || taken.some((slot) => slot.mode === mode))
		throw new TypeError("AI mode refused");
	const slots: AiModeSlots = { provider, billing };
	publishAiModes({ added: [...added, slots] });
	return () =>
		publishAiModes({ added: aiModes.getSnapshot().added.filter((other) => other !== slots) });
}
