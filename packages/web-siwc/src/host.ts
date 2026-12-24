import type { AddProviderRequest, DesktopReviewResult } from "@draftyak/web";

/** The admin operations behind a sign-in and a disconnect, by the hub's names. */
export type PlanOperation = "ai.credential-connect" | "ai.credential-disconnect";

export interface PlanApprovals {
	/** The app's admin_open: the hub creates the operation, and the approval window shows it. */
	adminOpen(kind: PlanOperation, ids: readonly [instanceId: string]): Promise<DesktopReviewResult>;
}

/** What the app lends the slots. Ids and names go out through it, never an address or a secret. */
export interface PlanHost {
	/** The hub's read-only answer about the instance. Rejects if the hub refused or didn't answer. */
	readState(instanceId: string, signal: AbortSignal): Promise<unknown>;
	/** Null in a browser and on a phone. Nothing can be approved there, so every control is inert. */
	readonly approvals: PlanApprovals | null;
	/** Opens a page in the system browser by its id in the app. Null where an ordinary link does it. */
	readonly openLink: ((id: string) => Promise<void>) | null;
	/** Only opens the add-provider flow. False when no screen is there to show it. */
	openAddProvider(request: AddProviderRequest): boolean;
}
