import type { AccountMode } from "@draftyak/protocol/entities/common";
import { Alias } from "@draftyak/protocol/scalars";
import { fields, id, integer } from "../../../jobs/values.ts";
import { isAccountMode } from "./google-oauth.ts";

/** The whole flow, from start to the owner's approval, on the wall and the monotonic clock. */
export const GMAIL_FLOW_TTL_MS = 600_000;

/** How many days back the first sync of a new account may be set to reach. */
export const GMAIL_HISTORY_DAYS: Readonly<{ min: number; max: number }> = Object.freeze({
	min: 7,
	max: 90,
});

export type GmailFlowErrorCode =
	| "INVALID_REQUEST"
	| "FORBIDDEN"
	| "NOT_FOUND"
	/** The flow has moved on: a repeated, late or out-of-order step. */
	| "STALE"
	| "UNAVAILABLE";

/** A fixed code: it never carries a submitted value or a Google answer. */
export class GmailFlowError extends Error {
	readonly code: GmailFlowErrorCode;
	constructor(code: GmailFlowErrorCode) {
		super(code);
		this.name = "GmailFlowError";
		this.code = code;
		Object.freeze(this);
	}
}
export function refuseFlow(code: GmailFlowErrorCode): never {
	throw new GmailFlowError(code);
}

export const GMAIL_FLOW_REASONS = [
	"expired",
	"cancelled",
	"denied",
	/** Google sent the owner back with an error other than a denied consent. */
	"authorization-refused",
	/** What arrived isn't this flow's callback: another state, address or form. */
	"callback-refused",
	"exchange-failed",
	"scope-refused",
	"profile-refused",
	/** A reconnect signed in to another mailbox than the account's. */
	"wrong-mailbox",
	/** A new connection signed in to a mailbox the owner already has here. */
	"already-connected",
	"device-changed",
	"account-changed",
	"installation-changed",
	"store-failed",
	/** The hub closed before the flow finished. */
	"interrupted",
] as const;
export type GmailFlowReason = (typeof GMAIL_FLOW_REASONS)[number];

/**
 * What became of a permission from Google: the one a failed flow was given, or the one of the
 * client that a connected flow replaced. `none`: there is none. `kept`: the mailbox that signed in
 * is connected here and works with it. `unconfirmed`: it may still exist at Google.
 */
export const GMAIL_FLOW_CLEANUPS = ["none", "pending", "revoked", "unconfirmed", "kept"] as const;
export type GmailFlowCleanup = (typeof GMAIL_FLOW_CLEANUPS)[number];

export const GMAIL_FLOW_PHASES = [
	"awaiting-client",
	"ready",
	"awaiting-google",
	"exchanging",
	"review",
	"connected",
	"failed",
] as const;
export type GmailFlowPhase = (typeof GMAIL_FLOW_PHASES)[number];

/** What the desktop and the hub API show of a flow. It holds no secret, code or token. */
export interface GmailFlowStatus {
	readonly id: string;
	readonly phase: GmailFlowPhase;
	readonly accountId: string;
	readonly reconnect: boolean;
	readonly alias: string;
	readonly mode: AccountMode;
	readonly historyLimitDays: number;
	readonly disclosureVersion: number;
	/** The owner's OAuth client and the mailbox that signed in, while the flow holds them. */
	readonly clientId: string | null;
	readonly address: string | null;
	readonly createdAt: number;
	readonly expiresAt: number;
	readonly remainingMs: number;
	readonly reason: GmailFlowReason | null;
	readonly cleanup: GmailFlowCleanup;
}

export type GmailFlowStart = {
	readonly mode: AccountMode;
	readonly disclosureVersion: number;
} & (
	| { readonly accountId: null; readonly alias: string | null; readonly historyLimitDays: number }
	| { readonly accountId: string }
);

/** A new connection's choices, or an existing account and the mode to sign it in with again. */
export function readFlowStart(raw: unknown): GmailFlowStart {
	try {
		const { mode, disclosureVersion, accountId, alias, historyLimitDays } = fields(
			raw,
			["mode", "disclosureVersion"],
			["accountId", "alias", "historyLimitDays"],
		);
		if (!isAccountMode(mode)) return refuseFlow("INVALID_REQUEST");
		const consent = { mode, disclosureVersion: integer(disclosureVersion, 1) };
		if (accountId !== undefined) {
			if (alias !== undefined || historyLimitDays !== undefined) refuseFlow("INVALID_REQUEST");
			return Object.freeze({ ...consent, accountId: id(accountId) });
		}
		if (alias !== undefined && !isAlias(alias)) return refuseFlow("INVALID_REQUEST");
		return Object.freeze({
			...consent,
			accountId: null,
			alias: alias ?? null,
			historyLimitDays: integer(historyLimitDays, GMAIL_HISTORY_DAYS.min, GMAIL_HISTORY_DAYS.max),
		});
	} catch {
		return refuseFlow("INVALID_REQUEST");
	}
}

export function readFlowId(raw: unknown): string {
	try {
		return id(fields(raw, ["flowId"]).flowId);
	} catch {
		return refuseFlow("INVALID_REQUEST");
	}
}

export function isAlias(value: unknown): value is string {
	return typeof value === "string" && !/[\r\n]/.test(value) && Alias.safeParse(value).success;
}

/** `gmail-1`, or the next number no account of the owner uses. Never taken from the provider. */
export function defaultAlias(taken: ReadonlySet<string>): string {
	for (let number = 1; ; number++) {
		const alias = `gmail-${number}`;
		if (!taken.has(alias)) return alias;
	}
}
