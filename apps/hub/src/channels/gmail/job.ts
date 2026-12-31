import type { Account } from "@draftyak/protocol/entities/account";
import { type AccountPage, NativeAccounts } from "../../accounts/records.ts";
import { DeviceRegistry } from "../../identity/devices.ts";
import type { WorkScope } from "../../jobs/database.ts";
import { JOB_MAX_RETRY_MS } from "../../jobs/queue.ts";
import { integer } from "../../jobs/values.ts";
import { MAX_WAIT_MS, nextTick } from "../../kernel/clock.ts";
import { SchedulerLoop, type SchedulerLoopError } from "../../outbox/scheduler-loop.ts";
import type { SchedulerGate } from "../../outbox/scheduler-ports.ts";
import type { SqlReader, SqlTransaction } from "../../store/store.ts";
import type { MetadataAccountRef } from "../../sync/apply.ts";
import { NativeSyncCursors } from "../../sync/cursors.ts";
import { completeGmailPolling, type GmailPollingCompletionOutcome } from "./completion.ts";
import { type GmailSyncState, readGmailSyncState, setGmailSyncStop } from "./cursor.ts";
import {
	compareAndSwapGmailPollJournal,
	createGmailPollJournal,
	readGmailPollJournal,
} from "./poll-journal.ts";
import {
	advanceGmailPolling,
	type GmailPollingRun,
	type GmailPollingSnapshot,
	restoreGmailPollingState,
} from "./polling.ts";
import { planGmailPollRetry } from "./retry.ts";
import { GmailSync } from "./sync.ts";
import { type GmailSyncServices, sameGmailAccount, transact } from "./sync-binding.ts";

export interface GmailTaskStep {
	/** Something was done, so more may be ready now. */
	readonly worked: boolean;
	readonly waitMs: number;
}

/** One kind of work for an account. A step does at most one bounded piece of it. */
export interface GmailAccountTask {
	/** Work the owner is waiting for, which goes on while syncing is paused. */
	readonly requested?: boolean;
	step(account: MetadataAccountRef, signal: AbortSignal): Promise<GmailTaskStep>;
}

const current = NativeSyncCursors.prototype.current;
const pageAccounts = NativeAccounts.prototype.page;
const registryState = DeviceRegistry.prototype.state;

// Once a series of retries is used up, the next series starts after this long.
const COOL_DOWN_MS = 15 * 60_000;
const STALE_MS = 5_000;
const WORKED: GmailTaskStep = Object.freeze({ worked: true, waitMs: 0 });
const idle = (waitMs: number): GmailTaskStep => Object.freeze({ worked: false, waitMs });

type Waiting = Extract<GmailPollingSnapshot, { readonly phase: "waiting" }>;

function due(
	{ revision }: { readonly revision: number },
	fromMs: number,
	waitMs = 0,
	attempt = 0,
): GmailPollingSnapshot {
	const nextDueMs = fromMs + waitMs;
	const state = { version: 1, revision, attempt, phase: "waiting", nextDueMs, fromMs };
	return restoreGmailPollingState(state);
}

/** A stored wait, and its end by the clock that nobody can set back. */
interface Wait {
	readonly generation: number;
	readonly revision: number;
	readonly endsAt: number;
}

/** Polls a mailbox at the journal's pace. One run covers every page until the mailbox is caught up. */
export class GmailPolling implements GmailAccountTask {
	readonly #services: GmailSyncServices;
	readonly #sync: GmailSync;
	readonly #waits = new Map<string, Wait>();
	constructor(services: GmailSyncServices) {
		this.#services = services;
		this.#sync = new GmailSync(services);
	}

	async step(account: MetadataAccountRef, signal: AbortSignal): Promise<GmailTaskStep> {
		let run: GmailPollingRun | number;
		try {
			run = this.#due(account);
		} catch {
			return idle(STALE_MS);
		}
		if (typeof run === "number") return idle(run);
		const step = await this.#sync.step(account, signal);
		if (step.kind === "wait") return idle(step.waitMs);
		if (step.kind === "stale") return idle(STALE_MS);
		if (step.kind === "cancelled") return idle(0);
		if (step.kind === "failed")
			return this.#finish(account, run, { kind: "error", error: step.error });
		if (step.kind === "page" && !step.more) return this.#finish(account, run, { kind: "success" });
		return WORKED;
	}

	status(account: MetadataAccountRef): GmailSyncState {
		return this.#write((scope, sql) => readGmailSyncState(sql, this.#key(scope, account)));
	}

	/** Polls at once, also after a stop, but never ahead of a retry that is still being waited for. */
	resume(account: MetadataAccountRef): void {
		const now = integer(this.#services.clock.wallMs());
		this.#write((scope, sql) => {
			setGmailSyncStop(sql, this.#key(scope, account), null);
			const snapshot = readGmailPollJournal(sql, account)?.snapshot;
			if (snapshot?.phase === "stopped" || (snapshot?.phase === "waiting" && !snapshot.attempt))
				this.#swap(sql, account, due({ revision: snapshot.revision + 1 }, now));
		});
	}

	#write<T>(work: (scope: WorkScope, sql: SqlTransaction) => T): T {
		return transact(this.#services.database, work);
	}

	#key(scope: WorkScope, account: MetadataAccountRef) {
		const { ownerId } = current.call(this.#services.cursors, scope, account);
		return { accountId: account.accountId, userId: ownerId, generation: account.generation };
	}

	/** Stores the state that follows the recorded one; the first is revision 0. */
	#swap(sql: SqlTransaction, account: MetadataAccountRef, next: GmailPollingSnapshot): void {
		const { revision } = next;
		const { kind } =
			revision === 0
				? createGmailPollJournal(sql, account, next)
				: compareAndSwapGmailPollJournal(sql, account, revision - 1, next);
		if (kind !== "written") throw new Error("Gmail polling state changed");
	}

	/** The run to go on with, which survives a restart, or how long until the next one is due. */
	#due(account: MetadataAccountRef): GmailPollingRun | number {
		const now = integer(this.#services.clock.wallMs());
		return this.#write((scope, sql) => {
			current.call(this.#services.cursors, scope, account);
			let snapshot = readGmailPollJournal(sql, account)?.snapshot;
			if (!snapshot) {
				snapshot = due({ revision: 0 }, now);
				this.#swap(sql, account, snapshot);
			} else if (snapshot.phase === "waiting" && this.#over(account, snapshot, now)) {
				snapshot = due({ revision: snapshot.revision + 1 }, now, 0, snapshot.attempt);
				this.#swap(sql, account, snapshot);
			}
			const transition = advanceGmailPolling(snapshot, { kind: "tick", nowMs: now });
			if (transition.kind === "update") {
				snapshot = transition.nextSnapshot;
				this.#swap(sql, account, snapshot);
			}
			if (snapshot.phase === "running" || snapshot.phase === "uncertain") return snapshot.active;
			return snapshot.phase === "waiting" ? nextTick(now, snapshot.nextDueMs) : MAX_WAIT_MS;
		});
	}

	/** Whether a wait has ended before its due time, because the clock was set back since. */
	#over({ accountId, generation }: MetadataAccountRef, stored: Waiting, nowMs: number): boolean {
		const { revision, nextDueMs, fromMs = nowMs } = stored;
		// No provider may ask for a longer wait.
		if (nextDueMs - nowMs > JOB_MAX_RETRY_MS) return true;
		const now = this.#services.clock.monotonicMs();
		const wait = this.#waits.get(accountId);
		if (wait?.generation === generation && wait.revision === revision)
			return nextDueMs > nowMs && now >= wait.endsAt;
		// A wait that began later than now is from before the clock was set back. It starts over.
		const endsAt = now + nextDueMs - Math.max(nowMs, fromMs);
		this.#waits.set(accountId, { generation, revision, endsAt });
		return false;
	}

	#finish(
		account: MetadataAccountRef,
		{ runRevision, attempt, startedAtMs }: GmailPollingRun,
		outcome: GmailPollingCompletionOutcome,
	): GmailTaskStep {
		const nowMs = integer(this.#services.clock.wallMs());
		try {
			this.#write((scope, sql) => {
				const key = this.#key(scope, account);
				const snapshot = readGmailPollJournal(sql, account)?.snapshot;
				if (!snapshot) return;
				const transition = completeGmailPolling(snapshot, {
					runRevision,
					attempt,
					nowMs,
					outcome,
				});
				if (transition.kind !== "update") return;
				let next = transition.nextSnapshot;
				if (next.phase === "waiting") next = { ...next, fromMs: Math.max(startedAtMs, nowMs) };
				if (next.phase === "stopped" && next.reason === "policy-stop" && outcome.kind === "error") {
					const { error } = outcome;
					const first = { nowMs, attempt: 1, cancelled: false };
					if (planGmailPollRetry(error, first).kind === "retry") {
						const wait = Math.max(COOL_DOWN_MS, error.retryAfterMs ?? 0);
						// Counted as a failed attempt, or resuming would cut this pause short.
						next = due(next, nowMs, wait, 1);
					} else setGmailSyncStop(sql, key, error.code);
				}
				this.#swap(sql, account, next);
			});
			return WORKED;
		} catch {
			return idle(STALE_MS);
		}
	}
}

export interface GmailSyncWorkersOptions {
	readonly services: GmailSyncServices;
	readonly devices: DeviceRegistry;
	/** Whether the Gmail plugin serves this account. It is asked inside a transaction. */
	readonly served: (account: Account, sql: SqlReader) => boolean;
	/** In order of urgency; after any piece of work the first one is asked again. */
	readonly tasks: readonly GmailAccountTask[];
	readonly gate: SchedulerGate;
	/** The owner's pause switch, read before every step. */
	readonly paused?: (sql: SqlReader) => boolean;
	readonly onError?: (code: SchedulerLoopError) => void;
}

interface Worker {
	readonly account: MetadataAccountRef;
	readonly loop: SchedulerLoop;
}

/** Runs exactly one worker for every connected Gmail account, and none for any other. */
export class GmailSyncWorkers {
	readonly #options: GmailSyncWorkersOptions;
	readonly #workers = new Map<string, Worker>();
	readonly #supervisor: SchedulerLoop;
	constructor(options: GmailSyncWorkersOptions) {
		this.#options = options;
		this.#supervisor = this.#loop((signal) => this.#supervise(signal));
	}

	start(): void {
		this.#supervisor.start();
	}

	/** Cancels every running step and waits until all of them have ended. */
	async stop(): Promise<void> {
		await this.#supervisor.stop();
		await Promise.all([...this.#workers.values()].map(({ loop }) => loop.stop()));
		this.#workers.clear();
	}

	/** Takes an account's next step now, or picks up accounts that were added or changed. */
	wake(accountId?: string): void {
		const worker = accountId === undefined ? undefined : this.#workers.get(accountId);
		(worker?.loop ?? this.#supervisor).wake();
	}

	running(): readonly MetadataAccountRef[] {
		return Object.freeze([...this.#workers.values()].map(({ account }) => account));
	}

	#loop(tick: (signal: AbortSignal) => Promise<number>): SchedulerLoop {
		const { gate, services, onError } = this.#options;
		return new SchedulerLoop({
			clock: services.clock,
			gate,
			tick: ({ signal }) => tick(signal),
			onError,
		});
	}

	#accounts(): readonly MetadataAccountRef[] {
		const { devices, served, services } = this.#options;
		return transact(services.database, (scope, sql) => {
			const { bootstrapDone, epoch, ownerUserId } = registryState.call(devices, sql);
			const found: MetadataAccountRef[] = [];
			if (!bootstrapDone || ownerUserId === null) return found;
			let after: string | null = null;
			for (;;) {
				const page: AccountPage = pageAccounts.call(services.accounts, scope, ownerUserId, after);
				for (const { account, generation } of page.accounts)
					if (account.channel === "email" && account.status === "active" && served(account, sql))
						found.push(
							Object.freeze({
								accountId: account.id,
								generation,
								pluginInstanceId: account.pluginInstanceId,
								ownerEpoch: epoch,
								mode: account.mode,
							}),
						);
				if (page.nextId === null) return found;
				after = page.nextId;
			}
		});
	}

	async #supervise(signal: AbortSignal): Promise<number> {
		const wanted = new Map(this.#accounts().map((account) => [account.accountId, account]));
		// A changed account gets its new worker only after the old one's last step has ended.
		await Promise.all(
			[...this.#workers].map(async ([accountId, { account, loop }]) => {
				if (sameGmailAccount(account, wanted.get(accountId))) return;
				await loop.stop();
				this.#workers.delete(accountId);
			}),
		);
		for (const account of wanted.values()) {
			if (signal.aborted) break;
			if (this.#workers.has(account.accountId)) continue;
			const loop = this.#loop((stopped) => this.#step(account, stopped));
			this.#workers.set(account.accountId, { account, loop });
			loop.start();
		}
		return MAX_WAIT_MS;
	}

	async #step(account: MetadataAccountRef, signal: AbortSignal): Promise<number> {
		const { paused, services, tasks } = this.#options;
		const held = paused ? transact(services.database, (_scope, sql) => paused(sql)) : false;
		let waitMs = MAX_WAIT_MS;
		for (const task of tasks) {
			if (held && task.requested !== true) continue;
			if (signal.aborted) return 0;
			const step = await task.step(account, signal);
			if (step.worked) return 0;
			waitMs = Math.min(waitMs, Math.max(0, Math.ceil(step.waitMs)));
		}
		return waitMs;
	}
}
