import type { ReactElement, ReactNode } from "react";

export interface BillingSlotProps {
	readonly instanceId: string;
}

export interface BillingSlot {
	/** The billing mode of an AI instance, as the hub names it. */
	readonly mode: string;
	/** Gets the AI instance id only and reads any other state of that instance itself. */
	readonly component: (props: BillingSlotProps) => ReactNode;
}

function ApiKeyBilling(): ReactElement {
	return <p>Drafts use your own API key, and the AI provider bills that account.</p>;
}

export const billingSlots: readonly BillingSlot[] = [{ mode: "api-key", component: ApiKeyBilling }];
