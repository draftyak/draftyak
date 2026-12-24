import type { Clock } from "../../kernel/clock.ts";
import { NativeOutboxProposals, writeNativeOutboxTarget } from "../../outbox/propose.ts";
import { isWallMs } from "../../outbox/scheduler-rules.ts";
import { isGmailSentMail } from "./readback.ts";
import type { GmailSends } from "./sent-evidence.ts";

export const GMAIL_DAILY_LIMITS: Readonly<{ personal: number; workspace: number }> = Object.freeze({
	personal: 500,
	workspace: 2_000,
});
export const GMAIL_DAILY_WARNING_SHARE = 0.8;
const DAY_MS = 86_400_000;
const MAX_DAILY_LIMIT = 100_000;
const getItem = NativeOutboxProposals.prototype.get;

/** One message of the synced mailbox, as Gmail labels it. */
export interface GmailSyncedMail {
	readonly providerId: string;
	readonly internalDate: number;
	readonly labelIds: readonly string[];
}
export interface GmailDailyUsage {
	/** Sent in the last 24 hours. */
	readonly sent: number;
	/** The most mail any 24 hours will hold once everything scheduled has gone out. */
	readonly expected: number;
	readonly limit: number;
	/** False when the synced mailbox could not be counted. */
	readonly complete: boolean;
	/** At 80% of the limit or more. */
	readonly warn: boolean;
	readonly reached: boolean;
}

/** Counts one account's mail against its daily limit over every rolling 24 hours from now on. */
export function gmailDailyUsage(input: {
	readonly now: number;
	readonly limit: number;
	readonly sentAt: readonly number[];
	readonly scheduledAt: readonly number[];
	readonly complete: boolean;
}): GmailDailyUsage {
	const { now, limit, complete } = input;
	if (!isWallMs(now) || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DAILY_LIMIT)
		throw new RangeError("Invalid Gmail daily limit");
	const sent = input.sentAt.filter((at) => at > now - DAY_MS),
		// A scheduled send whose time has passed goes out now at the earliest.
		times = [...sent, ...input.scheduledAt.map((at) => Math.max(at, now))].sort((a, b) => a - b);
	let expected = sent.length,
		start = 0;
	for (let end = 0; end < times.length; end++) {
		const at = times[end] ?? 0;
		while ((times[start] ?? at) <= at - DAY_MS) start++;
		if (at >= now) expected = Math.max(expected, end - start + 1);
	}
	return Object.freeze({
		sent: sent.length,
		expected,
		limit,
		complete,
		warn: expected >= Math.ceil(limit * GMAIL_DAILY_WARNING_SHARE),
		reached: sent.length >= limit,
	});
}

/** Start times of an account's live scheduled items, read from their authenticated rows. */
export function createGmailScheduledTimes(
	outbox: NativeOutboxProposals,
): (accountId: string) => readonly number[] {
	return (accountId) =>
		writeNativeOutboxTarget(outbox, (tx) =>
			tx
				.all<{ id: string }>(
					"SELECT id FROM main.outbox WHERE account_id=? AND schedule_kind='at' AND state IN ('PENDING_APPROVAL','APPROVED','SCHEDULED','RETRY_WAIT') ORDER BY id LIMIT 101",
					[accountId],
				)
				.flatMap(({ id }) => {
					const schedule = getItem.call(outbox, tx, id)?.snapshot.schedule;
					return schedule?.kind === "at" ? [schedule.notBefore] : [];
				}),
		);
}

/** Gathers the hub's own sends, the mailbox's sent mail and what is still scheduled. */
export function createGmailDailyUsage(options: {
	readonly sends: Pick<GmailSends, "claimedSince" | "verified">;
	/** Synced mail since a time, or undefined while the account's mail isn't synced. */
	readonly synced: (accountId: string, since: number) => readonly GmailSyncedMail[] | undefined;
	/** Start times of the account's live scheduled sends. */
	readonly scheduled: (accountId: string) => readonly number[];
	readonly limit: (accountId: string) => number;
	readonly clock: Pick<Clock, "wallMs">;
}): (accountId: string) => GmailDailyUsage {
	const { sends, synced, scheduled, limit, clock } = options;
	return (accountId) => {
		const now = clock.wallMs(),
			since = Math.max(0, now - DAY_MS),
			mail = synced(accountId, since),
			elsewhere = (mail ?? []).filter(
				(message) =>
					message.internalDate > since &&
					isGmailSentMail(message.labelIds) &&
					// The hub's own sends are already in its record.
					sends.verified(accountId, message.providerId) === undefined,
			);
		return gmailDailyUsage({
			now,
			limit: limit(accountId),
			sentAt: [
				...sends.claimedSince(accountId, since),
				...elsewhere.map((message) => message.internalDate),
			],
			scheduledAt: scheduled(accountId),
			complete: mail !== undefined,
		});
	};
}
