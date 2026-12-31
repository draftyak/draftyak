import { type ReactElement, type ReactNode, useSyncExternalStore } from "react";
import type { DraftFailureProps } from "./ai-drafting/billing-slots.tsx";
import { type AiModeSlots, type AiModes, aiModes } from "./ai-mode-store.ts";
import { PROVIDER_CHOICES } from "./ai-routing/add-provider.ts";

type Wanted = (slots: AiModeSlots) => boolean;

interface PartProps {
	readonly wanted: Wanted;
	/** Shows the module's part once it is there. */
	readonly show: (slots: AiModeSlots) => ReactNode;
	readonly loading: string;
	readonly failed: string;
}

function useAdded(wanted: Wanted): Pick<AiModes, "module"> & { readonly slots?: AiModeSlots } {
	const { added, module } = useSyncExternalStore(aiModes.subscribe, aiModes.getSnapshot);
	return { slots: added.find(wanted), module };
}

function AddedPart({ wanted, show, loading, failed }: PartProps): ReactNode {
	const { slots, module } = useAdded(wanted);
	if (slots !== undefined) return show(slots);
	if (module === "loading") return <p role="status">{loading}</p>;
	return module === "failed" && <p role="alert">{failed} Close DraftYak and open it again.</p>;
}

/** The hub's own name for the mode, unless the module has a better one or didn't bring any. */
function ModeLabel({
	mode,
	wanted,
}: Pick<PartProps, "wanted"> & { readonly mode: string }): ReactElement {
	const { slots, module } = useAdded(wanted);
	return <>{slots?.billing.label ?? (module === "failed" ? "unknown" : mode)}</>;
}

/** What a package says about a failed draft of the plugin it brought. The app's own need nothing. */
export function DraftFailureHelp({
	pluginId,
	instanceId,
	reason,
}: DraftFailureProps & { readonly pluginId: string }): ReactNode {
	if (PROVIDER_CHOICES.some(({ plugin }) => plugin === pluginId)) return null;
	return (
		<AddedPart
			wanted={({ plugin }) => plugin?.id === pluginId}
			show={({ billing: { failure: Part } }) =>
				Part !== undefined && <Part instanceId={instanceId} reason={reason} />
			}
			loading="Loading what you can do about this"
			failed="DraftYak couldn't load what you can do about this."
		/>
	);
}

function partsOf(mode: string): AiModeSlots {
	const wanted: Wanted = ({ provider }) => provider.mode === mode;
	return {
		provider: {
			mode,
			component: ({ instanceId }) => (
				<AddedPart
					wanted={wanted}
					show={({ provider: { component: Part } }) => <Part instanceId={instanceId} />}
					loading="Loading this provider's settings"
					failed="DraftYak couldn't load this provider's settings, so you can't see or change them here."
				/>
			),
		},
		billing: {
			mode,
			label: <ModeLabel mode={mode} wanted={wanted} />,
			component: ({ instanceId }) => (
				<AddedPart
					wanted={wanted}
					show={({ billing: { component: Part } }) => <Part instanceId={instanceId} />}
					loading="Loading who pays for these drafts"
					failed="DraftYak couldn't load who pays for drafts with this provider."
				/>
			),
		},
	};
}

const parts = new Map<string, AiModeSlots>();

/** The same parts every time, so what a mounted part holds outlives the screen's next props. */
export function addedParts(mode: string): AiModeSlots {
	const made = parts.get(mode) ?? partsOf(mode);
	parts.set(mode, made);
	return made;
}
