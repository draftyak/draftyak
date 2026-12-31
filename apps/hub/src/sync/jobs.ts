import type { MessageRef, SyncPage, SyncRequest } from "@draftyak/protocol/channel-v1";
import type { MessageBody } from "@draftyak/protocol/normalized-change";
import { type AccountPage, type AccountRecord, NativeAccounts } from "../accounts/records.ts";
import { DeviceRegistry } from "../identity/devices.ts";
import { WorkDatabase, type WorkScope } from "../jobs/database.ts";
import { JOB_MAX_ATTEMPTS, JOB_MAX_RETRY_MS, type JobLease, JobQueue } from "../jobs/queue.ts";
import { JOB_RENEW_MS, type JobReference, type SelfClaimingJobHandler } from "../jobs/runner.ts";
import { fields, integer } from "../jobs/values.ts";
import { nextTick, type TimerClock, withDeadline } from "../kernel/clock.ts";
import { newId } from "../kernel/ids.ts";
import {
	callable,
	type Method,
	method,
	SchedulerLoop,
	type TickContext,
} from "../outbox/scheduler-loop.ts";
import { SchedulerError, type SchedulerGate } from "../outbox/scheduler-ports.ts";
import { snapshot } from "../outbox/scheduler-rules.ts";
import type { SqlTransaction } from "../store/store.ts";
import { type MetadataAccountRef, NativeSyncError } from "./apply.ts";
import { NativeSyncCursors, type SyncScan, type SyncScanRef } from "./cursors.ts";
import { type ClaimedSyncPage, NativeSyncEngine } from "./engine.ts";
import { checkedSyncPage, NativeSyncPages } from "./pages.ts";
import { storedAs } from "./stored-as.ts";

/** The time between two rounds; each stores a scan for every account that has none. */
export const SYNC_INTERVAL_MS = 60_000;
/**
 * For each page of a scan. The later pages of a listing get as many as the queue allows, because
 * the next scan would begin with its first page again.
 */
export const SYNC_ATTEMPTS = 5;
/** The longest a page may take before its call is cut off. */
export const SYNC_CALL_MS = 120_000;
/** Longer than the 5 s after which a plugin that ignores its cancellation is stopped. */
export const SYNC_END_MS = 7_000;
/** The most rows that one round clears away behind the ended scans of an account. */
export const SYNC_PRUNE_ROWS = 500;
const RETRY_MS = { first: 15_000, most: 120_000 } as const;
const REST_MS = { first: 60_000, most: 900_000 } as const;
const RELIST_MS = { first: 60_000, most: 3_600_000 } as const;
const LEAST_RETRY_MS = 1_000;

export interface ChannelPageCall {
	readonly account: MetadataAccountRef;
	readonly request: SyncRequest;
}
export interface ChannelBodyCall {
	readonly account: MetadataAccountRef;
	readonly message: MessageRef;
}
/**
 * temporary: another attempt can help, after the provider's own wait if it gave one. permanent:
 * only the owner or an update can. A call that throws counts as temporary.
 */
export type ChannelRefusal =
	| { readonly kind: "temporary"; readonly retryAfterMs: number | null }
	| { readonly kind: "permanent"; readonly reason: "credential" | "plugin" };
export type ChannelPageAnswer =
	| { readonly kind: "page"; readonly page: SyncPage }
	| { readonly kind: "expired" }
	| ChannelRefusal;
export type ChannelBodyAnswer =
	| { readonly kind: "body"; readonly message: MessageBody }
	| { readonly kind: "gone" }
	| ChannelRefusal;
/**
 * What syncing asks of a channel plugin. No transaction is open during a call. A call has to end
 * soon after its signal aborts; until then its account gets no other one.
 */
export interface ChannelPort {
	readonly page: (call: ChannelPageCall, signal: AbortSignal) => Promise<ChannelPageAnswer>;
	readonly body: (call: ChannelBodyCall, signal: AbortSignal) => Promise<ChannelBodyAnswer>;
}

/**
 * Why an account's last scan failed. CREDENTIAL, PLUGIN: the channel said so. PAGE: an answer broke
 * the protocol or the journal's rules. CURSOR: the cursors keep expiring, so the whole mailbox is
 * listed again and again. LIMITED, UNREACHABLE: SYNC_ATTEMPTS have failed, with and without a wait
 * set by the provider; a listing may still go on trying.
 */
export type SyncFailure =
	| "SYNC_CREDENTIAL"
	| "SYNC_CURSOR"
	| "SYNC_LIMITED"
	| "SYNC_PAGE"
	| "SYNC_PLUGIN"
	| "SYNC_UNREACHABLE";
/**
 * STORE: an account's scan could not be stored, or the old ones not cleared away. CLOCK: the clock
 * can't be read or can't wait.
 */
export type SyncJobsError = "SYNC_CLOCK" | "SYNC_STORE";

/** One hub's own set. A transaction or a lease of another set means nothing to these services. */
export interface SyncServices {
	readonly database: WorkDatabase;
	readonly accounts: NativeAccounts;
	readonly devices: DeviceRegistry;
	readonly jobs: JobQueue;
	readonly cursors: NativeSyncCursors;
	readonly engine: NativeSyncEngine;
	readonly pages: NativeSyncPages;
}

export interface SyncJobsOptions extends SyncServices {
	readonly clock: TimerClock;
	readonly gate: SchedulerGate;
	readonly channel: ChannelPort;
	/** The owner's pause switch, read in the transaction that decides. */
	readonly paused: (sql: SqlTransaction) => boolean;
	/** Tells the job runner that a job was stored. */
	readonly wake: () => void;
	readonly onError?: (code: SyncJobsError) => void;
}

type PageAnswer =
	| { readonly kind: "page"; readonly page: SyncPage }
	| { readonly kind: "expired" }
	| { readonly kind: "temporary"; readonly retryAfterMs: number | null }
	| { readonly kind: "permanent"; readonly code: SyncFailure };

interface Hold {
	readonly generation: number;
	/** Null while a scan that hasn't failed waits for its provider. */
	readonly code: SyncFailure | null;
	/** The failed scans since one got through for good; see failure(). */
	readonly tries: number;
	/** Monotonic. */
	readonly at: number;
	readonly restMs: number;
	/** The part of the rest that the provider asked for; nothing shortens it. */
	readonly providerMs: number;
}
/** The last expired cursor, and how many listings have ended since a delta last got through. */
interface Expiry {
	readonly generation: number;
	readonly listings: number;
	readonly cursor: string | null;
}

const write = WorkDatabase.prototype.write;
const sqlFor = WorkDatabase.prototype.sql;
const assertDatabase = JobQueue.prototype.assertDatabase;
const releaseJob = JobQueue.prototype.release;
const cancelJob = JobQueue.prototype.cancel;
const getAccount = NativeAccounts.prototype.get;
const accountPage = NativeAccounts.prototype.page;
const registryState = DeviceRegistry.prototype.state;
const activeScan = NativeSyncCursors.prototype.active;
const pruneScans = NativeSyncCursors.prototype.prune;
const enqueueScan = NativeSyncEngine.prototype.enqueue;
const claimPage = NativeSyncEngine.prototype.claim;
const preparePage = NativeSyncEngine.prototype.preparePage;
const renewPage = NativeSyncEngine.prototype.renew;
const retryPage = NativeSyncEngine.prototype.retry;
const resyncScan = NativeSyncEngine.prototype.resync;
const failScan = NativeSyncEngine.prototype.fail;
const recordPage = NativeSyncPages.prototype.record;

const UNREACHABLE: PageAnswer = Object.freeze({ kind: "temporary", retryAfterMs: null });
const REFUSED: PageAnswer = Object.freeze({ kind: "permanent", code: "SYNC_PAGE" });
const growing = ({ first, most }: { first: number; most: number }, tries: number): number =>
	Math.min(most, first * 2 ** (tries - 1));

/** Reads an answer once, as plain data. Whatever isn't one of the port's answers is refused. */
function pageAnswer(raw: unknown): PageAnswer {
	try {
		const answer = fields(raw, ["kind"], ["page", "reason", "retryAfterMs"]);
		const only = (name: string): unknown => fields(answer, ["kind", name])[name];
		if (answer.kind === "page") return { kind: "page", page: checkedSyncPage(only("page")) };
		if (answer.kind === "temporary") {
			const wait = only("retryAfterMs");
			if (wait === null) return { kind: "temporary", retryAfterMs: null };
			const retryAfterMs = Math.min(JOB_MAX_RETRY_MS, Math.max(LEAST_RETRY_MS, integer(wait)));
			return { kind: "temporary", retryAfterMs };
		}
		if (answer.kind === "permanent") {
			const reason = only("reason");
			if (reason === "credential") return { kind: "permanent", code: "SYNC_CREDENTIAL" };
			if (reason === "plugin") return { kind: "permanent", code: "SYNC_PLUGIN" };
		} else if (answer.kind === "expired" && Object.keys(answer).length === 1)
			return { kind: "expired" };
	} catch {
		// Damaged like any other answer that isn't one.
	}
	return REFUSED;
}

/** Undefined unless it is an e-mail account that may sync. */
function accountRef(
	{ account, generation }: AccountRecord,
	ownerEpoch: number,
): MetadataAccountRef | undefined {
	if (account.channel !== "email" || account.status !== "active") return undefined;
	const { id: accountId, pluginInstanceId, mode } = account;
	return Object.freeze({ accountId, generation, pluginInstanceId, ownerEpoch, mode });
}

/**
 * Keeps the owner's mailboxes up to date. Its rounds store a scan for each active e-mail account
 * and clear away what ended ones left: at the start, every minute and when woken. Its handler lets
 * the job runner fetch one page of a scan per job, so other jobs of the account get their turn
 * between two pages.
 */
export class SyncJobs {
	/** For the job runner, which has to give it every job of the kind "sync". */
	readonly handler: SelfClaimingJobHandler;
	readonly #clock: TimerClock;
	readonly #database: WorkDatabase;
	readonly #accounts: NativeAccounts;
	readonly #devices: DeviceRegistry;
	readonly #jobs: JobQueue;
	readonly #cursors: NativeSyncCursors;
	readonly #engine: NativeSyncEngine;
	readonly #pages: NativeSyncPages;
	readonly #page: Method;
	readonly #paused: Method;
	readonly #wake: Method;
	readonly #onError: Method | undefined;
	readonly #loop: SchedulerLoop;
	/** Accounts whose last call hasn't ended, whatever became of its job. */
	readonly #calls = new Set<string>();
	/** Accounts that rest. In memory only: neither a scan nor a job can hold a reason. */
	readonly #holds = new Map<string, Hold>();
	readonly #expiries = new Map<string, Expiry>();
	#roundAt = 0;
	/** What the last round couldn't do. */
	#unstored = false;
	#uncleared = false;

	constructor(options: SyncJobsOptions) {
		const parts = snapshot(
			options,
			[
				"clock",
				"gate",
				"database",
				"accounts",
				"devices",
				"jobs",
				"cursors",
				"engine",
				"pages",
				"channel",
				"paused",
				"wake",
			],
			["onError"],
			"SCHEDULER_CONFIG",
		);
		const { gate, channel, paused, wake, onError } = parts;
		if (!callable(paused) || !callable(wake) || (onError !== undefined && !callable(onError)))
			throw new SchedulerError("SCHEDULER_CONFIG");
		this.#page = method(channel, "page");
		this.#paused = paused;
		this.#wake = wake;
		this.#onError = onError;
		this.#clock = parts.clock as TimerClock;
		this.#database = parts.database as WorkDatabase;
		this.#accounts = parts.accounts as NativeAccounts;
		this.#devices = parts.devices as DeviceRegistry;
		this.#jobs = parts.jobs as JobQueue;
		this.#cursors = parts.cursors as NativeSyncCursors;
		this.#engine = parts.engine as NativeSyncEngine;
		this.#pages = parts.pages as NativeSyncPages;
		try {
			assertDatabase.call(this.#jobs, this.#database);
		} catch {
			throw new SchedulerError("SCHEDULER_CONFIG");
		}
		this.#loop = new SchedulerLoop({
			clock: this.#clock,
			gate: gate as SchedulerGate,
			tick: (context) => this.#tick(context),
			onError: (code) => this.#tell(code === "SCHEDULER_STORE" ? "SYNC_STORE" : "SYNC_CLOCK"),
		});
		this.handler = Object.freeze({
			lease: "handler",
			run: (job: JobReference, signal: AbortSignal) => this.#run(job, signal),
		});
	}

	/** Begins with a round at once; SCHEDULER_STATE once started or stopped. */
	start(): void {
		this.#loop.start();
	}

	/** After a connection, when the pause ends and when the owner asks for new mail. */
	wake(): void {
		this.#loop.wake();
	}

	/** Ends the rounds. The job runner's own stop() ends the calls that still run. */
	stop(): Promise<void> {
		return this.#loop.stop();
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.stop();
	}

	/**
	 * Null once a scan got through, and after a restart until a scan has failed again. Listing the
	 * mailbox once more doesn't count while every delta finds its cursor expired. LIMITED and
	 * UNREACHABLE are over with the next page.
	 */
	failure(accountId: string): SyncFailure | null {
		return this.#holds.get(accountId)?.code ?? null;
	}

	#tick({ reason, now: { mono } }: TickContext): number {
		// One reading far ahead of the clock must not put the next round out of reach.
		this.#roundAt = Math.min(this.#roundAt, mono + SYNC_INTERVAL_MS);
		const asked = reason !== "timer";
		if (asked || mono >= this.#roundAt) {
			this.#round(mono, asked);
			this.#roundAt = mono + SYNC_INTERVAL_MS;
		}
		return nextTick(mono, this.#roundAt);
	}

	/** An account that can't be read or stored doesn't hold up the others. */
	#round(mono: number, asked: boolean): void {
		const wake = this.#wake;
		let unstored = false;
		let uncleared = false;
		let stored = false;
		try {
			for (const ref of this.#write((scope) => this.#mailboxes(scope))) {
				try {
					this.#write((scope) => pruneScans.call(this.#cursors, scope, ref, SYNC_PRUNE_ROWS));
				} catch {
					uncleared = true;
				}
				if (this.#rests(ref, mono, asked)) continue;
				const scanId = newId();
				try {
					const options = { scanId, jobId: newId(), maxAttempts: SYNC_ATTEMPTS };
					if (enqueueScan.call(this.#engine, ref, options).scanId === scanId) stored = true;
				} catch {
					unstored = true;
				}
			}
		} catch {
			unstored = true;
		}
		// Each is told once, until a round gets through without it.
		if ((unstored && !this.#unstored) || (uncleared && !this.#uncleared)) this.#tell("SYNC_STORE");
		this.#unstored = unstored;
		this.#uncleared = uncleared;
		if (stored) wake();
	}

	/** The accounts to keep up to date, none while syncing is paused. */
	#mailboxes(scope: WorkScope): readonly MetadataAccountRef[] {
		const sql = sqlFor.call(this.#database, scope);
		const { bootstrapDone, ownerUserId, epoch } = registryState.call(this.#devices, sql);
		if (!bootstrapDone || ownerUserId === null || this.#isPaused(sql)) return [];
		const refs: MetadataAccountRef[] = [];
		let after: string | null = null;
		do {
			const page: AccountPage = accountPage.call(this.#accounts, scope, ownerUserId, after);
			for (const record of page.accounts) {
				const ref = accountRef(record, epoch);
				if (ref !== undefined) refs.push(ref);
			}
			after = page.nextId;
		} while (after !== null);
		const known = new Set(refs.map(({ accountId }) => accountId));
		for (const kept of [this.#holds, this.#expiries])
			for (const accountId of kept.keys()) if (!known.has(accountId)) kept.delete(accountId);
		return refs;
	}

	/** A changed account and a request end a rest early, but never the wait the provider asked for. */
	#rests({ accountId, generation }: MetadataAccountRef, mono: number, asked: boolean): boolean {
		const hold = this.#holds.get(accountId);
		if (hold === undefined) return false;
		const early = asked || hold.generation !== generation;
		return mono >= hold.at && mono - hold.at < (early ? hold.providerMs : hold.restMs);
	}

	async #run(job: JobReference, signal: AbortSignal): Promise<void> {
		const found = this.#write((scope) => this.#find(scope, job));
		if (found === undefined || signal.aborted || this.#calls.has(job.accountId)) return;
		// A changed account may have got its scan before the answer to its last call.
		if (
			this.#holds.get(job.accountId)?.generation !== found.ref.generation &&
			this.#rests(found.ref, this.#clock.monotonicMs(), true)
		)
			return;
		const claimed = claimPage.call(this.#engine, found.ref, found.scan.version);
		if (claimed === undefined) return;
		try {
			await this.#fetch(found.ref, claimed, signal);
		} catch (error) {
			// The account, the scan or the lease changed meanwhile. An ended lease is left to the queue.
			this.#write((scope) => this.#find(scope, job));
			if (!(error instanceof NativeSyncError)) throw error;
		}
	}

	/** The scan this job may go on with. A job whose account, scan or message is gone is cancelled. */
	#find(
		scope: WorkScope,
		job: JobReference,
	): { readonly ref: SyncScanRef; readonly scan: SyncScan } | undefined {
		const sql = sqlFor.call(this.#database, scope);
		const { bootstrapDone, ownerUserId, epoch } = registryState.call(this.#devices, sql);
		// Without an owner nothing is known about any job.
		if (!bootstrapDone || ownerUserId === null) return undefined;
		const record =
			job.ownerId === ownerUserId
				? getAccount.call(this.#accounts, scope, ownerUserId, job.accountId)
				: undefined;
		// Chat keeps its scans elsewhere, so nothing here can tell whether its jobs are still good.
		if (record?.account.channel === "chat") return undefined;
		const ref = record && accountRef(record, epoch);
		const scan = ref && activeScan.call(this.#cursors, scope, ref);
		if (ref && scan?.jobId === job.id && scan.scanId === job.refId)
			return this.#isPaused(sql)
				? undefined
				: { ref: Object.freeze({ ...ref, scanId: scan.scanId }), scan };
		// A message's own job isn't a scan's page; it stays as it is.
		const message =
			record &&
			sql.get(
				"SELECT 1 FROM main.content_messages WHERE id=? AND user_id=? AND account_id=? AND generation=?",
				[
					job.refId,
					ownerUserId,
					job.accountId,
					storedAs(sql, { ...job, generation: record.generation, mode: record.account.mode })
						.generation,
				],
			);
		if (!message) cancelJob.call(this.#jobs, scope, job.id);
		return undefined;
	}

	async #fetch(ref: SyncScanRef, claimed: ClaimedSyncPage, signal: AbortSignal): Promise<void> {
		const { version } = claimed.scan;
		const prepared = preparePage.call(this.#engine, ref, version, claimed.lease);
		let { lease } = prepared;
		const renew = (): void => {
			({ lease } = renewPage.call(this.#engine, ref, version, lease));
		};
		const { scanId: _scanId, ...account } = ref;
		const call = Object.freeze({ account: Object.freeze(account), request: prepared.request });
		const answer = await this.#ask(call, renew, signal);
		if (answer === undefined) {
			// Cut off, not failed: the attempt doesn't count.
			this.#write((scope) => releaseJob.call(this.#jobs, scope, lease));
			return;
		}
		// Proves that the account, the scan and the lease are still the ones the page was asked for.
		renew();
		this.#settle(ref, prepared.scan, lease, answer);
	}

	/** Undefined when the signal cut the call off. */
	async #ask(
		call: ChannelPageCall,
		renew: () => void,
		signal: AbortSignal,
	): Promise<PageAnswer | undefined> {
		const { accountId } = call.account;
		const end = new AbortController();
		this.#calls.add(accountId);
		const answered = Promise.try(this.#page, call, AbortSignal.any([signal, end.signal]))
			.then(pageAnswer, () => UNREACHABLE)
			.then((answer) => this.#heed(call.account, answer))
			.finally(() => this.#calls.delete(accountId));
		try {
			for (let spent = 0; spent < SYNC_CALL_MS; spent += JOB_RENEW_MS) {
				const result = await withDeadline(this.#clock, JOB_RENEW_MS, () => answered, signal);
				if (result.ok) return result.value;
				if (result.reason === "aborted") return undefined;
				renew();
			}
			return UNREACHABLE;
		} finally {
			end.abort();
			await withDeadline(this.#clock, SYNC_END_MS, () => answered);
		}
	}

	/** The provider's wait counts, whatever has become of the call, its scan and its account. */
	#heed(account: MetadataAccountRef, answer: PageAnswer): PageAnswer {
		if (answer.kind === "temporary" && answer.retryAfterMs !== null) {
			const code = this.failure(account.accountId);
			this.#hold(account, code, answer.retryAfterMs, answer.retryAfterMs);
		}
		return answer;
	}

	#settle(ref: SyncScanRef, scan: SyncScan, lease: JobLease, answer: PageAnswer): void {
		if (answer.kind === "page") this.#record(ref, scan, lease, answer.page);
		else if (answer.kind === "permanent") this.#fail(ref, scan, answer.code);
		else if (answer.kind === "temporary") this.#retry(ref, scan, lease, answer.retryAfterMs);
		else if (scan.resyncCount === 0) this.#resync(ref, scan, lease);
		else this.#fail(ref, scan, "SYNC_CURSOR");
	}

	#resync(ref: SyncScanRef, scan: SyncScan, lease: JobLease): void {
		resyncScan.call(this.#engine, ref, scan.version, lease, newId());
		if (scan.requestMode !== "delta") return;
		const { accountId, generation } = ref;
		const before = this.#expiries.get(accountId);
		const listings = before?.generation === generation ? before.listings : 0;
		this.#expiries.set(accountId, { generation, listings, cursor: scan.cursor });
	}

	#record(ref: SyncScanRef, scan: SyncScan, lease: JobLease, page: SyncPage): void {
		const since = scan.since ?? 0;
		const changes = page.changes.filter(
			(change) => change.kind !== "email.message" || change.internalDate >= since,
		);
		const attempts = scan.requestMode === "delta" ? SYNC_ATTEMPTS : JOB_MAX_ATTEMPTS;
		try {
			const recorded = this.#write((scope) =>
				recordPage.call(
					this.#pages,
					scope,
					lease,
					ref,
					scan.version,
					{ ...page, changes },
					attempts,
				),
			);
			if (recorded.scan.status === "waiting") this.#finished(ref, recorded.scan);
			else this.#reached(ref);
		} catch (error) {
			if (!(error instanceof NativeSyncError)) throw error;
			// The lease and the scan were good a moment ago, so the page itself was refused.
			this.#fail(ref, scan, "SYNC_PAGE");
		}
	}

	/** Without a rest every round would list a mailbox again whose cursors always expire. */
	#finished(ref: SyncScanRef, scan: SyncScan): void {
		const { accountId, generation } = ref;
		const expiry = this.#expiries.get(accountId);
		if (scan.requestMode === "delta") this.#expiries.delete(accountId);
		else if (expiry?.generation === generation) {
			const listings = expiry.listings + 1;
			this.#expiries.set(accountId, { ...expiry, listings });
			if (listings > 1 || expiry.cursor === scan.cursor) {
				this.#hold(ref, "SYNC_CURSOR", growing(RELIST_MS, listings));
				return;
			}
		}
		this.#holds.delete(accountId);
	}

	/** A page that got through shows that the provider answers again. */
	#reached({ accountId }: SyncScanRef): void {
		const hold = this.#holds.get(accountId);
		if (hold?.code === "SYNC_LIMITED" || hold?.code === "SYNC_UNREACHABLE")
			this.#holds.set(accountId, { ...hold, code: null });
	}

	#retry(ref: SyncScanRef, scan: SyncScan, lease: JobLease, retryAfterMs: number | null): void {
		const { attempts } = lease.job;
		const restMs = retryAfterMs ?? growing(RETRY_MS, attempts);
		const providerMs = retryAfterMs ?? 0;
		const { status } = retryPage.call(this.#engine, ref, scan.version, lease, restMs);
		const code = retryAfterMs === null ? "SYNC_UNREACHABLE" : "SYNC_LIMITED";
		if (status === "failed") this.#failed(ref, scan, code, providerMs);
		else if (attempts >= SYNC_ATTEMPTS) this.#hold(ref, code, restMs, providerMs);
	}

	#fail(ref: SyncScanRef, scan: SyncScan, code: SyncFailure): void {
		failScan.call(this.#engine, ref, scan.version);
		this.#failed(ref, scan, code);
	}

	#failed(ref: SyncScanRef, scan: SyncScan, code: SyncFailure, providerMs = 0): void {
		const tries = this.#tries(ref) + 1;
		// The next scan fetches again what a listing had stored before it broke off.
		const rest = scan.requestMode !== "delta" && scan.ordinal > 0 ? RELIST_MS : REST_MS;
		this.#hold(ref, code, Math.max(providerMs, growing(rest, tries)), providerMs, tries);
	}

	#tries({ accountId, generation }: MetadataAccountRef): number {
		const hold = this.#holds.get(accountId);
		return hold?.generation === generation ? hold.tries : 0;
	}

	#hold(
		ref: MetadataAccountRef,
		code: SyncFailure | null,
		restMs: number,
		providerMs = 0,
		tries: number = this.#tries(ref),
	): void {
		const { accountId, generation } = ref;
		const at = this.#clock.monotonicMs();
		this.#holds.set(accountId, { generation, code, tries, at, restMs, providerMs });
	}

	/** A switch that can't be read counts as on. */
	#isPaused(sql: SqlTransaction): boolean {
		const paused = this.#paused;
		return paused(sql) !== false;
	}

	#write<T>(work: (scope: WorkScope) => T): T {
		return write.call(this.#database, work) as T;
	}

	#tell(code: SyncJobsError): void {
		const onError = this.#onError;
		try {
			// Observe asynchronous failures without waiting for the listener to settle.
			void Promise.resolve(onError?.(code)).catch(() => {});
		} catch {
			// A failing listener never stops the rounds.
		}
	}
}
