import { afterEach, describe, expect, it, vi } from "vitest";
import { EventLog } from "../../src/events/log.ts";
import {
	JOB_LEASE_MS,
	JOB_MAX_RETRY_MS,
	JOB_RECOVERY_BATCH,
	type Job,
	type JobInput,
	type JobLease,
	JobQueue,
} from "../../src/jobs/queue.ts";
import {
	JOB_RECOVERY_MS,
	JOB_RENEW_MS,
	type JobAnswer,
	type JobHandlers,
	type JobReference,
	JobRunner,
	type JobRunnerOptions,
} from "../../src/jobs/runner.ts";
import { SchedulerError } from "../../src/outbox/scheduler-ports.ts";
import { openEncrypted } from "../../src/store/open.ts";
import { FakeClock, settle } from "../kernel/fake-clock.ts";
import { nativeBinding } from "../store/helpers.ts";
import { ACCOUNT, fixture, OWNER, REF, testId } from "./fixture.ts";

const OTHER = testId(20);
const THIRD = testId(21);
const START = Date.UTC(2026, 9, 17);
const MINUTE = 60_000;
const DAY = 86_400_000;
const CANARY = "DYTEST-PRIVATE-JOB-ERROR";
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

interface Call {
	readonly job: Job;
	readonly signal: AbortSignal;
	readonly end: (answer: unknown) => void;
	readonly fail: () => void;
}
type Hook = (() => void) | undefined;

async function harness() {
	const f = await fixture();
	cleanups.push(f.cleanup);
	const clock = new FakeClock(START, 50_000);
	/** Run once, inside the queue's transaction: where it reads the time or appends an event. */
	const hooks: { time: Hook; event: Hook } = { time: undefined, event: undefined };
	const hook = (name: keyof typeof hooks): void => {
		const run = hooks[name];
		hooks[name] = undefined;
		run?.();
	};
	const events = new EventLog(f.database, () => {
		hook("event");
		return clock.wall;
	});
	const queue = new JobQueue(f.database, events, {
		wallMs: () => {
			hook("time");
			return clock.wall;
		},
		monotonicMs: () => clock.mono,
	});
	const gate = {
		open: true,
		asked: 0,
		state: (): "running" | "paused" => {
			gate.asked++;
			return gate.open ? "running" : "paused";
		},
	};
	const troubles: string[] = [];
	const calls: Call[] = [];
	/** A leased handler that works until the test ends it. */
	const manual = {
		lease: "runner" as const,
		run: (job: Job, signal: AbortSignal): Promise<JobAnswer> => {
			const { promise, resolve, reject } = Promise.withResolvers<unknown>();
			calls.push({
				job,
				signal,
				end: resolve,
				fail: () => reject(new Error(CANARY)),
			});
			return promise as Promise<JobAnswer>;
		},
	};
	const build = (handlers: JobHandlers, more: Partial<JobRunnerOptions> = {}): JobRunner => {
		const runner = new JobRunner({
			clock,
			gate,
			database: f.database,
			queue,
			handlers,
			onError: (code) => troubles.push(code),
			...more,
		});
		cleanups.push(async () => {
			const stopping = runner.stop();
			for (const { fail } of calls) fail();
			await stopping;
		});
		return runner;
	};
	const run = async (
		handlers: JobHandlers = { draft: manual },
		more: Partial<JobRunnerOptions> = {},
	): Promise<JobRunner> => {
		const runner = build(handlers, more);
		runner.start();
		await settle();
		return runner;
	};
	const add = (n: number, more: Partial<JobInput> = {}): Job =>
		f.database.write((scope) =>
			queue.enqueue(scope, {
				id: testId(n),
				accountId: ACCOUNT,
				ownerId: OWNER,
				kind: "draft",
				refId: REF,
				...more,
			}),
		);
	const stored = (n: number): Job | undefined =>
		f.database.write((scope) => queue.get(scope, testId(n)));
	const cancel = (n: number): boolean =>
		f.database.write((scope) => queue.cancel(scope, testId(n)));
	const change = (sql: string, ...values: (string | number)[]): void => {
		f.store.write((tx) => tx.run(sql, values));
	};
	const head = (): number | undefined =>
		f.store.read((sql) => sql.get<{ n: number }>("SELECT last_seq AS n FROM event_meta")?.n);
	const last = (n: number): Call => {
		const call = calls.findLast(({ job }) => job.id === testId(n));
		if (call === undefined) throw new Error("This job was never started");
		return call;
	};
	const started = (): number[] => calls.map(({ job }) => Number.parseInt(job.id, 16));
	const finish = async (n: number, answer: unknown = "done"): Promise<void> => {
		last(n).end(answer);
		await settle(4);
	};
	const breaks = async (n: number): Promise<void> => {
		last(n).fail();
		await settle(4);
	};
	/** Stops at the end of every wait, so a runner that spins never gets through. */
	const pass = async (ms: number): Promise<void> => {
		const end = clock.mono + ms;
		await settle();
		for (let turns = 0; turns === 0 || clock.mono < end; turns++) {
			if (turns > 20 + ms / 500) throw new Error("The runner spins");
			const next = Math.min(end, ...clock.pending().map(({ dueMono }) => dueMono));
			clock.advance(Math.max(0, next - clock.mono));
			await settle(4);
		}
	};
	const raw = openEncrypted({ filename: f.filename, nativeBinding }, f.key);
	cleanups.push(() => void raw.close());
	/** Differs after every transaction that another connection has written. */
	const version = (): unknown => raw.pragma("data_version", { simple: true });
	return {
		...f,
		clock,
		queue,
		hooks,
		gate,
		troubles,
		calls,
		manual,
		build,
		run,
		add,
		stored,
		cancel,
		change,
		head,
		last,
		started,
		finish,
		breaks,
		pass,
		version,
	};
}

function refusal(action: () => unknown): unknown {
	try {
		action();
	} catch (error) {
		if (error instanceof SchedulerError) return error.code;
		throw error;
	}
	return undefined;
}

describe("starting jobs", () => {
	it("claims a due job, hands it over frozen and completes it", async () => {
		const h = await harness();
		h.add(100);
		// The handler may write at once: no transaction is open while it runs.
		const run = vi.fn((job: Job, signal: AbortSignal) => {
			expect(h.stored(100)).toEqual(job);
			return h.manual.run(job, signal);
		});
		await h.run({ draft: { lease: "runner", run } });
		expect(run.mock.calls[0]).toHaveLength(2);
		const { job, signal } = h.last(100);
		expect(job).toMatchObject({ state: "RUNNING", attempts: 1, refId: REF });
		expect(Object.isFrozen(job)).toBe(true);
		expect(signal.aborted).toBe(false);
		await h.finish(100);
		expect(h.stored(100)).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
		await h.pass(2 * MINUTE);
		expect(h.started()).toEqual([100]);
		expect(h.troubles).toEqual([]);
	});

	it("works through an account's jobs one by one and through two accounts side by side", async () => {
		const h = await harness();
		for (const n of [100, 101, 102]) h.add(n);
		for (const n of [110, 111]) h.add(n, { accountId: OTHER });
		const runner = await h.run();
		expect(h.started()).toEqual([100, 110]);
		expect(runner.status()).toEqual({ state: "running", handlers: 2 });
		runner.wake();
		await h.pass(MINUTE);
		expect(h.started()).toEqual([100, 110]);
		await h.finish(110);
		expect(h.started()).toEqual([100, 110, 111]);
		await h.finish(100);
		await h.finish(101);
		expect(h.started()).toEqual([100, 110, 111, 101, 102]);
		await h.finish(102);
		await h.finish(111);
		expect(runner.status()).toEqual({ state: "running", handlers: 0 });
	});

	it("lets a handler that hangs block its own account and nothing else", async () => {
		const h = await harness();
		h.add(100);
		h.add(101);
		for (const n of [110, 111, 112]) h.add(n, { accountId: OTHER });
		await h.run();
		for (const n of [110, 111, 112]) {
			await h.pass(10 * MINUTE);
			await h.finish(n);
		}
		expect(h.started()).toEqual([100, 110, 111, 112]);
		expect(h.stored(101)).toMatchObject({ state: "PENDING", attempts: 0 });
		await h.finish(100);
		expect(h.started().at(-1)).toBe(101);
	});

	it("lets four accounts work side by side unless it is told otherwise", async () => {
		const h = await harness();
		for (let n = 0; n < 5; n++) h.add(100 + n, { accountId: testId(20 + n) });
		const runner = await h.run();
		expect(runner.status().handlers).toBe(4);
		expect(h.started()).toEqual([100, 101, 102, 103]);
		await h.finish(102);
		expect(h.started()).toEqual([100, 101, 102, 103, 104]);
	});

	it("keeps to its number of accounts, the longest due first", async () => {
		const h = await harness();
		h.add(100, { accountId: THIRD });
		h.clock.wall++;
		h.add(110);
		h.clock.wall++;
		h.add(120, { accountId: OTHER });
		await h.run(undefined, { accounts: 2 });
		expect(h.started()).toEqual([100, 110]);
		await h.finish(110);
		expect(h.started()).toEqual([100, 110, 120]);
	});

	it("gives every account its turn, however long the queue of another is", async () => {
		const h = await harness();
		for (const n of [100, 101, 102, 103]) h.add(n);
		h.clock.wall++;
		for (const n of [110, 111]) h.add(n, { accountId: OTHER });
		h.add(120, { accountId: THIRD });
		await h.run(undefined, { accounts: 1 });
		for (const n of [100, 110, 120, 101, 111, 102]) await h.finish(n);
		expect(h.started()).toEqual([100, 110, 120, 101, 111, 102, 103]);
	});

	it("lets the rest of the hub have a turn between jobs that end at once", async () => {
		const h = await harness();
		for (let n = 100; n < 120; n++) h.add(n);
		let ended = 0;
		const run = (): JobAnswer => {
			ended++;
			return "done";
		};
		const runner = h.build({ draft: { lease: "runner", run } });
		runner.start();
		await settle(3);
		expect(ended).toBeGreaterThan(0);
		expect(ended).toBeLessThan(6);
		await settle(60);
		expect(ended).toBe(20);
	});
});

describe("running a job again", () => {
	it("waits exactly until the stored time, longer after each failure, up to the maximum", async () => {
		const h = await harness();
		h.add(100, { maxAttempts: 4 });
		await h.run();
		for (const wait of [15_000, 30_000, 60_000]) {
			const calls = h.calls.length;
			await h.breaks(100);
			expect(h.stored(100)).toMatchObject({ state: "PENDING", nextAt: h.clock.wall + wait });
			await h.pass(wait - 1);
			expect(h.calls).toHaveLength(calls);
			await h.pass(1);
			expect(h.calls).toHaveLength(calls + 1);
		}
		await h.breaks(100);
		expect(h.stored(100)).toMatchObject({ state: "FAILED", attempts: 4 });
		await h.pass(60 * MINUTE);
		expect(h.calls).toHaveLength(4);
		expect(h.troubles).toEqual(["JOBS_HANDLER"]);
	});

	it("never waits longer than an hour after a failure", async () => {
		const h = await harness();
		h.add(100, { maxAttempts: 20 });
		h.change("UPDATE main.jobs SET attempts=17 WHERE id=?", testId(100));
		await h.run();
		await h.breaks(100);
		expect(h.stored(100)).toMatchObject({ attempts: 18, nextAt: h.clock.wall + 60 * MINUTE });
	});

	it("gives a handler the wait that it asks for, within its attempts", async () => {
		const h = await harness();
		h.add(100, { maxAttempts: 2 });
		await h.run();
		await h.finish(100, { retryInMs: 100_000 });
		expect(h.stored(100)).toMatchObject({ state: "PENDING", nextAt: h.clock.wall + 100_000 });
		await h.pass(99_999);
		expect(h.started()).toEqual([100]);
		await h.pass(1);
		expect(h.started()).toEqual([100, 100]);
		await h.finish(100, { retryInMs: 0 });
		expect(h.stored(100)).toMatchObject({ state: "FAILED", attempts: 2 });
		expect(h.troubles).toEqual([]);
	});

	it.each([
		[undefined],
		[null],
		["ok"],
		[{}],
		[{ retryInMs: -1 }],
		[{ retryInMs: 0.5 }],
		[{ retryInMs: JOB_MAX_RETRY_MS + 1 }],
		[{ retryInMs: 1, reason: CANARY }],
	])("counts %j as a failed attempt, so that no job ends without its work", async (answer) => {
		const h = await harness();
		h.add(100);
		await h.run();
		h.last(100).end(answer);
		await settle(4);
		expect(h.stored(100)).toMatchObject({ state: "PENDING", nextAt: h.clock.wall + 15_000 });
		expect(h.troubles).toEqual(["JOBS_HANDLER"]);
	});

	it("tells of a failing handler once, until one of its kind succeeds", async () => {
		const h = await harness();
		h.add(100);
		h.add(110, { accountId: OTHER, kind: "sync" });
		const runner = await h.run({ draft: h.manual, sync: h.manual });
		await h.breaks(100);
		await h.pass(15_000);
		await h.breaks(100);
		expect(h.troubles).toEqual(["JOBS_HANDLER"]);
		await h.finish(110);
		await h.pass(30_000);
		await h.finish(100);
		h.add(101);
		runner.wake();
		await settle();
		await h.breaks(101);
		expect(h.troubles).toEqual(["JOBS_HANDLER", "JOBS_HANDLER"]);
	});
});

describe("handlers that claim for themselves", () => {
	const claiming = (h: Awaited<ReturnType<typeof harness>>, end: (lease: JobLease) => void) => ({
		lease: "handler" as const,
		run: vi.fn((job: JobReference, _signal: AbortSignal) => {
			const lease = h.database.write((scope) => h.queue.claim(scope, job.accountId, job.id));
			if (lease === undefined) throw new Error("The job was already claimed");
			end(lease);
		}),
	});

	it("get the job's four identifiers and an unclaimed job", async () => {
		const h = await harness();
		h.add(100, { kind: "sync" });
		h.add(101, { kind: "sync" });
		const sync = claiming(h, (lease) =>
			h.database.write((scope) => h.queue.complete(scope, lease)),
		);
		await h.run({ sync });
		await settle(6);
		expect(sync.run.mock.calls.map(([job]) => job)).toEqual(
			[100, 101].map((n) => ({
				id: testId(n),
				accountId: ACCOUNT,
				ownerId: OWNER,
				refId: REF,
			})),
		);
		expect(Object.isFrozen(sync.run.mock.calls[0]?.[0])).toBe(true);
		expect(h.stored(100)).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
		await h.pass(5 * MINUTE);
		expect(sync.run).toHaveBeenCalledTimes(2);
		expect(h.troubles).toEqual([]);
	});

	it.each(["returns", "throws", "rejects", "gives the job back"])(
		"aren't called in a loop when one of them %s without an attempt",
		async (what) => {
			const h = await harness();
			h.add(100, { kind: "sync" });
			h.add(101);
			const start = h.clock.mono;
			const seconds: number[] = [];
			const run = (job: JobReference): unknown => {
				seconds.push((h.clock.mono - start) / 1_000);
				if (what === "throws") throw new Error(CANARY);
				if (what === "rejects") return Promise.reject(new Error(CANARY));
				if (what === "returns") return undefined;
				const lease = h.database.write((scope) => h.queue.claim(scope, job.accountId, job.id));
				return h.database.write((scope) => h.queue.release(scope, lease as JobLease));
			};
			await h.run({ sync: { lease: "handler", run }, draft: h.manual });
			// The account's other job doesn't wait for this one.
			expect(h.started()).toEqual([101]);
			await h.finish(101);
			await h.pass(30 * MINUTE);
			expect(seconds).toEqual([0, 1, 3, 7, 15, 31, 63, 127, 255, 511, 811, 1111, 1411, 1711]);
			expect(h.stored(100)).toMatchObject({ state: "PENDING", attempts: 0 });
			expect(h.troubles).toEqual(/throws|rejects/.test(what) ? ["JOBS_HANDLER"] : []);
		},
	);

	it("are called at once, and with short waits again, when the stored job has changed", async () => {
		const h = await harness();
		h.add(100, { kind: "sync" });
		const run = vi.fn();
		const runner = await h.run({ sync: { lease: "handler", run } });
		await h.pass(20_000);
		expect(run).toHaveBeenCalledTimes(5);
		runner.wake();
		await settle();
		expect(run).toHaveBeenCalledTimes(5);
		h.database.write((scope) => {
			h.queue.fail(scope, h.queue.claim(scope, ACCOUNT) as JobLease, 0);
		});
		runner.wake();
		await settle();
		expect(run).toHaveBeenCalledTimes(6);
		await h.pass(1_000);
		expect(run).toHaveBeenCalledTimes(7);
	});

	it("are asked again at once after a recheck, however long they were going to wait", async () => {
		const h = await harness();
		h.add(100, { kind: "sync" });
		const run = vi.fn();
		const runner = await h.run({ sync: { lease: "handler", run } });
		await h.pass(10 * MINUTE);
		const calls = run.mock.calls.length;
		runner.wake();
		await settle();
		expect(run).toHaveBeenCalledTimes(calls);
		runner.recheck();
		await settle();
		expect(run).toHaveBeenCalledTimes(calls + 1);
		// The waits begin with the shortest one again.
		await h.pass(1_000);
		expect(run).toHaveBeenCalledTimes(calls + 2);
		await runner.stop();
		runner.recheck();
		await settle();
		expect(run).toHaveBeenCalledTimes(calls + 2);
	});

	it("end a job that they fail without a wait at its maximum", async () => {
		const h = await harness();
		h.add(100, { kind: "sync", maxAttempts: 3 });
		const sync = claiming(h, (lease) => h.database.write((scope) => h.queue.fail(scope, lease, 0)));
		await h.run({ sync });
		await settle(12);
		expect(h.stored(100)).toMatchObject({ state: "FAILED", attempts: 3 });
		await h.pass(5 * MINUTE);
		expect(sync.run).toHaveBeenCalledTimes(3);
	});

	it("keep their account until they end, and hear when their job is cancelled", async () => {
		const h = await harness();
		h.add(100, { kind: "sync" });
		h.add(101);
		const { promise, resolve } = Promise.withResolvers<void>();
		const signals: AbortSignal[] = [];
		const run = (_job: JobReference, signal: AbortSignal): Promise<void> => {
			signals.push(signal);
			return promise;
		};
		const runner = await h.run({ sync: { lease: "handler", run }, draft: h.manual });
		await h.pass(MINUTE);
		expect(signals).toHaveLength(1);
		expect(signals[0]?.aborted).toBe(false);
		h.cancel(100);
		runner.wake();
		await settle();
		expect(signals[0]?.aborted).toBe(true);
		expect(h.started()).toEqual([]);
		resolve();
		await settle(4);
		expect(h.started()).toEqual([101]);
		expect(signals).toHaveLength(1);
	});
});

describe("leases", () => {
	it("are renewed for as long as the handler works", async () => {
		const h = await harness();
		h.add(100);
		await h.run();
		for (let turn = 0; turn < 30; turn++) {
			await h.pass(JOB_RENEW_MS);
			expect(h.stored(100)).toMatchObject({
				state: "RUNNING",
				attempts: 1,
				leaseUntil: h.clock.wall + JOB_LEASE_MS,
			});
		}
		expect(h.last(100).signal.aborted).toBe(false);
		await h.finish(100);
		expect(h.stored(100)).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
		expect(h.calls).toHaveLength(1);
	});

	it.each(["a wake", "the next renewal"])(
		"end with the job's cancellation: %s aborts the handler, and its late success writes nothing",
		async (when) => {
			const h = await harness();
			h.add(100);
			const runner = await h.run();
			h.cancel(100);
			const { signal } = h.last(100);
			expect(signal.aborted).toBe(false);
			if (when === "a wake") runner.wake();
			await (when === "a wake" ? settle() : h.pass(JOB_RENEW_MS));
			expect(signal.aborted).toBe(true);
			h.add(101);
			runner.wake();
			await h.pass(MINUTE);
			expect(h.started()).toEqual([100]);
			const [job, head] = [h.stored(100), h.head()];
			h.cancel(101);
			await h.finish(100);
			expect(h.stored(100)).toEqual(job);
			expect(job).toMatchObject({ state: "CANCELLED", attempts: 1 });
			expect(h.head()).toBe((head ?? 0) + 1);
			expect(runner.status().handlers).toBe(0);
			expect(h.troubles).toEqual([]);
		},
	);

	it("that were taken back start the job again only when its first handler has ended", async () => {
		const h = await harness();
		h.add(100);
		await h.run();
		h.clock.wall += JOB_LEASE_MS;
		await h.pass(15_000);
		expect(h.last(100).signal.aborted).toBe(true);
		await h.pass(2 * MINUTE);
		expect(h.stored(100)).toMatchObject({ state: "PENDING", attempts: 1 });
		expect(h.calls).toHaveLength(1);
		await h.finish(100);
		expect(h.calls).toHaveLength(2);
		expect(h.stored(100)).toMatchObject({ state: "RUNNING", attempts: 2 });
		await h.finish(100);
		expect(h.stored(100)).toMatchObject({ state: "SUCCEEDED", attempts: 2 });
	});

	it("of a former process are all taken back at the start, however many there are", async () => {
		const h = await harness();
		const count = JOB_RECOVERY_BATCH * 2 + 5;
		h.database.write((scope) => {
			for (let n = 0; n < count; n++) {
				const accountId = testId(1_000 + n);
				h.queue.enqueue(scope, {
					id: testId(2_000 + n),
					accountId,
					ownerId: OWNER,
					kind: "retention",
					refId: REF,
				});
				h.queue.claim(scope, accountId);
			}
		});
		const states = (): unknown =>
			h.store.read((sql) =>
				sql.all("SELECT state,count(*) AS n FROM jobs GROUP BY state ORDER BY state"),
			);
		expect(states()).toEqual([{ state: "RUNNING", n: count }]);
		h.clock.wall += JOB_LEASE_MS;
		await h.run();
		expect(states()).toEqual([{ state: "PENDING", n: count }]);
	});

	it("of somebody else are taken back when they end, without a claim for that account", async () => {
		const h = await harness();
		h.add(100);
		h.database.write((scope) => h.queue.claim(scope, ACCOUNT));
		await h.run();
		await h.pass(JOB_LEASE_MS - 1);
		expect(h.calls).toEqual([]);
		await h.pass(1);
		expect(h.last(100).job.attempts).toBe(2);
	});
});

describe("waiting", () => {
	it("looks again after thirty seconds, or at once when it is woken", async () => {
		const h = await harness();
		const runner = await h.run();
		h.add(100);
		await h.pass(JOB_RECOVERY_MS - 1);
		expect(h.started()).toEqual([]);
		await h.pass(1);
		expect(h.started()).toEqual([100]);
		h.add(110, { accountId: OTHER });
		runner.wake();
		await settle();
		expect(h.started()).toEqual([100, 110]);
	});

	it("makes one round of several wakes, and one more for a wake during a round", async () => {
		const h = await harness();
		const run = (job: Job, signal: AbortSignal): Promise<JobAnswer> => {
			if (job.id === testId(100)) {
				h.add(110, { accountId: OTHER });
				runner.wake();
			}
			return h.manual.run(job, signal);
		};
		const runner = await h.run({ draft: { lease: "runner", run } });
		expect(h.gate.asked).toBe(1);
		for (let n = 0; n < 5; n++) runner.wake();
		await settle();
		expect(h.gate.asked).toBe(2);
		h.add(100);
		runner.wake();
		await h.pass(0);
		expect(h.started()).toEqual([100, 110]);
	});

	it("looks again a second later when a job could no longer be claimed", async () => {
		const h = await harness();
		h.add(100);
		h.add(110, { accountId: OTHER });
		h.database.write((scope) =>
			h.queue.fail(scope, h.queue.claim(scope, OTHER) as JobLease, 1_000),
		);
		h.clock.advance(1_000);
		const run = (job: Job, signal: AbortSignal): Promise<JobAnswer> => {
			// The other account's job isn't due any more when its turn comes.
			if (job.id === testId(100)) h.clock.wall -= 10;
			return h.manual.run(job, signal);
		};
		await h.run({ draft: { lease: "runner", run } });
		expect(h.started()).toEqual([100]);
		await h.pass(999);
		expect(h.started()).toEqual([100]);
		await h.pass(1);
		expect(h.started()).toEqual([100, 110]);
	});

	it("looks again a second later when a lease ended while it looked", async () => {
		const h = await harness();
		h.add(100);
		h.database.write((scope) => h.queue.claim(scope, ACCOUNT));
		const runner = await h.run();
		await h.pass(JOB_LEASE_MS - 1);
		h.hooks.time = () => {
			h.hooks.time = () => {
				h.clock.wall++;
			};
		};
		runner.wake();
		await h.pass(999);
		expect(h.hooks.time).toBeUndefined();
		expect(h.started()).toEqual([]);
		await h.pass(1);
		expect(h.started()).toEqual([100]);
	});

	it("finds a job early when the wall clock jumps past its time", async () => {
		const h = await harness();
		h.add(100);
		await h.run();
		await h.finish(100, { retryInMs: DAY });
		await h.pass(MINUTE);
		h.clock.wall += DAY;
		await h.pass(15_000);
		expect(h.started()).toEqual([100, 100]);
	});

	it("neither spins nor sleeps when the wall clock jumps back, and keeps what runs", async () => {
		const h = await harness();
		h.add(100);
		h.add(110, { accountId: OTHER });
		const runner = await h.run();
		await h.breaks(110);
		h.clock.wall -= DAY;
		const waits = h.clock.waits.length;
		await h.pass(10 * MINUTE);
		expect(h.clock.waits.length - waits).toBeLessThan(130);
		expect(h.stored(100)).toMatchObject({ state: "RUNNING", attempts: 1 });
		expect(h.last(100).signal.aborted).toBe(false);
		h.add(120, { accountId: THIRD });
		runner.wake();
		await settle();
		expect(h.started()).toEqual([100, 110, 120]);
		h.clock.wall += DAY;
		await h.pass(15_000);
		expect(h.started()).toEqual([100, 110, 120, 110]);
	});

	it("goes on after one monotonic reading far ahead of the clock", async () => {
		const h = await harness();
		h.add(110, { accountId: OTHER });
		h.add(120, { accountId: THIRD, kind: "sync" });
		const sync = vi.fn();
		const runner = await h.run({ draft: h.manual, sync: { lease: "handler", run: sync } });
		await h.finish(110, { retryInMs: 40_000 });
		h.add(100);
		h.clock.mono += DAY;
		runner.wake();
		await settle();
		expect(h.started()).toEqual([110, 100]);
		expect(sync).toHaveBeenCalledTimes(2);
		h.clock.mono -= DAY;
		h.clock.elapse();
		await settle();
		expect(h.troubles).toEqual(["JOBS_CLOCK"]);
		await h.pass(45_000);
		expect(h.started()).toEqual([110, 100, 110]);
		expect(sync.mock.calls.length).toBeGreaterThan(3);
		expect(h.stored(100)).toMatchObject({ state: "RUNNING", attempts: 1 });
		expect(h.last(100).signal.aborted).toBe(false);
	});
});

describe("the gate", () => {
	it("keeps a paused runner from starting and from writing anything", async () => {
		const h = await harness();
		h.add(100);
		h.gate.open = false;
		const runner = await h.run();
		const version = h.version();
		await h.pass(2 * MINUTE);
		runner.wake();
		await settle();
		expect(h.version()).toBe(version);
		expect(h.calls).toEqual([]);
		expect(runner.status()).toEqual({ state: "paused", handlers: 0 });
		h.gate.open = true;
		await h.pass(15_000);
		expect(h.started()).toEqual([100]);
		expect(runner.status()).toEqual({ state: "running", handlers: 1 });
	});

	it("lets a paused runner renew and store what runs, and start nothing after it", async () => {
		const h = await harness();
		h.add(100);
		h.add(101);
		const runner = await h.run();
		h.gate.open = false;
		await h.pass(2 * MINUTE);
		expect(h.stored(100)).toMatchObject({ state: "RUNNING", attempts: 1 });
		expect(h.stored(100)?.leaseUntil).toBeGreaterThan(h.clock.wall);
		await h.finish(100);
		expect(h.stored(100)?.state).toBe("SUCCEEDED");
		expect(h.started()).toEqual([100]);
		h.gate.open = true;
		runner.wake();
		await settle();
		expect(h.started()).toEqual([100, 101]);
	});

	it("is asked before every start", async () => {
		const h = await harness();
		h.add(100);
		h.add(110, { accountId: OTHER });
		const answers = ["running", "running", "paused"] as const;
		let asked = 0;
		await h.run(undefined, { gate: { state: () => answers[asked++] ?? "paused" } });
		expect(h.started()).toEqual([100]);
	});

	it("counts as closed when it can't answer", async () => {
		const h = await harness();
		h.add(100);
		const state = (): never => {
			throw new Error(CANARY);
		};
		const runner = await h.run(undefined, { gate: { state } });
		await h.pass(MINUTE);
		expect(h.calls).toEqual([]);
		expect(runner.status().state).toBe("paused");
		expect(h.troubles).toEqual([]);
	});
});

describe("stop", () => {
	it("aborts a handler, renews its lease until it has ended and gives the job back at once", async () => {
		const h = await harness();
		const before = h.add(100);
		h.add(101);
		const runner = await h.run();
		const { signal, fail } = h.last(100);
		let stopped = false;
		const stopping = runner.stop().then(() => {
			stopped = true;
		});
		expect(signal.aborted).toBe(true);
		await h.pass(2 * MINUTE);
		expect(stopped).toBe(false);
		expect(h.stored(100)).toMatchObject({ state: "RUNNING", attempts: 1 });
		fail();
		await stopping;
		expect(h.stored(100)).toEqual(before);
		expect(h.started()).toEqual([100]);
		expect(h.troubles).toEqual([]);
		await h.run();
		expect(h.started()).toEqual([100, 100]);
	});

	it.each([
		["throws", (call: Call) => call.fail()],
		["asks for a wait", (call: Call) => call.end({ retryInMs: 5_000 })],
		["asks for another attempt at once", (call: Call) => call.end({ retryInMs: 0 })],
		["gives no answer", (call: Call) => call.end(undefined)],
	])("leaves a job open in its last attempt when the handler %s", async (_name, leave) => {
		const h = await harness();
		const before = h.add(100, { maxAttempts: 1 });
		const runner = await h.run();
		expect(h.last(100).job).toMatchObject({ state: "RUNNING", attempts: 1 });
		const stopping = runner.stop();
		leave(h.last(100));
		await stopping;
		expect(h.stored(100)).toEqual(before);
		expect(h.troubles).toEqual([]);
	});

	it("uses up no attempt, however often it cuts a job off", async () => {
		const h = await harness();
		const before = h.add(100);
		for (let turn = 0; turn < 10; turn++) {
			const runner = await h.run();
			expect(h.last(100).job.attempts).toBe(1);
			const stopping = runner.stop();
			h.last(100).fail();
			await stopping;
			expect(h.stored(100)).toEqual(before);
		}
		await h.run();
		expect(h.calls).toHaveLength(11);
		await h.breaks(100);
		expect(h.stored(100)).toMatchObject({ state: "PENDING", attempts: 1 });
	});

	it("still completes a job whose handler finishes its work", async () => {
		const h = await harness();
		h.add(100);
		const runner = await h.run();
		const stopping = runner.stop();
		h.last(100).end("done");
		await stopping;
		expect(h.stored(100)).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
	});

	it("changes nothing about an answer that was there before it", async () => {
		const h = await harness();
		h.add(100);
		const runner = await h.run();
		h.last(100).end({ retryInMs: 5_000 });
		// The runner has the answer now, but not yet its turn to store it.
		await new Promise((resolve) => process.nextTick(resolve));
		await runner.stop();
		expect(h.stored(100)).toMatchObject({
			state: "PENDING",
			attempts: 1,
			nextAt: START + 5_000,
		});
	});

	it("during a claim starts no handler and gives the job back", async () => {
		const h = await harness();
		const before = [h.add(100), h.add(110, { accountId: OTHER })];
		const runner = h.build({ draft: h.manual });
		h.hooks.event = () => void runner.stop();
		runner.start();
		await settle();
		expect(h.hooks.event).toBeUndefined();
		await runner.stop();
		expect(h.calls).toEqual([]);
		expect([h.stored(100), h.stored(110)]).toEqual(before);
	});

	it("during a renewal keeps the renewed lease until the handler has ended", async () => {
		const h = await harness();
		h.add(100);
		const runner = await h.run();
		await h.pass(JOB_RENEW_MS - 1);
		h.hooks.time = () => void runner.stop();
		await h.pass(1);
		expect(runner.status().state).toBe("stopped");
		expect(h.last(100).signal.aborted).toBe(true);
		expect(h.stored(100)?.leaseUntil).toBe(h.clock.wall + JOB_LEASE_MS);
		h.last(100).fail();
		await runner.stop();
		expect(h.stored(100)).toMatchObject({ state: "PENDING", attempts: 0 });
	});

	it("during a round starts nothing more", async () => {
		const h = await harness();
		h.add(100);
		h.add(110, { accountId: OTHER });
		let asked = 0;
		const state = (): "running" => {
			if (++asked === 3) void runner.stop();
			return "running";
		};
		const runner = h.build({ draft: h.manual }, { gate: { state } });
		runner.start();
		await settle();
		expect(h.started()).toEqual([100]);
	});

	it("happens once, and the runner leaves the database alone afterwards", async () => {
		const h = await harness();
		h.add(100);
		h.add(101);
		const runner = await h.run();
		const first = runner.stop();
		expect(runner.stop()).toBe(first);
		expect(runner[Symbol.asyncDispose]()).toBe(first);
		h.last(100).end("done");
		await first;
		expect(h.stored(100)?.state).toBe("SUCCEEDED");
		const version = h.version();
		runner.wake();
		await h.pass(5 * MINUTE);
		await runner.stop();
		expect(h.version()).toBe(version);
		expect(h.clock.pending()).toEqual([]);
		expect(h.started()).toEqual([100]);
		expect(runner.status()).toEqual({ state: "stopped", handlers: 0 });
		expect(refusal(() => runner.start())).toBe("SCHEDULER_STATE");
		h.add(102);
		expect(h.version()).not.toBe(version);
	});

	it("waits for a handler that claims for itself", async () => {
		const h = await harness();
		h.add(100, { kind: "sync" });
		const { promise, resolve } = Promise.withResolvers<void>();
		const run = vi.fn((_job: JobReference, _signal: AbortSignal) => promise);
		const runner = await h.run({ sync: { lease: "handler", run } });
		let stopped = false;
		const stopping = runner.stop().then(() => {
			stopped = true;
		});
		await h.pass(MINUTE);
		expect(run.mock.calls[0]?.[1].aborted).toBe(true);
		expect(stopped).toBe(false);
		resolve();
		await stopping;
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("before the start leaves nothing to start", async () => {
		const h = await harness();
		h.add(100);
		const runner = h.build({ draft: h.manual });
		expect(runner.status()).toEqual({ state: "new", handlers: 0 });
		await runner.stop();
		expect(refusal(() => runner.start())).toBe("SCHEDULER_STATE");
		await h.pass(MINUTE);
		expect(h.calls).toEqual([]);
	});
});

describe("trouble", () => {
	it("tells once of a kind without a handler and goes on with the account's other jobs", async () => {
		const h = await harness();
		h.add(100, { kind: "reconcile" });
		h.add(101);
		await h.run();
		expect(h.started()).toEqual([101]);
		expect(h.troubles).toEqual(["JOBS_KIND"]);
		await h.finish(101);
		const waits = h.clock.waits.length;
		await h.pass(10 * MINUTE);
		expect(h.clock.waits.length - waits).toBeLessThan(50);
		expect(h.stored(100)).toMatchObject({ state: "PENDING", attempts: 0 });
		expect(h.troubles).toEqual(["JOBS_KIND"]);
	});

	it("starts nothing past a damaged row, but finishes what runs", async () => {
		const h = await harness();
		h.add(100);
		const runner = await h.run();
		h.add(110, { accountId: OTHER });
		h.add(120, { accountId: THIRD });
		const damage = (owner: string): void =>
			h.change("UPDATE main.jobs SET owner_id=? WHERE id=?", owner, testId(110));
		damage("Z".repeat(26));
		runner.wake();
		await h.pass(2 * MINUTE);
		expect(h.troubles).toEqual(["JOBS_DATA"]);
		expect(h.started()).toEqual([100]);
		await h.finish(100);
		expect(h.stored(100)).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
		damage(OWNER);
		await h.pass(15_000);
		expect(h.started()).toEqual([100, 110, 120]);
		await h.breaks(110);
		damage("Z".repeat(26));
		await h.pass(15_000);
		expect(h.troubles).toEqual(["JOBS_DATA", "JOBS_HANDLER", "JOBS_DATA"]);
		damage(OWNER);
	});

	it("keeps a result that the database refuses until it takes it", async () => {
		const h = await harness();
		h.add(100);
		h.add(110, { accountId: OTHER });
		await h.run();
		const upgraded = Promise.withResolvers<void>();
		const upgrading = h.store.upgrade(() => upgraded.promise);
		await h.finish(100);
		await h.pass(20_000);
		expect(h.troubles).toEqual(["JOBS_STORE"]);
		upgraded.resolve();
		await upgrading;
		await h.pass(1_000);
		expect(h.stored(100)).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
		expect(h.stored(110)).toMatchObject({ state: "RUNNING", attempts: 1 });
		expect(h.last(110).signal.aborted).toBe(false);
		await h.pass(2 * MINUTE);
		expect(h.started()).toEqual([100, 110]);
		expect(h.troubles).toEqual(["JOBS_STORE"]);
	});

	it("runs a job again whose result found no database before its lease ended", async () => {
		const h = await harness();
		h.add(100);
		h.add(110, { accountId: OTHER });
		await h.run();
		const upgraded = Promise.withResolvers<void>();
		const upgrading = h.store.upgrade(() => upgraded.promise);
		await h.finish(100);
		await h.pass(JOB_LEASE_MS);
		expect(h.last(110).signal.aborted).toBe(true);
		upgraded.resolve();
		await upgrading;
		await h.pass(15_000);
		expect(h.started()).toEqual([100, 110, 100]);
		expect(h.last(100).job.attempts).toBe(2);
		expect(h.troubles).toEqual(["JOBS_STORE"]);
	});

	it.each([
		[
			"throws",
			() => {
				throw new Error(CANARY);
			},
		],
		["rejects", () => Promise.reject(new Error(CANARY))],
	])("doesn't mind a listener that %s", async (_name, listen) => {
		const h = await harness();
		h.add(100, { kind: "reconcile" });
		h.add(101);
		const onError = vi.fn(listen as () => void);
		await h.run(undefined, { onError });
		await h.breaks(101);
		await h.pass(15_000);
		expect(h.started()).toEqual([101, 101]);
		expect(onError.mock.calls).toEqual([["JOBS_KIND"], ["JOBS_HANDLER"]]);
	});
});

describe("configuration", () => {
	it("refuses anything but plain and complete options", async () => {
		const h = await harness();
		const getter = vi.fn();
		const other = new JobQueue(h.database, h.events, h.clock);
		const good = {
			clock: h.clock,
			gate: h.gate,
			database: h.database,
			queue: h.queue,
			handlers: { draft: h.manual },
		};
		const { run } = h.manual;
		for (const bad of [
			{ clock: {} },
			{ gate: {} },
			{ gate: new Proxy(h.gate, { get: getter }) },
			{ database: Object.create(h.database) },
			{ queue: {} },
			{ queue: undefined },
			{ handlers: undefined },
			{ handlers: { mail: h.manual } },
			{ handlers: { draft: run } },
			{ handlers: { draft: { run } } },
			{ handlers: { draft: { lease: "queue", run } } },
			{ handlers: { draft: { lease: "runner", run: new Proxy(run, { apply: getter }) } } },
			{ handlers: Object.defineProperty({}, "draft", { get: getter, enumerable: true }) },
			{ accounts: 0 },
			{ accounts: 1.5 },
			{ accounts: 257 },
			{ onError: "log" },
			{ extra: true },
		])
			expect(refusal(() => new JobRunner({ ...good, ...bad } as JobRunnerOptions))).toBe(
				"SCHEDULER_CONFIG",
			);
		expect(getter).not.toHaveBeenCalled();
		expect(refusal(() => new JobRunner({ ...good, queue: other, accounts: 256 }))).toBeUndefined();
		const runner = await h.run();
		expect(refusal(() => runner.start())).toBe("SCHEDULER_STATE");
	});
});

it.each([1, 2, 3])("never works twice at once and never starts an ended job (%i)", async (seed) => {
	const h = await harness();
	let state = seed * 7_919;
	const random = (below: number): number => {
		state = (state * 48_271) % 2_147_483_647;
		return state % below;
	};
	const working = new Map<string, { end: (how: number) => void }>();
	const ended = new Set<string>();
	const wrong: string[] = [];
	const begin = (job: JobReference): void => {
		if (working.has(job.accountId)) wrong.push("two handlers for an account");
		if (ended.has(job.id)) wrong.push("an ended job started again");
	};
	const work = <T>(job: JobReference, end: (how: number) => T): Promise<T> => {
		const { promise, resolve } = Promise.withResolvers<number>();
		working.set(job.accountId, { end: resolve });
		return promise.then((how) => {
			working.delete(job.accountId);
			return end(how);
		});
	};
	const handlers: JobHandlers = {
		draft: {
			lease: "runner",
			run: (job) => {
				begin(job);
				return work(job, (how) => {
					if (how === 1) throw new Error(CANARY);
					return how === 2 ? { retryInMs: random(3) * 4_000 } : "done";
				});
			},
		},
		sync: {
			lease: "handler",
			run: (job) => {
				begin(job);
				const lease = h.database.write((scope) => h.queue.claim(scope, job.accountId, job.id));
				if (lease === undefined) wrong.push("a job that can't be claimed");
				return work(job, (how) => {
					if (lease === undefined || how === 3) return;
					h.database.write((scope) => {
						if (how === 0) h.queue.complete(scope, lease);
						else h.queue.fail(scope, lease, 1_000);
					});
				});
			},
		},
	};
	let runner = await h.run(handlers, { accounts: 3 });
	const accounts = [ACCOUNT, OTHER, THIRD, testId(22)];
	let jobs = 0;
	const end = (how: number): void =>
		[...working.values()].at(random(Math.max(1, working.size)))?.end(how);
	const steps = [
		() =>
			h.add(100 + jobs, { accountId: accounts[jobs++ % 4], kind: random(2) ? "draft" : "sync" }),
		() => end(random(4)),
		() => end(0),
		() => h.cancel(100 + random(jobs + 1)),
		() => runner.wake(),
		() => h.pass(random(40_000)),
		() => {
			h.gate.open = random(3) > 0;
		},
		() => {
			h.clock.wall += random(2) ? 45_000 : -20_000;
		},
		async () => {
			const stopping = runner.stop();
			for (const { end } of working.values()) end(1);
			await stopping;
			runner = await h.run(handlers, { accounts: 3 });
		},
	];
	const note = (): void =>
		h.store.read((sql) => {
			for (const { id } of sql.all<{ id: string }>(
				"SELECT id FROM jobs WHERE state IN ('SUCCEEDED','FAILED','CANCELLED')",
			))
				ended.add(id);
		});
	for (let step = 0; step < 150; step++) {
		// Rarely the last one: a new runner in the place of the old.
		await steps[random(step % 10 === 0 ? 9 : 8)]?.();
		await settle(2);
		note();
	}
	h.gate.open = true;
	for (let turn = 0; ended.size < jobs && turn < 200; turn++) {
		for (const { end } of working.values()) end(0);
		await h.pass(15_000);
		note();
	}
	expect(wrong).toEqual([]);
	expect(jobs).toBeGreaterThan(10);
	expect(ended.size).toBe(jobs);
});
