import { setImmediate as yieldTurn } from "node:timers/promises";
import { nextTick, type TimerClock } from "../kernel/clock.ts";
import {
	callable,
	type Method,
	method,
	SchedulerLoop,
	type TickContext,
} from "../outbox/scheduler-loop.ts";
import { SchedulerError, type SchedulerGate } from "../outbox/scheduler-ports.ts";
import { HOLD_RETRY_MS, snapshot } from "../outbox/scheduler-rules.ts";
import { WorkDatabase, type WorkScope } from "./database.ts";
import {
	type DueJobs,
	JOB_KINDS,
	JOB_LEASE_MS,
	JOB_MAX_HANDLES,
	JOB_MAX_RETRY_MS,
	JOB_RECOVERY_BATCH,
	type Job,
	type JobKind,
	type JobLease,
	JobQueue,
} from "./queue.ts";
import { fields, integer, WorkError } from "./values.ts";

export const JOB_RENEW_MS = 10_000;
/** The longest time between two rounds, each of which first takes back the ended leases. */
export const JOB_RECOVERY_MS = 30_000;
export const JOB_RUNNER_ACCOUNTS = 4;
const RETRY_MS = 1_000;
const FAILED_MS = { first: 15_000, most: 3_600_000 } as const;
const UNCLAIMED_MS = { first: 1_000, most: 300_000 } as const;

/** The work is done, or it needs another attempt after this wait. */
export type JobAnswer = "done" | { readonly retryInMs: number };

/** The runner claims the job, renews its lease while `run` works and stores the answer. */
export interface LeasedJobHandler {
	readonly lease: "runner";
	/**
	 * Only "done" completes the job. A throw and any other answer, or none, use up an attempt.
	 * Once the signal is aborted they don't: the job goes back as it was, without the wait.
	 */
	readonly run: (job: Job, signal: AbortSignal) => JobAnswer | Promise<JobAnswer>;
}
export type JobReference = Pick<Job, "id" | "accountId" | "ownerId" | "refId">;
/** The handler claims exactly this job and ends its lease itself. The runner ignores its result. */
export interface SelfClaimingJobHandler {
	readonly lease: "handler";
	readonly run: (job: JobReference, signal: AbortSignal) => unknown;
}
/**
 * A handler needs a time limit of its own: as many hanging ones as the runner has places stop every
 * account, and no trouble is told. An abort listener on its signal must not throw, because Node
 * would end the whole process.
 */
export type JobHandlers = Readonly<
	Partial<Record<JobKind, LeasedJobHandler | SelfClaimingJobHandler>>
>;

/**
 * DATA: a stored job is damaged, and nothing starts until it is gone. STORE: the database refuses.
 * CLOCK: the clock can't be read or can't wait. KIND: a due job has no handler. HANDLER: a handler
 * threw or gave no valid answer.
 */
export type JobRunnerError =
	| "JOBS_DATA"
	| "JOBS_STORE"
	| "JOBS_CLOCK"
	| "JOBS_KIND"
	| "JOBS_HANDLER";

export interface JobRunnerOptions {
	readonly clock: TimerClock;
	readonly gate: SchedulerGate;
	readonly database: WorkDatabase;
	readonly queue: JobQueue;
	readonly handlers: JobHandlers;
	/** How many accounts may work side by side. */
	readonly accounts?: number;
	readonly onError?: (code: JobRunnerError) => void;
}

export interface JobRunnerStatus {
	readonly state: "new" | "running" | "paused" | "stopped";
	readonly handlers: number;
}

interface Handler {
	readonly lease: "runner" | "handler";
	readonly run: Method;
}
type Result = JobAnswer | "failed" | "interrupted";
interface Run {
	readonly job: Job;
	readonly handler: Handler;
	readonly controller: AbortController;
	readonly ended: Promise<void>;
	/** Undefined when the handler claims for itself, and once the lease is lost. */
	lease: JobLease | undefined;
	/** Monotonic, like `at`: when a tick next has to renew the lease or store the result. */
	leaseEnds: number;
	at: number;
	result: Result | undefined;
}
interface Wait {
	readonly job: Job;
	readonly tries: number;
	readonly until: number;
}

const write = WorkDatabase.prototype.write;
const assertDatabase = JobQueue.prototype.assertDatabase;
const recover = JobQueue.prototype.recover;
const due = JobQueue.prototype.due;
const get = JobQueue.prototype.get;
const claim = JobQueue.prototype.claim;
const renew = JobQueue.prototype.renew;
const complete = JobQueue.prototype.complete;
const fail = JobQueue.prototype.fail;
const release = JobQueue.prototype.release;
const NEVER = Number.POSITIVE_INFINITY;

const growing = ({ first, most }: { first: number; most: number }, tries: number): number =>
	Math.min(most, first * 2 ** (tries - 1));

const refusedLease = (error: unknown): boolean =>
	error instanceof WorkError && error.code === "lease";

function answer(raw: unknown): JobAnswer {
	if (raw === "done") return raw;
	return { retryInMs: integer(fields(raw, ["retryInMs"]).retryInMs, 0, JOB_MAX_RETRY_MS) };
}

/** Refuses with SCHEDULER_CONFIG whatever the runner couldn't use as its handlers. */
export function captureHandlers(raw: unknown): ReadonlyMap<JobKind, Handler> {
	const given = snapshot(raw, [], JOB_KINDS, "SCHEDULER_CONFIG");
	const handlers = new Map<JobKind, Handler>();
	for (const kind of JOB_KINDS) {
		if (!Object.hasOwn(given, kind)) continue;
		const { lease, run } = snapshot(given[kind], ["lease", "run"], [], "SCHEDULER_CONFIG");
		if ((lease !== "runner" && lease !== "handler") || !callable(run))
			throw new SchedulerError("SCHEDULER_CONFIG");
		handlers.set(kind, { lease, run });
	}
	return handlers;
}

/**
 * Starts the queue's due jobs: one handler per account at a time, a few accounts side by side.
 * A handler only leaves its result behind. Every read and write is one short transaction in a tick
 * of the loop, so none is open while a handler starts and none follows a finished stop().
 */
export class JobRunner {
	readonly #database: WorkDatabase;
	readonly #queue: JobQueue;
	readonly #handlers: ReadonlyMap<JobKind, Handler>;
	readonly #unhandled: readonly JobKind[];
	readonly #accounts: number;
	readonly #gate: Method;
	readonly #onError: Method | undefined;
	readonly #loop: SchedulerLoop;
	/** By account. An entry stays until its handler has ended, whatever became of the lease. */
	readonly #runs = new Map<string, Run>();
	/** By job: self-claiming handlers that left their job as it was. */
	readonly #waits = new Map<string, Wait>();
	/** Accounts in the order of their last start, so that no long queue keeps another waiting. */
	readonly #served = new Set<string>();
	/** The open trouble of the database, of each kind's handler and of jobs without one. */
	readonly #troubles = new Map<string, JobRunnerError>();
	#mono = 0;
	#roundAt = 0;
	#started = false;
	#paused = false;
	#stopping = false;
	#stopped: Promise<void> | undefined;

	constructor(options: JobRunnerOptions) {
		const { clock, gate, database, queue, handlers, accounts, onError } = snapshot(
			options,
			["clock", "gate", "database", "queue", "handlers"],
			["accounts", "onError"],
			"SCHEDULER_CONFIG",
		);
		this.#gate = method(gate, "state");
		this.#handlers = captureHandlers(handlers);
		this.#unhandled = JOB_KINDS.filter((kind) => !this.#handlers.has(kind));
		if (onError !== undefined && !callable(onError)) throw new SchedulerError("SCHEDULER_CONFIG");
		this.#onError = onError;
		this.#database = database as WorkDatabase;
		this.#queue = queue as JobQueue;
		try {
			assertDatabase.call(this.#queue, this.#database);
			this.#accounts = integer(accounts ?? JOB_RUNNER_ACCOUNTS, 1, JOB_MAX_HANDLES);
		} catch {
			throw new SchedulerError("SCHEDULER_CONFIG");
		}
		this.#loop = new SchedulerLoop({
			clock: clock as TimerClock,
			// The runner asks its own gate, because leases are renewed while it is paused.
			gate: { state: () => "running" },
			tick: (context) => this.#tick(context),
			onError: (code) => this.#tell(code === "SCHEDULER_STORE" ? "JOBS_STORE" : "JOBS_CLOCK"),
		});
	}

	/** Begins with a round at once; SCHEDULER_STATE once started or stopped. */
	start(): void {
		if (this.#stopping) throw new SchedulerError("SCHEDULER_STATE");
		this.#loop.start();
		this.#started = true;
	}

	/** For callers that have just stored a job, or opened the gate. Several calls make one round. */
	wake(): void {
		this.#loop.wake();
	}

	/** A wake that also asks again about the jobs which their own handlers left as they were. */
	recheck(): void {
		this.#waits.clear();
		this.#loop.wake();
	}

	/**
	 * Idempotent; aborts every handler's signal and resolves once all of them have ended and their
	 * results are stored, or the database has refused them. A handler must not wait for it.
	 */
	stop(): Promise<void> {
		this.#stopped ??= this.#stop();
		return this.#stopped;
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.stop();
	}

	status(): JobRunnerStatus {
		const active = this.#paused ? "paused" : this.#started ? "running" : "new";
		return Object.freeze({
			state: this.#stopping ? "stopped" : active,
			handlers: this.#runs.size,
		});
	}

	async #stop(): Promise<void> {
		this.#stopping = true;
		const running = [...this.#runs.values()];
		for (const { controller } of running) controller.abort();
		// The loop goes on until then, so a handler that ends slowly keeps its lease.
		await Promise.all(running.map(({ ended }) => ended));
		await this.#loop.stop();
		for (const run of this.#runs.values()) this.#settle(run, this.#mono);
		this.#runs.clear();
	}

	#tick({ reason, now: { mono } }: TickContext): number {
		if (mono < this.#mono) this.#replan();
		this.#mono = mono;
		for (const run of this.#runs.values()) {
			if (run.at > mono) continue;
			if (run.result === undefined) this.#renew(run, mono);
			else if (this.#settle(run, mono)) this.#runs.delete(run.job.accountId);
			else run.at = mono + RETRY_MS;
		}
		if (!this.#stopping && (reason !== "timer" || mono >= this.#roundAt))
			this.#roundAt = mono + this.#round(mono);
		let next = this.#stopping ? NEVER : this.#roundAt;
		for (const { at } of this.#runs.values()) next = Math.min(next, at);
		return nextTick(mono, next);
	}

	/** One reading far ahead of the clock puts every planned time out of reach. */
	#replan(): void {
		this.#roundAt = 0;
		this.#waits.clear();
		for (const run of this.#runs.values()) if (run.lease !== undefined) run.at = 0;
	}

	/** Takes ended leases back, starts what is due and returns the wait until the next round. */
	#round(mono: number): number {
		if (!this.#open()) return HOLD_RETRY_MS;
		let wait = JOB_RECOVERY_MS;
		try {
			let taken: number;
			do taken = this.#write((scope) => recover.call(this.#queue, scope));
			while (taken >= JOB_RECOVERY_BATCH);
			const { lost, found, stray } = this.#write((scope) => this.#find(scope, mono));
			for (const run of lost) this.#lose(run);
			if (stray) this.#trouble("unhandled", "JOBS_KIND");
			const served = [...this.#served];
			const turn = ({ accountId }: Job): number => served.indexOf(accountId);
			for (const job of found.jobs.toSorted((a, b) => turn(a) - turn(b))) {
				if (this.#runs.size >= this.#accounts) break;
				if (this.#runs.has(job.accountId)) continue;
				if (!this.#open() || this.#stopping) return HOLD_RETRY_MS;
				if (!this.#start(job, mono)) wait = RETRY_MS;
			}
			// A lease that ended after recover() is taken back in the next round.
			if (found.nextAt !== null)
				wait = Math.min(wait, found.nextAt > found.at ? found.nextAt - found.at : RETRY_MS);
			for (const { until } of this.#waits.values())
				if (until > mono) wait = Math.min(wait, until - mono);
			this.#troubles.delete("database");
			return wait;
		} catch (error) {
			this.#refused(error);
			return HOLD_RETRY_MS;
		}
	}

	#find(
		scope: WorkScope,
		mono: number,
	): { readonly lost: readonly Run[]; readonly found: DueJobs; readonly stray: boolean } {
		const stored = (job: Job): Job | undefined => get.call(this.#queue, scope, job.id);
		const unchanged = (job: Job): boolean => {
			const now = stored(job);
			return (
				now?.state === job.state &&
				now.attempts === job.attempts &&
				now.nextAt === job.nextAt &&
				now.leaseUntil === job.leaseUntil
			);
		};
		// Of a handler that claims for itself the runner knows no lease, only that its job is cancelled.
		const lost = [...this.#runs.values()].filter(({ job, lease }) =>
			lease === undefined ? stored(job)?.state === "CANCELLED" : !unchanged(lease.job),
		);
		for (const [id, { job }] of this.#waits) if (!unchanged(job)) this.#waits.delete(id);
		const ids = [...this.#waits].filter(([, { until }]) => until > mono).map(([id]) => id);
		const found = due.call(this.#queue, scope, JOB_MAX_HANDLES, { kinds: this.#unhandled, ids });
		// The handlers never change, so this trouble is never over and needs no second look.
		const stray =
			this.#unhandled.length > 0 &&
			!this.#troubles.has("unhandled") &&
			due.call(this.#queue, scope, 1, { kinds: [...this.#handlers.keys()] }).jobs.length > 0;
		return { lost, found, stray };
	}

	#start(job: Job, mono: number): boolean {
		const handler = this.#handlers.get(job.kind);
		if (handler === undefined) return false;
		let lease: JobLease | undefined;
		if (handler.lease === "runner") {
			lease = this.#write((scope) => claim.call(this.#queue, scope, job.accountId, job.id));
			if (lease === undefined) return false;
		}
		const { promise: ended, resolve } = Promise.withResolvers<void>();
		const run: Run = {
			job: lease?.job ?? job,
			handler,
			controller: new AbortController(),
			ended,
			lease,
			leaseEnds: mono + JOB_LEASE_MS,
			at: lease === undefined ? NEVER : mono + JOB_RENEW_MS,
			result: undefined,
		};
		this.#runs.set(job.accountId, run);
		this.#served.delete(job.accountId);
		this.#served.add(job.accountId);
		if (this.#stopping) {
			// The stop came while the job was being claimed.
			run.result = "interrupted";
			run.at = 0;
			resolve();
		} else void this.#drive(run).then(resolve);
		return true;
	}

	async #drive(run: Run): Promise<void> {
		const { job, controller } = run;
		const { lease, run: work } = run.handler;
		const { signal } = controller;
		let result: Result;
		try {
			if (lease === "runner") result = answer(await work(job, signal));
			else {
				const { id, accountId, ownerId, refId } = job;
				await work(Object.freeze({ id, accountId, ownerId, refId }), signal);
				result = "done";
			}
			this.#troubles.delete(job.kind);
		} catch {
			result = "failed";
			if (!signal.aborted) this.#trouble(job.kind, "JOBS_HANDLER");
		}
		run.result = signal.aborted && result !== "done" ? "interrupted" : result;
		run.at = 0;
		// Handlers that end at once would otherwise keep the rest of the hub from its turn.
		await yieldTurn();
		this.#loop.wake();
	}

	/** Stores a handler's result; false when the store refused and may still take it. */
	#settle(run: Run, mono: number): boolean {
		const { job, handler, lease, result } = run;
		if (handler.lease === "handler") {
			const tries = (this.#waits.get(job.id)?.tries ?? 0) + 1;
			this.#waits.set(job.id, { job, tries, until: mono + growing(UNCLAIMED_MS, tries) });
			return true;
		}
		if (lease === undefined || result === undefined || mono >= run.leaseEnds) return true;
		try {
			this.#write((scope) => {
				if (result === "done") complete.call(this.#queue, scope, lease);
				// fail() would count an attempt that only the stop cut off, and end the job at its last.
				else if (result === "interrupted") release.call(this.#queue, scope, lease);
				else if (result === "failed")
					fail.call(this.#queue, scope, lease, growing(FAILED_MS, job.attempts));
				else fail.call(this.#queue, scope, lease, result.retryInMs);
			});
			return true;
		} catch (error) {
			if (refusedLease(error)) return true;
			this.#refused(error);
			return false;
		}
	}

	#renew(run: Run, mono: number): void {
		const { lease } = run;
		if (lease === undefined || mono >= run.leaseEnds) {
			this.#lose(run);
			return;
		}
		try {
			run.lease = this.#write((scope) => renew.call(this.#queue, scope, lease));
			run.leaseEnds = mono + JOB_LEASE_MS;
			run.at = mono + JOB_RENEW_MS;
		} catch (error) {
			if (refusedLease(error)) this.#lose(run);
			else {
				run.at = mono + RETRY_MS;
				this.#refused(error);
			}
		}
	}

	/** Whatever the handler still answers is dropped; its account stays taken until it has ended. */
	#lose(run: Run): void {
		run.lease = undefined;
		run.at = run.result === undefined ? NEVER : 0;
		run.controller.abort();
	}

	#open(): boolean {
		let open = false;
		try {
			open = this.#gate() === "running";
		} catch {
			// A gate that can't answer is closed.
		}
		this.#paused = !open;
		return open;
	}

	#write<T>(work: (scope: WorkScope) => T): T {
		return write.call(this.#database, work) as T;
	}

	/** Over with the next round that gets through. */
	#refused(error: unknown): void {
		const damaged = error instanceof WorkError && error.code === "data";
		this.#trouble("database", damaged ? "JOBS_DATA" : "JOBS_STORE");
	}

	/** Told once, until it is over. */
	#trouble(source: "database" | "unhandled" | JobKind, code: JobRunnerError): void {
		if (this.#troubles.get(source) === code) return;
		this.#troubles.set(source, code);
		this.#tell(code);
	}

	#tell(code: JobRunnerError): void {
		const onError = this.#onError;
		try {
			// Observe asynchronous failures without waiting for the listener to settle.
			void Promise.resolve(onError?.(code)).catch(() => {});
		} catch {
			// A failing listener never stops the runner.
		}
	}
}
