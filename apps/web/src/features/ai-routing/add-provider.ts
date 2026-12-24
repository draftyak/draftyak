import { addedPlugins } from "../ai-mode-store.ts";

/** A provider plugin and its billing mode, as the hub names them. */
export interface AddProviderRequest {
	readonly plugin: string;
	readonly mode: string;
}

export interface ProviderChoice extends AddProviderRequest {
	readonly label: string;
}

export const PROVIDER_CHOICES: readonly ProviderChoice[] = [
	{ plugin: "ai-messages-api", mode: "api-key", label: "Messages API" },
	{ plugin: "ai-responses-api", mode: "api-key", label: "Responses API" },
	{ plugin: "ai-chat-completions", mode: "none", label: "Chat Completions API" },
];

/** The app's own choices, then one for each plugin that came with a billing mode. */
export const providerChoices = (
	...modes: Parameters<typeof addedPlugins>
): readonly ProviderChoice[] => [
	...PROVIDER_CHOICES,
	...addedPlugins(...modes).map(({ id, mode, label }) => ({ plugin: id, mode, label })),
];

/** An added plugin's choice is a new object on every call, so choices are compared by what they name. */
export const isSameChoice = (left: AddProviderRequest, right: AddProviderRequest): boolean =>
	left.plugin === right.plugin && left.mode === right.mode;

let showFlow: ((choice: ProviderChoice) => void) | null = null;

/** The mounted routing screen shows the flow until it calls the returned release. */
export function mountAddProviderFlow(show: (choice: ProviderChoice) => void): () => void {
	showFlow = show;
	return () => {
		if (showFlow === show) showFlow = null;
	};
}

/** Only opens the flow. Returns false for an unknown plugin or mode, or without a routing screen. */
export function openAddProvider(request: AddProviderRequest): boolean {
	const choice = providerChoices().find((known) => isSameChoice(known, request));
	if (choice === undefined || showFlow === null) return false;
	showFlow(choice);
	return true;
}
