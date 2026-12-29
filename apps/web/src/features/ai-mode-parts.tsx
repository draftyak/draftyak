import { type ReactElement, type ReactNode, useSyncExternalStore } from "react";
import { type AiModeSlots, type AiModes, aiModes } from "./ai-mode-store.ts";

interface PartProps {
	readonly mode: string;
	/** Shows the module's part once it is there. */
	readonly show: (slots: AiModeSlots) => ReactNode;
	readonly loading: string;
	readonly failed: string;
}

function useMode(mode: string): Pick<AiModes, "module"> & { readonly slots?: AiModeSlots } {
	const { added, module } = useSyncExternalStore(aiModes.subscribe, aiModes.getSnapshot);
	return { slots: added.find(({ provider }) => provider.mode === mode), module };
}

function ModePart({ mode, show, loading, failed }: PartProps): ReactNode {
	const { slots, module } = useMode(mode);
	if (slots !== undefined) return show(slots);
	if (module === "loading") return <p role="status">{loading}</p>;
	return module === "failed" && <p role="alert">{failed} Close DraftYak and open it again.</p>;
}

/** The hub's own name for the mode, unless the module has a better one or didn't bring any. */
function ModeLabel({ mode }: Pick<PartProps, "mode">): ReactElement {
	const { slots, module } = useMode(mode);
	return <>{slots?.billing.label ?? (module === "failed" ? "unknown" : mode)}</>;
}

function partsOf(mode: string): AiModeSlots {
	return {
		provider: {
			mode,
			component: ({ instanceId }) => (
				<ModePart
					mode={mode}
					show={({ provider: { component: Part } }) => <Part instanceId={instanceId} />}
					loading="Loading this provider's settings"
					failed="DraftYak couldn't load this provider's settings, so you can't see or change them here."
				/>
			),
		},
		billing: {
			mode,
			label: <ModeLabel mode={mode} />,
			component: ({ instanceId }) => (
				<ModePart
					mode={mode}
					show={({ billing: { component: Part } }) => <Part instanceId={instanceId} />}
					loading="Loading who pays for these drafts"
					failed="DraftYak couldn't load who pays for drafts with this provider."
				/>
			),
			failure: ({ instanceId, reason }) => (
				<ModePart
					mode={mode}
					show={({ billing: { failure: Part } }) =>
						Part !== undefined && <Part instanceId={instanceId} reason={reason} />
					}
					loading="Loading what you can do about this"
					failed="DraftYak couldn't load what you can do about this."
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
