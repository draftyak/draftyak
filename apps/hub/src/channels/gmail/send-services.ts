import type { NativeAccounts } from "../../accounts/records.ts";
import type { AuditChain } from "../../audit/chain.ts";
import type { CredentialVault } from "../../credentials/vault.ts";
import { systemClock, type TimerClock } from "../../kernel/clock.ts";
import type { MasterKey } from "../../kernel/master-key.ts";
import type { NativeHttpSendTransport } from "../../outbox/http-send.ts";
import type { NativeOutboxProposals } from "../../outbox/propose.ts";
import type { AccountModes, ChannelHooks } from "../../outbox/scheduler-ports.ts";
import type { SendTicketLedger } from "../../outbox/tickets.ts";
import type { EgressPolicy } from "../../plugins/broker/network/index.ts";
import type { HubStore } from "../../store/store.ts";
import type { GmailCredentials } from "./connection/google-credentials.ts";
import {
	adviseGmailSchedule,
	type GmailGrantFacts,
	type GmailScheduleAdvice,
	gmailSignInEnd,
} from "./horizon.ts";
import { createGmailAccountFacts, createGmailChannelHooks } from "./preclaim.ts";
import { GmailPacing, GmailUnitBudget } from "./quota.ts";
import {
	createGmailDailyUsage,
	createGmailScheduledTimes,
	type GmailSyncedMail,
} from "./quota-daily.ts";
import { createGmailReader } from "./readback-http.ts";
import { createGmailReconciler, type GmailReconciler } from "./reconcile.ts";
import { createGmailSender, type GmailSender } from "./send.ts";
import { GmailSends } from "./sent-evidence.ts";

export interface GmailSendingOptions {
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly vault: CredentialVault;
	readonly masterKey: MasterKey;
	readonly accounts: NativeAccounts;
	readonly ownerUserId: string;
	readonly credentials: Pick<GmailCredentials, "refresh" | "deadline">;
	readonly outbox: NativeOutboxProposals;
	readonly ledger: SendTicketLedger;
	/** Shared with the other channels; its owner drains it after this one is closed. */
	readonly transport: NativeHttpSendTransport;
	readonly networkPolicy: EgressPolicy;
	/** The owner's limit for one account; GMAIL_DAILY_LIMITS holds the defaults. */
	readonly dailyLimit: (accountId: string) => number;
	/** Synced mail since a time, or undefined while the account's mail isn't synced. */
	readonly synced: (accountId: string, since: number) => readonly GmailSyncedMail[] | undefined;
	/** What the sign-in recorded about the account's Google app, when it did. */
	readonly grant: (accountId: string) => GmailGrantFacts | undefined;
	readonly clock?: TimerClock;
}
/** What a claim, an executor and the scheduler use to send from Gmail accounts. */
export interface GmailSending {
	readonly sends: GmailSends;
	readonly sender: GmailSender;
	readonly hooks: Required<ChannelHooks>;
	readonly modes: AccountModes;
	readonly pacing: GmailPacing;
	readonly reconciler: GmailReconciler;
	/** What to tell the owner before a send is scheduled. */
	advise(accountId: string, deliverBy: number): GmailScheduleAdvice;
	/** Ends the running sends and reads, then forgets the key. */
	close(): Promise<void>;
}

/** Builds the Gmail send services once per hub, so every part shares one budget and one pace. */
export function createGmailSending(options: GmailSendingOptions): GmailSending {
	const { store, audit, vault, masterKey, credentials, ledger, transport, networkPolicy } = options,
		clock = options.clock ?? systemClock,
		accounts = createGmailAccountFacts(options),
		budget = new GmailUnitBudget(clock),
		reader = createGmailReader({
			store,
			vault,
			refresh: credentials.refresh,
			networkPolicy,
			budget,
			clock,
		}),
		sends = new GmailSends(store, audit, vault, masterKey, clock),
		pacing = new GmailPacing(clock, (accountId) => sends.lastActivity(accountId)),
		usage = createGmailDailyUsage({
			sends,
			synced: options.synced,
			scheduled: createGmailScheduledTimes(options.outbox),
			limit: options.dailyLimit,
			clock,
		}),
		signInDeadline = (accountId: string) => credentials.deadline(accountId),
		sender = createGmailSender({
			ledger,
			transport,
			sends,
			reader,
			modes: accounts,
			budget,
			pacing,
			clock,
		});
	return Object.freeze({
		sends,
		sender,
		hooks: createGmailChannelHooks({
			reader,
			accounts,
			signInDeadline,
			dailyLimitReached: (accountId) => usage(accountId).reached,
		}),
		modes: accounts,
		pacing,
		reconciler: createGmailReconciler({ reader, sends, clock }),
		advise: (accountId: string, deliverBy: number) =>
			adviseGmailSchedule({
				mode: accounts.mode(accountId),
				deliverBy,
				usage: usage(accountId),
				signInEnd: gmailSignInEnd(options.grant(accountId), signInDeadline(accountId)),
			}),
		async close(): Promise<void> {
			await sender.drain();
			await reader.drain();
			sends.destroy();
		},
	});
}
