import type { AiProfile } from "@draftyak/protocol/manifest";
import { createSnapshotStore, type SnapshotStore } from "../platform/snapshot-store.ts";
import { type BillingSlot, billingSlots } from "./ai-drafting/billing-slots.tsx";
import { type ProviderSlot, providerSlots } from "./ai-routing/provider-slots.tsx";

/** The plugin that drafts in a mode, shipped with the app beside the app's own plugins. */
export interface AiModePlugin {
	readonly id: string;
	/** What the owner reads for it as a provider to add and as a plugin of the app. */
	readonly label: string;
	readonly profiles: readonly AiProfile[];
}

/** A billing mode's entry for each AI screen. Both name the same mode. */
export interface AiModeSlots {
	readonly provider: ProviderSlot;
	readonly billing: BillingSlot;
	readonly plugin?: AiModePlugin;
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
 * Waits while the app's optional module loads. What the module brings is known afterwards, unless it
 * failed or the app has none. Rejects once the signal ends the wait.
 */
export async function aiModuleSettled(signal: AbortSignal): Promise<void> {
	const settled = Promise.withResolvers<void>();
	const check = (): void => {
		if (signal.aborted || aiModes.getSnapshot().module !== "loading") settled.resolve();
	};
	const unsubscribe = aiModes.subscribe(check);
	signal.addEventListener("abort", check, { once: true });
	check();
	await settled.promise;
	unsubscribe();
	signal.removeEventListener("abort", check);
	signal.throwIfAborted();
}

/** The plugins that came with a mode, each with that mode. */
export function addedPlugins(
	{ added }: Pick<AiModes, "added"> = aiModes.getSnapshot(),
): readonly (AiModePlugin & {
	readonly mode: string;
})[] {
	return added.flatMap(({ provider: { mode }, plugin }) => (plugin ? [{ ...plugin, mode }] : []));
}

/**
 * The one way in for a mode that a package outside the app brings. A mode that has a slot already is
 * refused, so nothing stands in for it, and so is a plugin that another mode brought.
 */
export function addAiMode({ provider, billing, plugin }: AiModeSlots): () => void {
	const { mode } = provider;
	const { added } = aiModes.getSnapshot();
	const taken = [...providerSlots, ...billingSlots, ...added.map((slots) => slots.provider)];
	if (
		billing.mode !== mode ||
		taken.some((slot) => slot.mode === mode) ||
		addedPlugins().some(({ id }) => id === plugin?.id)
	)
		throw new TypeError("AI mode refused");
	const slots: AiModeSlots = { provider, billing, ...(plugin && { plugin }) };
	publishAiModes({ added: [...added, slots] });
	return () =>
		publishAiModes({ added: aiModes.getSnapshot().added.filter((other) => other !== slots) });
}
