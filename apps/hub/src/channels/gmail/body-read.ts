import type {
	BlobRef,
	EmailMessageChange,
	NormalizedChange,
} from "@draftyak/protocol/normalized-change";
import { NativeAccounts } from "../../accounts/records.ts";
import type { WorkScope } from "../../jobs/database.ts";
import { type JobLease, JobQueue } from "../../jobs/queue.ts";
import { fields, id, integer } from "../../jobs/values.ts";
import { newId } from "../../kernel/ids.ts";
import type { JsonMemberWriter } from "../../plugins/broker/blob/projection.ts";
import {
	type MetadataAccountRef,
	type MetadataCheckpoint,
	NativeMetadataStore,
} from "../../sync/apply.ts";
import { NativeSyncCursors } from "../../sync/cursors.ts";
import { NativeSyncEngine } from "../../sync/engine.ts";
import { checkedSyncPage } from "../../sync/pages.ts";
import { storedAs } from "../../sync/stored-as.ts";
import {
	type GmailChannelError,
	type GmailSyncServices,
	runGmailCall,
	transact,
} from "./sync-binding.ts";
import { GMAIL_READ_UNITS, type GmailReadLane } from "./sync-budget.ts";

export type GmailMessageBody = EmailMessageChange & { readonly raw: BlobRef };

/** The read's job, which stays claimed until its result is stored or it is given up. */
export interface GmailMessageLease {
	readonly lease: JobLease;
	readonly checkpoint: MetadataCheckpoint;
}

export type GmailMessageRead =
	| ({ readonly kind: "found"; readonly message: GmailMessageBody } & GmailMessageLease)
	/** Gmail itself said that it no longer has the message. */
	| ({ readonly kind: "gone"; readonly providerId: string } & GmailMessageLease)
	| { readonly kind: "failed"; readonly error: GmailChannelError }
	/** The hub no longer holds the message, or nobody opened it and it is older than the history. */
	| { readonly kind: "missing" | "outside" }
	| { readonly kind: "wait"; readonly waitMs: number }
	/** The account or its mailbox changed; nothing the call returned may be used. */
	| { readonly kind: "stale" }
	| { readonly kind: "cancelled" };

export interface GmailMessageReadOptions {
	readonly lane: GmailReadLane;
	/** Reads a message that is older than the account's history too. One that is opened always is. */
	readonly anyAge?: boolean;
	readonly signal: AbortSignal;
	readonly openRaw: () => JsonMemberWriter;
}

interface Target {
	readonly providerId: string;
	readonly afterId: string | null;
	readonly checkpoint: MetadataCheckpoint;
}

const getAccount = NativeAccounts.prototype.get;
const current = NativeSyncCursors.prototype.current;
const claimMessage = NativeSyncEngine.prototype.claimMessage;
const applyPage = NativeMetadataStore.prototype.applyPage;
const renewJob = JobQueue.prototype.renew;
const cancelJob = JobQueue.prototype.cancel;

const DAY_MS = 86_400_000;
/** A large message may take long on a slow line, so only one that stands still is given up. */
const CALL_SILENCE_MS = 45_000;
export const GMAIL_BODY_TOTAL_MS = 600_000;
const BUSY_MS = 1_000;
export const GMAIL_BODY_UNITS: number = GMAIL_READ_UNITS.metadata + GMAIL_READ_UNITS.raw;
const TRANSIENT: GmailMessageRead = Object.freeze({
	kind: "failed",
	error: Object.freeze({ code: "TRANSIENT" }),
});
const STALE: GmailMessageRead = Object.freeze({ kind: "stale" });
const CANCELLED: GmailMessageRead = Object.freeze({ kind: "cancelled" });
const MISSING: GmailMessageRead = Object.freeze({ kind: "missing" });
const OUTSIDE: GmailMessageRead = Object.freeze({ kind: "outside" });
const wait = (waitMs: number): GmailMessageRead => Object.freeze({ kind: "wait", waitMs });

function checkedBody(untrusted: unknown, providerId: string): GmailMessageBody | undefined {
	try {
		const { message } = fields(untrusted, ["message"]);
		const [change] = checkedSyncPage({ changes: [message], cursor: "body", more: false }).changes;
		if (change?.kind !== "email.message" || change.providerId !== providerId) return undefined;
		const { raw } = change;
		return raw && "ref" in raw ? { ...change, raw } : undefined;
	} catch {
		return undefined;
	}
}

function target(
	services: GmailSyncServices,
	ref: MetadataAccountRef,
	messageId: string,
	anyAge: boolean,
): Target | "missing" | "outside" {
	const { accounts, clock, cursors, database } = services;
	return transact(database, (scope, sql) => {
		const { ownerId, checkpoint } = current.call(cursors, scope, ref);
		const row = sql.get<{ providerId: string; internalDate: number; afterId: string | null }>(
			`SELECT m.provider_id AS providerId,m.internal_date AS internalDate,
 (SELECT max(p.id) FROM main.content_messages p
  WHERE p.account_id=m.account_id AND p.generation=m.generation AND p.id<m.id) AS afterId
 FROM main.content_messages m WHERE m.id=? AND m.account_id=? AND m.generation=? AND m.user_id=?`,
			[id(messageId), ref.accountId, storedAs(sql, ref).generation, ownerId],
		);
		if (row === undefined) return "missing";
		const account = getAccount.call(accounts, scope, ownerId, ref.accountId)?.account;
		const since = integer(clock.wallMs()) - integer(account?.historyLimitDays, 1) * DAY_MS;
		// The limit is for what the hub fetches by itself. The owner may open any mail in the lists.
		if (!anyAge && row.internalDate < since) return "outside";
		return { providerId: row.providerId, afterId: row.afterId, checkpoint };
	});
}

/** Ends a read's job without storing anything, also when a refused write has used its lease up. */
export function releaseGmailRead(services: GmailSyncServices, lease: JobLease): void {
	try {
		transact(services.database, (scope) => cancelJob.call(services.jobs, scope, lease.job.id));
	} catch {
		// The database is closed; the job recovers once its lease has run out.
	}
}

/** Stores the changes a read proved, together with its job. The mailbox position stays put. */
export function applyGmailRead(
	services: GmailSyncServices,
	scope: WorkScope,
	ref: MetadataAccountRef,
	{ checkpoint, lease }: GmailMessageLease,
	...changes: readonly NormalizedChange[]
): void {
	const { cursor, revision } = checkpoint;
	if (cursor === null) throw new Error("Gmail mailbox has no position");
	applyPage.call(services.metadata, scope, lease, {
		...ref,
		expectedCursor: cursor,
		expectedRevision: revision,
		cursor,
		changes,
	});
}

/** Tells of every piece of the message that arrives. */
function watched(writer: JsonMemberWriter, arrived: () => void): JsonMemberWriter {
	return Object.freeze({
		...writer,
		write: (bytes, signal) => {
			if (bytes.length > 0) arrived();
			return writer.write(bytes, signal);
		},
	} satisfies JsonMemberWriter);
}

/** Reads one stored message from Gmail through the plugin, as the account's one running job. */
export async function readGmailMessage(
	services: GmailSyncServices,
	ref: MetadataAccountRef,
	messageId: string,
	options: GmailMessageReadOptions,
): Promise<GmailMessageRead> {
	const { budget, channel, clock, cursors, database, engine, jobs } = services;
	const { lane, anyAge = lane === "body", openRaw, signal } = options;
	if (signal.aborted) return CANCELLED;
	let found: Target | "missing" | "outside";
	try {
		found = target(services, ref, messageId, anyAge);
	} catch {
		return STALE;
	}
	if (found === "missing") return MISSING;
	if (found === "outside") return OUTSIDE;
	const { afterId, checkpoint, providerId } = found;
	const reservation = budget.reserve(ref.accountId, lane, GMAIL_BODY_UNITS);
	if (!reservation) return wait(budget.waitMs(ref.accountId, lane, GMAIL_BODY_UNITS));
	const jobId = newId();
	let lease: JobLease;
	try {
		const claimed = claimMessage.call(engine, ref, {
			jobId,
			messageId,
			expectedCheckpoint: checkpoint,
			afterId,
			limit: 1,
			maxAttempts: 1,
			anyAge,
		});
		if (!claimed) {
			reservation.settle(0);
			transact(database, (scope) => cancelJob.call(jobs, scope, jobId));
			return wait(BUSY_MS);
		}
		lease = claimed;
	} catch {
		reservation.settle(0);
		return STALE;
	}
	const reply = await runGmailCall({
		clock,
		deadlineMs: CALL_SILENCE_MS,
		// The mailbox's sync waits meanwhile, which a message that nobody opened isn't worth.
		totalMs: lane === "background" ? CALL_SILENCE_MS : GMAIL_BODY_TOTAL_MS,
		signal,
		renew: () => {
			lease = transact(database, (scope) => {
				current.call(cursors, scope, ref);
				return renewJob.call(jobs, scope, lease);
			});
		},
		call: (abort, progressed) =>
			channel.body({
				account: ref,
				jobId,
				message: Object.freeze({ kind: "email", providerId }),
				openRaw: () => watched(openRaw(), progressed),
				signal: abort,
			}),
	});
	if ("units" in reply && reply.units !== undefined) reservation.settle(reply.units);
	if (reply.kind === "result") {
		const message = checkedBody(reply.value, providerId);
		if (message) return Object.freeze({ kind: "found", message, lease, checkpoint });
	} else if (reply.kind === "error" && reply.error.code === "NOT_FOUND")
		return Object.freeze({ kind: "gone", providerId, lease, checkpoint });
	releaseGmailRead(services, lease);
	if (reply.kind === "stale") return STALE;
	if (reply.kind === "cancelled") return CANCELLED;
	return reply.kind === "error" ? Object.freeze({ kind: "failed", error: reply.error }) : TRANSIENT;
}
