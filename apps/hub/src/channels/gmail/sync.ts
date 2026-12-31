import type { SyncPage } from "@draftyak/protocol/channel-v1";
import { MAX_CHANGES } from "@draftyak/protocol/normalized-change";
import { JOB_MAX_ATTEMPTS, type JobLease } from "../../jobs/queue.ts";
import { newId } from "../../kernel/ids.ts";
import type { SqlReader, SqlTransaction } from "../../store/store.ts";
import type { MetadataAccountRef } from "../../sync/apply.ts";
import {
	NativeSyncCursors,
	SYNC_MAX_PAGES,
	type SyncScan,
	type SyncScanRef,
} from "../../sync/cursors.ts";
import { NativeSyncEngine, type PreparedSyncPage } from "../../sync/engine.ts";
import { readGmailRescan, recordGmailRescan } from "../../sync/gmail-rescan.ts";
import { checkedSyncPage, NativeSyncPages } from "../../sync/pages.ts";
import { storedAs } from "../../sync/stored-as.ts";
import {
	advanceGmailSyncState,
	GmailPageError,
	type GmailSyncPosition,
	gmailPageOpen,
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

interface LastPage {
	readonly cursor: string;
	/** How many changes came since a read last brought any. A page without one counts as some. */
	readonly idle: number;
}

interface OpenScan {
	readonly scan: SyncScan;
	readonly key: GmailSyncPosition;
	/** The mailbox position the last complete pass reached. */
	readonly reached: string | null;
	/** Where the last page of this run ended, if the pass goes on from there. */
	readonly last: LastPage | undefined;
}

const current = NativeSyncCursors.prototype.current;
const checkScan = NativeSyncCursors.prototype.check;
const retireStranded = NativeSyncCursors.prototype.retireStranded;
const enqueueScan = NativeSyncEngine.prototype.enqueue;
const claimPage = NativeSyncEngine.prototype.claim;
const preparePage = NativeSyncEngine.prototype.preparePage;
const renewPage = NativeSyncEngine.prototype.renew;
const retryPage = NativeSyncEngine.prototype.retry;
const cancelScan = NativeSyncEngine.prototype.cancel;
const resyncScan = NativeSyncEngine.prototype.resync;
const recordPage = NativeSyncPages.prototype.record;

const CALL_DEADLINE_MS = 120_000;
const BUSY_MS = 1_000;
const DAY_MS = 86_400_000;
// An unchanged mailbox reuses its open scan and job this often before they are closed.
const QUIET_ATTEMPTS = 15;
// Twenty pages in a row without a change count as much as the most that one read brings.
const EMPTY_PAGE = MAX_CHANGES / 20;
/** What the plugin reads at most for a page of a listing, and for a page of changes. */
export const GMAIL_LISTING_UNITS: number =
	GMAIL_READ_UNITS.profile + 8 * GMAIL_READ_UNITS.list + 55 * GMAIL_READ_UNITS.metadata;
export const GMAIL_CHANGES_UNITS: number =
	GMAIL_READ_UNITS.history + 50 * GMAIL_READ_UNITS.metadata;

const RESCAN: GmailSyncStep = Object.freeze({ kind: "rescan" });
const STALE: GmailSyncStep = Object.freeze({ kind: "stale" });
const CANCELLED: GmailSyncStep = Object.freeze({ kind: "cancelled" });
const TRANSIENT: GmailChannelError = Object.freeze({ code: "TRANSIENT" });
const TOO_LONG: GmailChannelError = Object.freeze({ code: "UNSUPPORTED" });
const FAILED: GmailSyncStep = Object.freeze({ kind: "failed", error: TRANSIENT });
/** The codes that say something about the mailbox. Any other one counts as a passing failure. */
const MEANT: ReadonlySet<GmailChannelError["code"]> = new Set([
	"AUTH_EXPIRED",
	"AUTH_REVOKED",
	"PERMISSION_DENIED",
	"QUOTA_EXCEEDED",
	"RATE_LIMITED",
	"TRANSIENT",
]);
const wait = (waitMs: number): GmailSyncStep => Object.freeze({ kind: "wait", waitMs });
const paged = (more: boolean, changes: number): GmailSyncStep =>
	Object.freeze({ kind: "page", more, changes });

/**
 * The plugin still has the rest of a page that it read in this run. If its process has ended
 * since, it reads the page again, which is settled at the real price.
 */
const pageUnits = ({ last, scan: { cursor, requestMode } }: OpenScan): number => {
	if (requestMode !== "delta") return GMAIL_LISTING_UNITS;
	return last?.cursor === cursor && gmailPageOpen(last.cursor) ? 1 : GMAIL_CHANGES_UNITS;
};

/** When the newest stored mail came, by Google's clock; null while there is none. */
const newestMail = (sql: SqlReader, ref: MetadataAccountRef): number | null =>
	sql.get<{ at: number | null }>(
		"SELECT max(internal_date) AS at FROM main.content_messages WHERE account_id=? AND generation=?",
		[ref.accountId, storedAs(sql, ref).generation],
	)?.at ?? null;

/** The last complete listing, which a new sign-in doesn't end. */
const lastListing = (sql: SqlReader, ref: MetadataAccountRef) => {
	const listing = readGmailRescan(sql, ref.accountId);
	const known =
		listing !== undefined &&
		listing.generation >= storedAs(sql, ref).generation &&
		listing.generation <= ref.generation;
	return known ? listing : undefined;
};

/**
 * The oldest date a page may bring mail of. Changes also bring what came after all mail the hub has,
 * because this computer's clock can be ahead by more than the chosen days.
 */
function oldest(sql: SqlReader, ref: MetadataAccountRef, scan: SyncScan): number {
	const since = scan.since ?? 0;
	if (scan.requestMode !== "delta") return since;
	const newest = newestMail(sql, ref);
	// A copy without mail still reaches back to where the last listing began.
	const known = newest === null ? lastListing(sql, ref)?.since : newest - DAY_MS;
	return Math.min(since, known ?? since);
}

/** Older mail isn't taken in; what is stored of it still gets its labels. */
function limited(page: SyncPage, since: number): SyncPage {
	const changes = page.changes.map((change) => {
		if (change.kind !== "email.message" || change.internalDate >= since) return change;
		const { labelIds, providerId, threadId } = change;
		return { kind: "email.labels" as const, providerId, threadId, labelIds };
	});
	return { ...page, changes };
}

/**
 * Advances one account's mailbox by one plugin page at a time. The account's single running job
 * keeps this exclusive, and a page, its position and the next job are one transaction, so a crash
 * repeats a page but never skips one.
 */
export class GmailSync {
	readonly #services: GmailSyncServices;
	readonly #last = new Map<string, LastPage>();
	constructor(services: GmailSyncServices) {
		this.#services = services;
	}

	/** The scan to go on with, or a new one from the stored checkpoint. */
	#open(ref: MetadataAccountRef): OpenScan {
		const { cursors, database, engine } = this.#services;
		const position = transact(database, (scope, sql) => {
			retireStranded.call(cursors, scope, ref);
			const { ownerId } = current.call(cursors, scope, ref);
			const key = { accountId: ref.accountId, userId: ownerId, generation: ref.generation };
			return { key, reached: readGmailSyncState(sql, key).historyId };
		});
		const created = { scanId: newId(), jobId: newId(), maxAttempts: JOB_MAX_ATTEMPTS };
		const scan = enqueueScan.call(engine, ref, created);
		return { ...position, scan, last: this.#last.get(ref.accountId) };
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
		const units = pageUnits(open);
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
		this.#last.delete(ref.accountId);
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
		if (reply.kind === "result") return this.#store(scanRef, open, prepared, lease, reply);
		const { code } = reply.error;
		if (code === "CURSOR_EXPIRED") return this.#rescan(scanRef, scan, lease);
		// Listed mail can be deleted before it is read, for one. The next listing leaves it out.
		return this.#failed(scanRef, scan, lease, MEANT.has(code) ? reply.error : TRANSIENT);
	}

	#store(
		ref: SyncScanRef,
		open: OpenScan,
		{ scan, request }: PreparedSyncPage,
		lease: JobLease,
		reply: { readonly value: unknown; readonly units?: number },
	): GmailSyncStep {
		const { clock, database, pages } = this.#services;
		let page: SyncPage;
		let position: string | null;
		try {
			page = checkedSyncPage(reply.value);
			position = gmailPagePosition(page, request, open.reached);
		} catch (error) {
			return error instanceof GmailPageError && error.code === "HISTORY_REGRESSED"
				? this.#rescan(ref, scan, lease)
				: this.#failed(ref, scan, lease, TRANSIENT);
		}
		if (page.more && scan.ordinal + 1 >= SYNC_MAX_PAGES) return this.#full(ref, scan, lease);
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
		if (quiet && this.#cutShort(ref)) return this.#rescan(ref, scan, lease);
		if (quiet && lease.job.attempts < QUIET_ATTEMPTS) {
			if (!this.#handBack(ref, scan, lease)) return STALE;
			transact(database, (_scope, sql) => advance(sql));
			return paged(false, 0);
		}
		try {
			return transact(database, (scope, sql) => {
				const stored = limited(page, oldest(sql, ref, scan));
				const recorded = recordPage.call(pages, scope, lease, ref, scan.version, stored);
				advance(sql);
				if (!page.more)
					recordGmailRescan(sql, {
						account: ref,
						userId: open.key.userId,
						scan,
						now: clock.wallMs(),
					});
				if (page.more && this.#rests(ref, open.last, page, reply.units)) return FAILED;
				return paged(page.more, recorded.observationCount);
			});
		} catch {
			return this.#failed(ref, scan, lease, TRANSIENT);
		}
	}

	/** Whether the clock was ahead by more than a day at the last listing, which then left days out. */
	#cutShort(ref: SyncScanRef): boolean {
		const { clock, database } = this.#services;
		return transact(database, (_scope, sql) => {
			const now = clock.wallMs();
			const { scannedAt = 0 } = lastListing(sql, ref) ?? {};
			// Mail from later than now means that the clock is behind at this moment.
			return scannedAt - now > DAY_MS && (newestMail(sql, ref) ?? 0) <= now;
		});
	}

	/** Whether the next page has to wait, because the plugin has one more each time without news. */
	#rests(
		{ accountId }: SyncScanRef,
		last: LastPage | undefined,
		{ changes, cursor }: SyncPage,
		units: number | undefined,
	): boolean {
		const read = units !== 0 && changes.length > 0;
		const idle = read ? 0 : (last?.idle ?? 0) + (changes.length || EMPTY_PAGE);
		const rests = idle > MAX_CHANGES;
		this.#last.set(accountId, { cursor, idle: rests ? 0 : idle });
		return rests;
	}

	/**
	 * The journal takes no further page of this pass. Changes go on in the next one from where they
	 * got to. A listing would only start over, so it ends with a reason for the owner to see.
	 */
	#full(ref: SyncScanRef, scan: SyncScan, lease: JobLease): GmailSyncStep {
		if (scan.requestMode !== "delta") return this.#failed(ref, scan, lease, TOO_LONG);
		try {
			cancelScan.call(this.#services.engine, ref, scan.version);
			return paged(true, 0);
		} catch {
			return STALE;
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
			return FAILED;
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
