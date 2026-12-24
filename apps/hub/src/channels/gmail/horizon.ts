import type { AccountModeView } from "../../outbox/scheduler-rules.ts";
import type { GmailCredentialDeadline } from "./connection/google-credentials.ts";
import type { GmailDailyUsage } from "./quota-daily.ts";

/** Google ends a sign-in given to an app in Testing seven days after consent. */
export const GMAIL_TESTING_GRANT_MS: number = 7 * 86_400_000;

/** What the sign-in recorded about the account's own Google app. */
export interface GmailGrantFacts {
	readonly publishing: "testing" | "production";
	readonly consentedAt: number;
}
export type GmailScheduleWarning =
	| {
			readonly kind: "daily_limit";
			readonly expected: number;
			readonly limit: number;
			/** False while synced mail is missing, so the real count may be higher. */
			readonly complete: boolean;
	  }
	| { readonly kind: "sign_in_ends"; readonly endsAt: number };
export type GmailScheduleAdvice =
	| { readonly schedule: false; readonly reason: "read_only" | "unavailable" }
	| { readonly schedule: true; readonly warnings: readonly GmailScheduleWarning[] };

/** When the sign-in is known to end, or null when nothing says it will. */
export function gmailSignInEnd(
	grant: GmailGrantFacts | undefined,
	deadline: GmailCredentialDeadline | null,
): number | null {
	const known = [
		...(deadline === null ? [] : [deadline.invalidAt]),
		...(grant?.publishing === "testing" ? [grant.consentedAt + GMAIL_TESTING_GRANT_MS] : []),
	];
	return known.length === 0 ? null : Math.min(...known);
}

/** What to tell the owner before a send is scheduled. Warnings never stop an approved send. */
export function adviseGmailSchedule(input: {
	readonly mode: AccountModeView;
	readonly deliverBy: number;
	/** Neither is asked about an account that can't send, which may have no credential any more. */
	readonly usage: () => GmailDailyUsage;
	readonly signInEnd: () => number | null;
}): GmailScheduleAdvice {
	const { mode, deliverBy } = input;
	if (mode !== "full")
		return Object.freeze({
			schedule: false,
			reason: mode === "read_only" ? "read_only" : "unavailable",
		});
	const usage = input.usage(),
		endsAt = input.signInEnd(),
		warnings: GmailScheduleWarning[] = [];
	if (usage.warn)
		warnings.push(
			Object.freeze({
				kind: "daily_limit",
				expected: usage.expected,
				limit: usage.limit,
				complete: usage.complete,
			}),
		);
	if (endsAt !== null && endsAt <= deliverBy)
		warnings.push(Object.freeze({ kind: "sign_in_ends", endsAt }));
	return Object.freeze({ schedule: true, warnings: Object.freeze(warnings) });
}
