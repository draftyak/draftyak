import type { DesktopErrorCode } from "../desktop/desktop-platform.ts";
import { blocksStart, type GmailFlowStatus } from "./gmail-records.ts";

export type GmailSignInAction = "start" | "cancel";

/** What this window did about Gmail sign-ins. The hub alone says what became of them. */
export interface GmailSignInState {
	/** The change that waits for the hub's answer. */
	readonly sending: GmailSignInAction | null;
	/** Why the last change did not go through; "STALE" when this device's rights changed. */
	readonly refusal: {
		readonly action: GmailSignInAction;
		readonly code: DesktopErrorCode | "STALE";
	} | null;
	/** The sign-ins this window last started, followed and cancelled. */
	readonly started: string | null;
	readonly seen: string | null;
	readonly cancelled: string | null;
	/** The ended sign-in that the hub has left unfinished for longer than it ever needs. */
	readonly stalled: string | null;
}

export const NO_SIGN_IN: GmailSignInState = Object.freeze({
	sending: null,
	refusal: null,
	started: null,
	seen: null,
	cancelled: null,
	stalled: null,
});

/** Whether this sign-in still keeps the owner from another one. */
export const holdsUp = (flow: GmailFlowStatus | null, { stalled }: GmailSignInState): boolean =>
	blocksStart(flow) && flow?.id !== stalled;
