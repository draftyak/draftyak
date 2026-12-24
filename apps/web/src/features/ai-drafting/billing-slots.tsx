import type { ReactElement, ReactNode } from "react";

export interface BillingSlotProps {
	readonly instanceId: string;
}

export interface DraftFailureProps extends BillingSlotProps {
	/** The code the hub gave for the failed draft. */
	readonly reason: string;
}

export interface BillingSlot {
	/** The billing mode of an AI instance, as the hub names it. */
	readonly mode: string;
	/** What the owner reads for the mode. */
	readonly label: ReactNode;
	/** Gets the AI instance id only and reads any other state of that instance itself. */
	readonly component: (props: BillingSlotProps) => ReactNode;
	/** What the owner can do about a failed draft of this mode, shown below the failure. */
	readonly failure?: (props: DraftFailureProps) => ReactNode;
}

function ApiKeyBilling(): ReactElement {
	return <p>Drafts use your own API key, and the AI provider bills that account.</p>;
}

export const billingSlots: readonly BillingSlot[] = [
	{ mode: "api-key", label: "API key", component: ApiKeyBilling },
];
