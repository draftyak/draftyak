import type { SyncPage, SyncRequest } from "@draftyak/protocol/channel-v1";
import type { GmailBodies } from "../channels/gmail/body.ts";
import {
	applyGmailRead,
	type GmailMessageLease,
	releaseGmailRead,
} from "../channels/gmail/body-read.ts";
import { gmailPagePosition } from "../channels/gmail/cursor.ts";
import type { GmailAccountTask, GmailTaskStep } from "../channels/gmail/job.ts";
import { GMAIL_LISTING_UNITS } from "../channels/gmail/sync.ts";
import {
	type GmailChannelError,
	type GmailSyncServices,
	runGmailCall,
	transact,
} from "../channels/gmail/sync-binding.ts";
import type { GmailReadReservation } from "../channels/gmail/sync-budget.ts";
import { type JobLease, JobQueue } from "../jobs/queue.ts";
import { newId } from "../kernel/ids.ts";
import type { SqlTransaction } from "../store/store.ts";
import type { MetadataAccountRef } from "./apply.ts";
import { NativeSyncCursors, SYNC_MAX_PAGES } from "./cursors.ts";
import {
	GmailRescanCheck,
	type GmailRescanNotes,
	noteGmailRescan,
	openGmailRescan,
	pauseGmailRescan,
} from "./gmail-rescan.ts";
import { checkedSyncPage } from "./pages.ts";
import { storedAs } from "./stored-as.ts";

/** One page of the listing, and the job it is asked for with. */
interface OlderPage extends GmailMessageLease {
	readonly scanId: string;
	readonly number: number;
	readonly request: Exclude<SyncRequest, { readonly mode: "delta" }>;
}

const current = NativeSyncCursors.prototype.current;
const enqueueJob = JobQueue.prototype.enqueue;
const claimJob = JobQueue.prototype.claim;
const renewJob = JobQueue.prototype.renew;

const NOTE_BATCH = 5_000;
const CALL_DEADLINE_MS = 120_000;
const STALE_MS = 5_000;
const WORKED: GmailTaskStep = Object.freeze({ worked: true, waitMs: 0 });
const TRANSIENT: GmailChannelError = Object.freeze({ code: "TRANSIENT" });
const idle = (waitMs: number): GmailTaskStep => Object.freeze({ worked: false, waitMs });

function refuse(): never {
	throw new Error("Gmail listing refused");
}

/** What a page says of mail that is stored already. Mail that isn't stays unknown. */
function labelsOf({ changes }: SyncPage) {
	return changes.map((change) => {
		if (change.kind !== "email.message") return refuse();
		const { labelIds, providerId, threadId } = change;
		return { kind: "email.labels" as const, providerId, threadId, labelIds };
	});
}

/** Notes some more of the stored messages from before the pass, in the order of their IDs. */
function note(
	sql: SqlTransaction,
	account: MetadataAccountRef,
	{ scanId, since }: GmailRescanNotes,
): GmailTaskStep {
	const { accountId } = account;
	const { changes } = sql.run(
		`INSERT INTO main.gmail_rescan_checks(account_id,message_id)
 SELECT account_id,id FROM main.content_messages INDEXED BY content_messages_page
 WHERE account_id=? AND generation=? AND internal_date<? AND id>coalesce(
  (SELECT max(message_id) FROM main.gmail_rescan_checks WHERE account_id=? AND tries=0),'')
 ORDER BY id LIMIT ?`,
		[accountId, storedAs(sql, account).generation, since, accountId, NOTE_BATCH],
	);
	if (changes < NOTE_BATCH)
		sql.run("UPDATE main.gmail_rescans SET older_pages=0 WHERE account_id=? AND scan_id=?", [
			accountId,
			scanId,
		]);
	return WORKED;
}

/**
 * Lists the stored mail from before a pass as well, once everything else has been done: its changes
 * are lost with the history. What the listing leaves out is asked about one by one after it.
 */
export class GmailOlderMail implements GmailAccountTask {
	readonly #services: GmailSyncServices;
	readonly #bodies: Pick<GmailBodies, "background">;
	readonly #check: GmailRescanCheck;
	constructor(services: GmailSyncServices, bodies: Pick<GmailBodies, "background">) {
		this.#services = services;
		this.#bodies = bodies;
		this.#check = new GmailRescanCheck(services, true);
	}

	step(account: MetadataAccountRef, signal: AbortSignal): Promise<GmailTaskStep> {
		return this.#bodies.background(account, signal, async (either) => {
			const page = this.#next(account);
			if (page === undefined) return this.#check.step(account, either);
			return "worked" in page ? page : this.#list(account, page, either);
		});
	}

	/** The page to ask for now, or undefined while nothing has to be listed. */
	#next(account: MetadataAccountRef): OlderPage | GmailTaskStep | undefined {
		const { budget, cursors, database, jobs } = this.#services;
		const { accountId } = account;
		let reservation: GmailReadReservation | undefined;
		try {
			return transact(database, (scope, sql) => {
				const scan = openGmailRescan(this.#services, scope, sql, account);
				if ("worked" in scan) return scan;
				const { olderCursor: cursor, olderPages: number, olderSince: since, scanId } = scan;
				if (since === null || since === scan.since) return undefined;
				if (number === null) return note(sql, account, scan);
				const left = "SELECT 1 FROM main.gmail_rescan_checks WHERE account_id=? LIMIT 1";
				if (!sql.get(left, [accountId])) return undefined;
				// It stays at the estimate, so there is never more than one such page a minute.
				reservation = budget.reserve(accountId, "background", GMAIL_LISTING_UNITS);
				if (!reservation) return idle(budget.waitMs(accountId, "background", GMAIL_LISTING_UNITS));
				const { checkpoint, ownerId } = current.call(cursors, scope, account);
				const job = { id: newId(), accountId, ownerId, refId: scanId };
				enqueueJob.call(jobs, scope, { ...job, kind: "sync", maxAttempts: 1 });
				const lease = claimJob.call(jobs, scope, accountId, job.id) ?? refuse();
				const request = { mode: "resync" as const, since, ...(cursor === null ? {} : { cursor }) };
				return { scanId, number, request, checkpoint, lease };
			});
		} catch {
			reservation?.settle(0);
			return idle(STALE_MS);
		}
	}

	async #list(
		account: MetadataAccountRef,
		page: OlderPage,
		signal: AbortSignal,
	): Promise<GmailTaskStep> {
		const { channel, clock, cursors, database, jobs } = this.#services;
		let { lease } = page;
		const reply = await runGmailCall({
			clock,
			deadlineMs: CALL_DEADLINE_MS,
			signal,
			renew: () => {
				lease = transact(database, (scope) => {
					current.call(cursors, scope, account);
					return renewJob.call(jobs, scope, lease);
				});
			},
			call: (abort) =>
				channel.sync({ account, jobId: lease.job.id, request: page.request, signal: abort }),
		});
		if (reply.kind === "result") return this.#store(account, page, lease, reply.value);
		releaseGmailRead(this.#services, lease);
		if (reply.kind === "cancelled") return idle(0);
		return reply.kind === "stale" ? idle(STALE_MS) : this.#postpone(account, page, reply.error);
	}

	/** Stores a page together with the place it got to, so that a restart goes on from there. */
	#store(
		account: MetadataAccountRef,
		page: OlderPage,
		lease: JobLease,
		untrusted: unknown,
	): GmailTaskStep {
		const { checkpoint, number, request, scanId } = page;
		const { accountId } = account;
		try {
			const listed = checkedSyncPage(untrusted);
			// What an endless listing never gets to is asked about one by one as well.
			const over =
				gmailPagePosition(listed, request, null) !== null || number + 1 >= SYNC_MAX_PAGES;
			const labels = labelsOf(listed);
			transact(this.#services.database, (scope, sql) => {
				applyGmailRead(this.#services, scope, account, { checkpoint, lease }, ...labels);
				const { generation } = storedAs(sql, account);
				for (const { providerId } of labels)
					sql.run(
						`DELETE FROM main.gmail_rescan_checks WHERE account_id=? AND tries=0 AND message_id=
 (SELECT id FROM main.content_messages WHERE account_id=? AND generation=? AND provider_id=?)`,
						[accountId, accountId, generation, providerId],
					);
				const { changes } = sql.run(
					`UPDATE main.gmail_rescans SET since=coalesce(?,since),older_cursor=?,older_pages=?,
 attempts=0,next_at=0 WHERE account_id=? AND scan_id=?`,
					[over ? request.since : null, over ? null : listed.cursor, number + 1, accountId, scanId],
				);
				if (changes !== 1) refuse();
			});
			return WORKED;
		} catch {
			releaseGmailRead(this.#services, lease);
			return this.#postpone(account, page, TRANSIENT);
		}
	}

	/** Asks again later, and from the beginning once the plugin no longer knows the place. */
	#postpone(
		account: MetadataAccountRef,
		{ scanId }: OlderPage,
		{ code, retryAfterMs }: GmailChannelError,
	): GmailTaskStep {
		const { accountId } = account;
		return noteGmailRescan(this.#services, account, scanId, (sql, { attempts }) => {
			if (code === "CURSOR_EXPIRED")
				sql.run("UPDATE main.gmail_rescans SET older_cursor=NULL WHERE account_id=?", [accountId]);
			return pauseGmailRescan(sql, this.#services, accountId, attempts, retryAfterMs);
		});
	}
}
