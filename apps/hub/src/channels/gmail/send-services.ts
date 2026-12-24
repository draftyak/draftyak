import type { SendChannel, SendChannelParts } from "../../lifecycle/send-path.ts";
import type { SendIssue } from "../../outbox/claim.ts";
import type { SqlTransaction } from "../../store/store.ts";
import type { GmailCredentials } from "./connection/google-credentials.ts";
import {
	adviseGmailSchedule,
	type GmailGrantFacts,
	type GmailScheduleAdvice,
	gmailSignInEnd,
} from "./horizon.ts";
import { createGmailAccountFacts, createGmailChannelHooks } from "./preclaim.ts";
import { GmailUnitBudget, type GmailUnits } from "./quota.ts";
import { createGmailDailyCount, type GmailSyncedMail } from "./quota-daily.ts";
import { createGmailReader } from "./readback-http.ts";
import { startGmailReconciler } from "./reconcile.ts";
import { createGmailSender } from "./send.ts";
import { GmailSends } from "./sent-evidence.ts";

/** What the send path can't give. */
export interface GmailSendOptions {
	readonly credentials: Pick<GmailCredentials, "refresh" | "deadline">;
	/** The owner's limit for one account; GMAIL_DAILY_LIMITS holds the defaults. */
	readonly dailyLimit: (accountId: string) => number;
	/** Synced mail since a time, or undefined while the account's mail isn't synced. */
	readonly synced: (accountId: string, since: number) => readonly GmailSyncedMail[] | undefined;
	/** What the sign-in recorded about the account's Google app, when it did. */
	readonly grant: (accountId: string) => GmailGrantFacts | undefined;
	/** The account's units for reading, shared with everything else that reads the mailbox. */
	readonly readUnits: GmailUnits;
}
export interface GmailSendChannel extends SendChannel {
	/** What to tell the owner before a send is scheduled. */
	advise(accountId: string, deliverBy: number): GmailScheduleAdvice;
}

/** Sending through Gmail, for the `email` channel of the hub's send path. */
export function createGmailSendChannel(
	options: GmailSendOptions,
): (parts: SendChannelParts) => GmailSendChannel {
	const { credentials, dailyLimit, synced, grant, readUnits } = options;
	return (parts) => {
		const { store, vault, ledger, attempts, transport, outbox, networkPolicy, gate, clock } = parts,
			accounts = createGmailAccountFacts(parts),
			sends = new GmailSends(parts),
			reader = createGmailReader({
				store,
				vault,
				refresh: credentials.refresh,
				networkPolicy,
				units: readUnits,
				clock,
			}),
			daily = createGmailDailyCount({ sends, outbox, synced, limit: dailyLimit, clock });
		function isSignedIn(accountId: string): boolean {
			try {
				return credentials.deadline(accountId) === null;
			} catch {
				return false;
			}
		}
		const modes = Object.freeze({
				mode: (accountId: string) =>
					isSignedIn(accountId) ? accounts.mode(accountId) : "unavailable",
			}),
			reconciler = startGmailReconciler({ reader, sends, gate, clock });
		return Object.freeze({
			sender: createGmailSender({
				ledger,
				attempts,
				transport,
				sends,
				units: new GmailUnitBudget(clock),
				isAllowed: (accountId, attemptId) =>
					modes.mode(accountId) === "full" && !daily.reached(accountId, attemptId),
				clock,
			}),
			hooks: createGmailChannelHooks({
				reader,
				accounts,
				isSignedIn,
				dailyLimitReached: (accountId) => daily.reached(accountId),
			}),
			issue: (tx: SqlTransaction, issue: SendIssue) => sends.issue(tx, issue),
			modes,
			refresh: credentials.refresh,
			advise: (accountId: string, deliverBy: number) =>
				adviseGmailSchedule({
					mode: accounts.mode(accountId),
					deliverBy,
					usage: () => daily.usage(accountId),
					signInEnd: () => gmailSignInEnd(grant(accountId), credentials.deadline(accountId)),
				}),
			async close(): Promise<void> {
				await reconciler.close();
				await reader.drain();
				sends.destroy();
			},
		});
	};
}
