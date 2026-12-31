import type { Account, EmailAccount } from "@draftyak/protocol/entities/account";
import { Alias } from "@draftyak/protocol/scalars";
import { GMAIL_HISTORY_DAYS, type GmailFlowStart, type GmailFlowStatus } from "./gmail-records.ts";
import type { GoogleAppState } from "./gmail-texts.ts";

/** Goes with the text of the disclosure step: a changed text needs the next number. */
export const GMAIL_DISCLOSURE_VERSION = 2;

export type SignInStep = "access" | "mailbox" | "google-app" | "disclosure";
/** What the owner entered so far, as entered. */
export interface SignInDraft {
	readonly step: SignInStep;
	/** The account to sign in again; null adds a mailbox. */
	readonly account: { readonly id: string; readonly alias: string } | null;
	readonly mode: Account["mode"];
	readonly days: string;
	readonly alias: string;
	readonly googleApp: GoogleAppState | null;
	/** Sent as they are, so the hub's answer to a start speaks of these choices. */
	readonly sent: boolean;
}
export interface SignInProblems {
	readonly days?: string;
	readonly alias?: string;
	readonly googleApp?: string;
}

const NEW_STEPS: readonly SignInStep[] = ["access", "mailbox", "google-app", "disclosure"];
const AGAIN_STEPS: readonly SignInStep[] = ["access", "google-app", "disclosure"];

export const NEW_MAILBOX: SignInDraft = Object.freeze({
	step: "access",
	account: null,
	mode: "full",
	days: String(GMAIL_HISTORY_DAYS.initial),
	alias: "",
	googleApp: null,
	sent: false,
});
export function signInAgain({ id, alias, mode }: EmailAccount): SignInDraft {
	return { ...NEW_MAILBOX, account: { id, alias }, mode };
}
/** The choices of a sign-in that ended, for another try. */
export function sameChoices(flow: GmailFlowStatus, googleApp: GoogleAppState | null): SignInDraft {
	const { accountId, alias, historyLimitDays, mode, reconnect } = flow;
	return reconnect
		? { ...NEW_MAILBOX, account: { id: accountId, alias }, mode, googleApp }
		: { ...NEW_MAILBOX, mode, days: String(historyLimitDays), alias, googleApp };
}

/** The disclosure is always last, so nothing comes between it and Google. */
export function stepsOf({ account }: SignInDraft): readonly SignInStep[] {
	return account === null ? NEW_STEPS : AGAIN_STEPS;
}
export function move(draft: SignInDraft, by: 1 | -1): SignInDraft {
	const steps = stepsOf(draft);
	return { ...draft, step: steps[steps.indexOf(draft.step) + by] ?? draft.step };
}

function historyDays({ days }: SignInDraft): number | null {
	const count = /^[0-9]{1,3}$/.test(days.trim()) ? Number(days) : 0;
	return count >= GMAIL_HISTORY_DAYS.min && count <= GMAIL_HISTORY_DAYS.max ? count : null;
}

/** What still has to be put right at the shown step. */
export function problemsOf(draft: SignInDraft, taken: readonly string[]): SignInProblems {
	if (draft.step === "google-app")
		return draft.googleApp === null
			? { googleApp: "Choose one. If you are not sure, choose the last answer." }
			: {};
	if (draft.step !== "mailbox") return {};
	const alias = draft.alias.trim();
	return {
		...(historyDays(draft) === null
			? {
					days: `Enter a whole number from ${GMAIL_HISTORY_DAYS.min} to ${GMAIL_HISTORY_DAYS.max}.`,
				}
			: {}),
		...(alias !== "" && !Alias.safeParse(alias).success
			? { alias: "Use up to 32 small letters, digits and hyphens, and no hyphen at the start." }
			: taken.includes(alias)
				? { alias: "Another account has this name already." }
				: {}),
	};
}

/** What the hub is asked for; null while a choice is missing or wrong. */
export function startOf(draft: SignInDraft): GmailFlowStart | null {
	const agreed = { mode: draft.mode, disclosureVersion: GMAIL_DISCLOSURE_VERSION };
	if (draft.account !== null) return { ...agreed, accountId: draft.account.id };
	const historyLimitDays = historyDays(draft);
	const alias = draft.alias.trim();
	if (historyLimitDays === null || (alias !== "" && !Alias.safeParse(alias).success)) return null;
	return { ...agreed, historyLimitDays, ...(alias === "" ? {} : { alias }) };
}
