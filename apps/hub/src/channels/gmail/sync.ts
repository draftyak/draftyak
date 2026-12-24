import type { SyncPage } from "@draftyak/protocol/channel-v1";
import { NativeAccounts } from "../../accounts/records.ts";
import { JOB_MAX_ATTEMPTS, type JobLease, JobQueue } from "../../jobs/queue.ts";
import { integer } from "../../jobs/values.ts";
import { newId } from "../../kernel/ids.ts";
import type { SqlTransaction } from "../../store/store.ts";
import type { MetadataAccountRef } from "../../sync/apply.ts";
import { NativeSyncCursors, type SyncScan, type SyncScanRef } from "../../sync/cursors.ts";
import { NativeSyncEngine, type PreparedSyncPage } from "../../sync/engine.ts";
import { recordGmailRescan } from "../../sync/gmail-rescan.ts";
import { checkedSyncPage, NativeSyncPages } from "../../sync/pages.ts";
import { GMAIL_HISTORY_DAYS } from "./connection/flow-values.ts";
import {
	advanceGmailSyncState,
	GmailPageError,
	type GmailSyncPosition,
	gmailPagePosition,
	readGmailSyncState,
} from "./cursor.ts";
import {
	type GmailChannelError,
	type GmailSyncServices,
	runGmailCall,
	transact,
} from "./sync-binding.ts";
import { GMAIL_READ_UNITS } from "./sync-budget.ts";

/** What one step did. At most one page is asked for, and at most one is stored. */
export type GmailSyncStep =
	| { readonly kind: "page"; readonly more: boolean; readonly changes: number }
	/** The position had expired, so a bounded rescan of the configured history has begun. */
	| { readonly kind: "rescan" }
	/** The quota, or another job of this account, has to free up first. */
	| { readonly kind: "wait"; readonly waitMs: number }
	| { readonly kind: "failed"; readonly error: GmailChannelError }
	/** The account, its generation or the scan changed; nothing of the page was stored. */
	| { readonly kind: "stale" }
	| { readonly kind: "cancelled" };

interface OpenScan {
	readonly scan: SyncScan;
	readonly key: GmailSyncPosition;
	/** The mailbox position the last complete pass reached. */
	readonly reached: string | null;
}

const getAccount = NativeAccounts.prototype.get;
const enqueueJob = JobQueue.prototype.enqueue;
const current = NativeSyncCursors.prototype.current;
const activeScan = NativeSyncCursors.prototype.active;
const createScan = NativeSyncCursors.prototype.create;
const checkScan = NativeSyncCursors.prototype.check;
const retireStranded = NativeSyncCursors.prototype.retireStranded;
const claimPage = NativeSyncEngine.prototype.claim;
const preparePage = NativeSyncEngine.prototype.preparePage;
const renewPage = NativeSyncEngine.prototype.renew;
const retryPage = NativeSyncEngine.prototype.retry;
const cancelScan = NativeSyncEngine.prototype.cancel;
const resyncScan = NativeSyncEngine.prototype.resync;
const recordPage = NativeSyncPages.prototype.record;

const DAY_MS = 86_400_000;
const CALL_DEADLINE_MS = 120_000;
const BUSY_MS = 1_000;
// An unchanged mailbox reuses its open scan and job this often before they are closed.
const QUIET_ATTEMPTS = 15;
const HISTORY_UNITS = GMAIL_READ_UNITS.history + GMAIL_READ_UNITS.metadata;
const LISTING_UNITS =
	GMAIL_READ_UNITS.profile + GMAIL_READ_UNITS.list + 7 * GMAIL_READ_UNITS.metadata;

const RESCAN: GmailSyncStep = Object.freeze({ kind: "rescan" });
const STALE: GmailSyncStep = Object.freeze({ kind: "stale" });
const CANCELLED: GmailSyncStep = Object.freeze({ kind: "cancelled" });
const TRANSIENT: GmailChannelError = Object.freeze({ code: "TRANSIENT" });
const wait = (waitMs: number): GmailSyncStep => Object.freeze({ kind: "wait", waitMs });
const paged = (more: boolean, changes: number): GmailSyncStep =>
	Object.freeze({ kind: "page", more, changes });

/**
 * Advances one account's mailbox by one plugin page at a time. The account's single running job
 * keeps this exclusive, and a page, its position and the next job are one transaction, so a crash
 * repeats a page but never skips one.
 */
export class GmailSync {
	readonly #services: GmailSyncServices;
	constructor(services: GmailSyncServices) {
		this.#services = services;
	}

	/** The scan to go on with, or a new one from the stored checkpoint. */
	#open(ref: MetadataAccountRef): OpenScan {
		const { accounts, clock, cursors, database, jobs } = this.#services;
		return transact(database, (scope, sql) => {
			retireStranded.call(cursors, scope, ref);
			const { ownerId, checkpoint } = current.call(cursors, scope, ref);
			const key = { accountId: ref.accountId, userId: ownerId, generation: ref.generation };
			const reached = readGmailSyncState(sql, key).historyId;
			const active = activeScan.call(cursors, scope, ref);
			if (active) return { scan: active, key, reached };
			const account = getAccount.call(accounts, scope, ownerId, ref.accountId)?.account;
			const days = Math.min(integer(account?.historyLimitDays, 1), GMAIL_HISTORY_DAYS.max);
			const scanId = newId();
			const jobId = newId();
			enqueueJob.call(jobs, scope, {
				id: jobId,
				accountId: ref.accountId,
				ownerId,
				kind: "sync",
				refId: scanId,
				maxAttempts: JOB_MAX_ATTEMPTS,
			});
			const scan = createScan.call(cursors, scope, ref, {
				scanId,
				jobId,
				requestMode: checkpoint.cursor === null ? "initial" : "delta",
				since: Math.max(0, integer(clock.wallMs()) - days * DAY_MS),
			});
			return { scan, key, reached };
		});
	}

	async step(ref: MetadataAccountRef, signal: AbortSignal): Promise<GmailSyncStep> {
		if (signal.aborted) return CANCELLED;
		const { budget, channel, clock, engine } = this.#services;
		let open: OpenScan;
		try {
			open = this.#open(ref);
		} catch {
			return STALE;
		}
		const scanRef: SyncScanRef = { ...ref, scanId: open.scan.scanId };
		const units = open.scan.requestMode === "delta" ? HISTORY_UNITS : LISTING_UNITS;
		const reservation = budget.reserve(ref.accountId, "sync", units);
		if (!reservation) return wait(budget.waitMs(ref.accountId, "sync", units));
		let prepared: PreparedSyncPage;
		try {
			const claimed = claimPage.call(engine, scanRef, open.scan.version);
			if (!claimed) {
				reservation.settle(0);
				return wait(BUSY_MS);
			}
			prepared = preparePage.call(engine, scanRef, claimed.scan.version, claimed.lease);
		} catch {
			reservation.settle(0);
			return STALE;
		}
		const { scan, request } = prepared;
		let lease = prepared.lease;
		const reply = await runGmailCall({
			clock,
			deadlineMs: CALL_DEADLINE_MS,
			signal,
			renew: () => {
				lease = renewPage.call(engine, scanRef, scan.version, lease).lease;
			},
			call: (abort) => channel.sync({ account: ref, jobId: scan.jobId, request, signal: abort }),
		});
		if ("units" in reply && reply.units !== undefined) reservation.settle(reply.units);
		if (reply.kind === "stale") return STALE;
		if (reply.kind === "cancelled") {
			this.#handBack(scanRef, scan, lease);
			return CANCELLED;
		}
		if (reply.kind === "result") return this.#store(scanRef, open, prepared, lease, reply.value);
		const { code } = reply.error;
		if (code === "CURSOR_EXPIRED") return this.#rescan(scanRef, scan, lease);
		// Listed mail can be deleted before it is read. The next listing leaves it out.
		return this.#failed(scanRef, scan, lease, code === "NOT_FOUND" ? TRANSIENT : reply.error);
	}

	#store(
		ref: SyncScanRef,
		open: OpenScan,
		{ scan, request }: PreparedSyncPage,
		lease: JobLease,
		untrusted: unknown,
	): GmailSyncStep {
		const { clock, database, pages } = this.#services;
		let page: SyncPage;
		let position: string | null;
		try {
			page = checkedSyncPage(untrusted);
			position = gmailPagePosition(page, request, open.reached);
		} catch (error) {
			return error instanceof GmailPageError && error.code === "HISTORY_REGRESSED"
				? this.#rescan(ref, scan, lease)
				: this.#failed(ref, scan, lease, TRANSIENT);
		}
		const advance = (sql: SqlTransaction): void => {
			if (position !== null)
				advanceGmailSyncState(sql, open.key, {
					historyId: position,
					rescanned: scan.requestMode !== "delta",
					now: clock.wallMs(),
				});
		};
		const quiet =
			scan.ordinal === 0 &&
			!page.more &&
			page.changes.length === 0 &&
			page.cursor === request.cursor;
		if (quiet && lease.job.attempts < QUIET_ATTEMPTS) {
			if (!this.#handBack(ref, scan, lease)) return STALE;
			transact(database, (_scope, sql) => advance(sql));
			return paged(false, 0);
		}
		try {
			return transact(database, (scope, sql) => {
				const recorded = recordPage.call(pages, scope, lease, ref, scan.version, page);
				advance(sql);
				if (!page.more)
					recordGmailRescan(sql, {
						account: ref,
						userId: open.key.userId,
						scan,
						now: clock.wallMs(),
					});
				return paged(page.more, recorded.observationCount);
			});
		} catch {
			return this.#failed(ref, scan, lease, TRANSIENT);
		}
	}

	#rescan(ref: SyncScanRef, scan: SyncScan, lease: JobLease): GmailSyncStep {
		const { engine } = this.#services;
		try {
			if (scan.resyncCount === 0) {
				resyncScan.call(engine, ref, scan.version, lease, newId());
				return RESCAN;
			}
			// A rescan that expires as well starts over, but only at the pace of a failed poll.
			cancelScan.call(engine, ref, scan.version);
			return Object.freeze({ kind: "failed", error: TRANSIENT });
		} catch {
			return STALE;
		}
	}

	#failed(
		ref: SyncScanRef,
		scan: SyncScan,
		lease: JobLease,
		error: GmailChannelError,
	): GmailSyncStep {
		const { cursors, database } = this.#services;
		if (!this.#handBack(ref, scan, lease)) {
			// A refused write may have used the lease up; the job then recovers once it runs out.
			const { scanId, ...account } = ref;
			try {
				transact(database, (scope) =>
					checkScan.call(cursors, scope, account, scanId, scan.version),
				);
			} catch {
				return STALE;
			}
		}
		return Object.freeze({ kind: "failed", error });
	}

	/** Makes the page claimable again at once. False when the job or the scan is no longer ours. */
	#handBack(ref: SyncScanRef, scan: SyncScan, lease: JobLease): boolean {
		try {
			retryPage.call(this.#services.engine, ref, scan.version, lease, 0);
			return true;
		} catch {
			return false;
		}
	}
}
