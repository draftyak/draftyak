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

let showFlow: ((choice: ProviderChoice) => void) | null = null;

/** The mounted routing screen shows the flow until it calls the returned release. */
export function mountAddProviderFlow(show: (choice: ProviderChoice) => void): () => void {
	showFlow = show;
	return () => {
		if (showFlow === show) showFlow = null;
	};
}

/** Only opens the flow. Returns false for an unknown plugin or mode, or without a routing screen. */
export function openAddProvider({ plugin, mode }: AddProviderRequest): boolean {
	const choice = PROVIDER_CHOICES.find((known) => known.plugin === plugin && known.mode === mode);
	if (choice === undefined || showFlow === null) return false;
	showFlow(choice);
	return true;
}
