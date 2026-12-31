import { Account } from "@draftyak/protocol/entities/account";
import { AccountMode, EmailAddress } from "@draftyak/protocol/entities/common";
import { PluginErrorCode } from "@draftyak/protocol/errors";
import { Alias, Ulid, UtcMs } from "@draftyak/protocol/scalars";
import * as z from "zod";

// The hub's own lists and schemas need Node, so these are browser copies; a test compares them.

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

export const GMAIL_FLOW_REASONS = [
	"expired",
	"cancelled",
	"denied",
	"authorization-refused",
	"callback-refused",
	"exchange-failed",
	"scope-refused",
	"profile-refused",
	"wrong-mailbox",
	"already-connected",
	"device-changed",
	"account-changed",
	"installation-changed",
	"store-failed",
	"interrupted",
] as const;
export type GmailFlowReason = (typeof GMAIL_FLOW_REASONS)[number];

export const GMAIL_FLOW_CLEANUPS = ["none", "pending", "revoked", "unconfirmed", "kept"] as const;
export type GmailFlowCleanup = (typeof GMAIL_FLOW_CLEANUPS)[number];

/** How many days back the first sync of a new mailbox may reach, and the days offered at first. */
export const GMAIL_HISTORY_DAYS: Readonly<{ min: number; max: number; initial: number }> =
	Object.freeze({ min: 7, max: 90, initial: 30 });

export interface AccountRecord {
	readonly account: Account;
	readonly generation: number;
}
export interface AccountPage {
	readonly accounts: readonly AccountRecord[];
	readonly nextId: string | null;
}
export const AccountPage: z.ZodType<AccountPage> = z
	.strictObject({
		accounts: z
			.array(z.strictObject({ account: Account, generation: z.int().min(1) }))
			.max(100)
			.refine((rows) => new Set(rows.map(({ account }) => account.id)).size === rows.length),
		nextId: Ulid.nullable(),
	})
	// The next position is the last id shown, so a page can neither repeat nor skip.
	.refine(({ accounts, nextId }) => nextId === null || nextId === accounts.at(-1)?.account.id);

/** How current the hub's copy of a connected mailbox is. */
export interface MailboxRecord {
	readonly accountId: string;
	readonly generation: number;
	/** When the hub last had everything that the mailbox holds; null until the first time. */
	readonly syncedAt: number | null;
	/** Why the hub no longer asks for mail; null while it does. */
	readonly stopCode: PluginErrorCode | null;
}
export interface MailboxPage {
	readonly mailboxes: readonly MailboxRecord[];
	readonly nextId: string | null;
}
export const MailboxPage: z.ZodType<MailboxPage> = z
	.strictObject({
		mailboxes: z
			.array(
				z.strictObject({
					accountId: Ulid,
					generation: z.int().min(1),
					syncedAt: UtcMs.nullable(),
					stopCode: PluginErrorCode.nullable(),
				}),
			)
			.max(50)
			.refine((rows) => new Set(rows.map(({ accountId }) => accountId)).size === rows.length),
		nextId: Ulid.nullable(),
	})
	.refine(({ mailboxes, nextId }) => nextId === null || nextId === mailboxes.at(-1)?.accountId);

export type MailState =
	| "current"
	| "first"
	| "behind"
	| "refused"
	| "too-much"
	| "stopped"
	| "unclear"
	| "unknown";
/** The hub asks every half minute, and an open page asks the hub again only after five minutes. */
const CURRENT_MS = 600_000;

/** What a page can say about the mail of a connected mailbox at this moment. */
export function mailState(mailbox: MailboxRecord | undefined, now: number): MailState {
	if (mailbox === undefined) return "unknown";
	const { stopCode, syncedAt } = mailbox;
	switch (stopCode) {
		case null:
			break;
		case "AUTH_EXPIRED":
		case "AUTH_REVOKED":
		case "PERMISSION_DENIED":
			return "refused";
		case "UNSUPPORTED":
			return "too-much";
		default:
			return "stopped";
	}
	if (syncedAt === null) return "first";
	if (syncedAt - now > CURRENT_MS) return "unclear";
	return now - syncedAt > CURRENT_MS ? "behind" : "current";
}

/** One sign-in as the hub reports it. It holds no code, secret or token. */
export interface GmailFlowStatus {
	readonly id: string;
	readonly phase: GmailFlowPhase;
	readonly accountId: string;
	readonly reconnect: boolean;
	readonly alias: string;
	readonly mode: AccountMode;
	readonly historyLimitDays: number;
	readonly disclosureVersion: number;
	readonly clientId: string | null;
	readonly address: string | null;
	readonly createdAt: number;
	readonly expiresAt: number;
	readonly remainingMs: number;
	readonly reason: GmailFlowReason | null;
	readonly cleanup: GmailFlowCleanup;
}
export const isRunning = ({ phase }: Pick<GmailFlowStatus, "phase">): boolean =>
	phase !== "connected" && phase !== "failed";
/** A failure without a reason is one that the hub still ends, as when the device's rights change. */
export const isEnding = ({ phase, reason }: Pick<GmailFlowStatus, "phase" | "reason">): boolean =>
	phase === "failed" && reason === null;
/** The hub starts no other sign-in while one runs, is being ended or still ends a permission. */
export const blocksStart = (flow: GmailFlowStatus | null): boolean =>
	flow !== null && (isRunning(flow) || isEnding(flow) || flow.cleanup === "pending");

/** Whether the mailbox that a sign-in connected is no longer so, as far as this page can tell. */
export function hasLeft(flow: GmailFlowStatus, page: AccountPage, firstPage: boolean): boolean {
	if (flow.phase !== "connected") return false;
	const found = page.accounts.find(({ account }) => account.id === flow.accountId);
	if (found === undefined) return firstPage && page.nextId === null;
	return found.account.status !== "active";
}

const days = z.int().min(1).max(365);
const disclosureVersion = z.int().min(1);
export const GmailFlowStatus: z.ZodType<GmailFlowStatus> = z
	.strictObject({
		id: Ulid,
		phase: z.enum(GMAIL_FLOW_PHASES),
		accountId: Ulid,
		reconnect: z.boolean(),
		alias: Alias,
		mode: AccountMode,
		historyLimitDays: days,
		disclosureVersion,
		clientId: z
			.string()
			.max(512)
			.regex(/^[!-~]+$/)
			.nullable(),
		address: EmailAddress.nullable(),
		createdAt: UtcMs,
		expiresAt: UtcMs,
		remainingMs: z.int().min(0),
		reason: z.enum(GMAIL_FLOW_REASONS).nullable(),
		cleanup: z.enum(GMAIL_FLOW_CLEANUPS),
	})
	.refine(
		(flow) =>
			(flow.reason === null || flow.phase === "failed") &&
			(!isRunning(flow) || flow.cleanup === "none") &&
			(flow.phase !== "review" || flow.address !== null),
	);

/** A new mailbox's choices, or an account to sign in again. */
export type GmailFlowStart = {
	readonly mode: AccountMode;
	readonly disclosureVersion: number;
} & (
	| { readonly historyLimitDays: number; readonly alias?: string | undefined }
	| { readonly accountId: string }
);
const agreed = { mode: AccountMode, disclosureVersion };
export const GmailFlowStart: z.ZodType<GmailFlowStart> = z.union([
	z.strictObject({
		...agreed,
		historyLimitDays: z.int().min(GMAIL_HISTORY_DAYS.min).max(GMAIL_HISTORY_DAYS.max),
		alias: Alias.optional(),
	}),
	z.strictObject({ ...agreed, accountId: Ulid }),
]);

/** Whether the hub started what was asked for: another mode or account is not an answer to it. */
export function answersStart(start: GmailFlowStart, flow: GmailFlowStatus): boolean {
	if (flow.mode !== start.mode || flow.disclosureVersion !== start.disclosureVersion) return false;
	if ("accountId" in start) return flow.reconnect && flow.accountId === start.accountId;
	return (
		!flow.reconnect &&
		flow.historyLimitDays === start.historyLimitDays &&
		(start.alias === undefined || flow.alias === start.alias)
	);
}
