import { canonicalAddress } from "@draftyak/mime";
import type { NativeAccounts } from "../../accounts/records.ts";
import { isGmailSentMail } from "../../outbox/gmail-send-data.ts";
import {
	type AccountModes,
	type ChannelHooks,
	type PreclaimObservation,
	type PreclaimTarget,
	type PreflightResult,
	type PreflightTarget,
	SchedulerError,
} from "../../outbox/scheduler-ports.ts";
import { PRECLAIM_TIMEOUT_MS, PREFLIGHT_TIMEOUT_MS } from "../../outbox/scheduler-rules.ts";
import type { HubStore } from "../../store/store.ts";
import { isOwnAddress } from "../../sync/own-mail.ts";
import { readProfileAddress } from "./connection/google-oauth.ts";
import { decodeGmailThread, type GmailMessageFacts, gmailAddressList } from "./readback.ts";
import type { GmailReader, GmailReadFailure } from "./readback-http.ts";

/** An access token this fresh outlives the claim and the send that follow the read. */
const CLAIM_REFRESH_AHEAD_MS = 5 * 60_000;
/** Covers the 15 minutes left until the window opens, and the send itself. */
const PREFLIGHT_REFRESH_AHEAD_MS = 30 * 60_000;

/** The connected account as the hub stores it now. */
export interface GmailAccountFacts extends AccountModes {
	address(accountId: string): string | undefined;
}

export function createGmailAccountFacts(options: {
	readonly store: HubStore;
	readonly accounts: NativeAccounts;
	readonly ownerUserId: string;
}): GmailAccountFacts {
	const { store, accounts, ownerUserId } = options;
	const current = (accountId: string) => {
		try {
			const account = store.write((tx) =>
				accounts.getInTransaction(tx, ownerUserId, accountId),
			)?.account;
			return account?.channel === "email" && account.status === "active" ? account : undefined;
		} catch {
			return undefined;
		}
	};
	return Object.freeze({
		mode: (accountId: string) => current(accountId)?.mode ?? "unavailable",
		address(accountId: string): string | undefined {
			const address = current(accountId)?.address;
			return address === undefined ? undefined : canonicalAddress(address);
		},
	});
}

/**
 * True only for mail Gmail sent from this account's own address. Everything else in the thread,
 * mail scheduled in Gmail included, counts as inbound and can only hold a send.
 */
export function isGmailOutbound(message: GmailMessageFacts, address: string): boolean {
	const [from = "", ...others] = message.header("From"),
		[sender, ...more] = gmailAddressList(from) ?? [];
	return (
		isGmailSentMail(message.labelIds) &&
		sender !== undefined &&
		others.length + more.length === 0 &&
		isOwnAddress(sender, address)
	);
}

/** Gmail's digits for the newest inbound message, or null when the thread has none. */
export function newestGmailInbound(
	messages: readonly GmailMessageFacts[],
	address: string,
): string | null {
	let newest: string | null = null;
	for (const message of messages) {
		// Only Gmail labels a draft, so this is the owner's own unsent text.
		if (message.labelIds.includes("DRAFT") || isGmailOutbound(message, address)) continue;
		if (newest === null || Number(message.internalDate) > Number(newest))
			newest = message.internalDate;
	}
	return newest;
}

/**
 * The scheduler's Gmail hooks. Each call makes one bounded read with a refreshed sign-in, outside
 * any write transaction, and reports what Gmail shows now. Neither can admit a send.
 */
export function createGmailChannelHooks(options: {
	readonly reader: GmailReader;
	readonly accounts: Pick<GmailAccountFacts, "address">;
	/** False once Google has ended the sign-in. */
	readonly isSignedIn: (accountId: string) => boolean;
	/** True once the account reached its daily sending limit. */
	readonly dailyLimitReached: (accountId: string) => boolean;
}): Required<ChannelHooks> {
	const { reader, accounts, isSignedIn, dailyLimitReached } = options,
		isMailbox = (json: unknown, address: string): boolean => {
			const found = readProfileAddress(json);
			return found !== undefined && canonicalAddress(found) === address;
		};

	async function preclaim(
		target: PreclaimTarget,
		signal: AbortSignal,
	): Promise<PreclaimObservation> {
		const { readId, accountId, kind, conversationId } = target,
			threadId = target.email?.threadId,
			address = accounts.address(accountId);
		if (kind !== "email" || address === undefined) throw new SchedulerError("SCHEDULER_DATA");
		const answer = await reader.read(
			accountId,
			threadId === undefined ? { kind: "profile" } : { kind: "thread", id: threadId },
			signal,
			{
				lane: "claim",
				readId,
				refreshAheadMs: CLAIM_REFRESH_AHEAD_MS,
				timeoutMs: PRECLAIM_TIMEOUT_MS,
			},
		);
		if (!answer.ok || answer.date === null) throw new SchedulerError("SCHEDULER_DATA");
		const { date } = answer,
			facts = "unchanged";
		if (threadId === undefined) {
			if (!isMailbox(answer.json, address)) throw new SchedulerError("SCHEDULER_DATA");
			// A conversation without its Gmail thread could hide a reply.
			const complete = conversationId === null;
			return Object.freeze({ date, complete, facts, newestInbound: null });
		}
		const messages = decodeGmailThread(answer.json, threadId);
		return Object.freeze({
			date,
			complete: messages !== undefined,
			facts,
			newestInbound: messages === undefined ? null : newestGmailInbound(messages, address),
		});
	}

	const FAILURES: Readonly<
		Record<GmailReadFailure, Extract<PreflightResult, { ok: false }>["failure"]>
	> = {
		auth: "auth",
		malformed: "probe",
		not_found: "probe",
		quota: "quota",
		rejected: "probe",
		unavailable: "unavailable",
	};
	async function preflight(
		{ readId, accountId }: PreflightTarget,
		signal: AbortSignal,
	): Promise<PreflightResult> {
		const failed = (failure: Extract<PreflightResult, { ok: false }>["failure"]) =>
				Object.freeze({ ok: false as const, failure }),
			address = accounts.address(accountId);
		if (address === undefined || !isSignedIn(accountId)) return failed("auth");
		const answer = await reader.read(accountId, { kind: "profile" }, signal, {
			lane: "claim",
			readId,
			refreshAheadMs: PREFLIGHT_REFRESH_AHEAD_MS,
			timeoutMs: PREFLIGHT_TIMEOUT_MS,
		});
		if (!answer.ok) return failed(FAILURES[answer.failure]);
		if (!isMailbox(answer.json, address)) return failed("probe");
		if (answer.date === null) return failed("clock");
		if (dailyLimitReached(accountId)) return failed("quota");
		return Object.freeze({ ok: true, date: answer.date });
	}
	return Object.freeze({ preclaim, preflight });
}
