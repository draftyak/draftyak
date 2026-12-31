import type { ReactElement, ReactNode } from "react";

export interface ProviderSlotProps {
	readonly instanceId: string;
}

export interface ProviderSlot {
	/** The billing mode of an AI instance, as the hub names it. */
	readonly mode: string;
	/** Gets the AI instance id only and reads any other state of that instance itself. */
	readonly component: (props: ProviderSlotProps) => ReactNode;
}

function ApiKeyProvider(): ReactElement {
	return (
		<p>
			It uses your own API key, which stays on the hub. You enter or replace the key in the approval
			window of the DraftYak desktop app, never on this page.
		</p>
	);
}

export const providerSlots: readonly ProviderSlot[] = [
	{ mode: "api-key", component: ApiKeyProvider },
];
