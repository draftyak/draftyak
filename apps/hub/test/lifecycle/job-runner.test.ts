import { afterEach, describe, expect, it, vi } from "vitest";
import { JOB_LEASE_MS, type Job, JobQueue } from "../../src/jobs/queue.ts";
import type { JobAnswer, JobHandlers, JobRunner } from "../../src/jobs/runner.ts";
import {
	createLifecycleJobRunner,
	type LifecycleJobRunnerOptions,
} from "../../src/lifecycle/job-runner.ts";
import { createLifecycleScheduler } from "../../src/lifecycle/scheduler.ts";
import { createHubLifecycle, type HubLifecycle } from "../../src/lifecycle/state.ts";
import { SchedulerError } from "../../src/outbox/scheduler-ports.ts";
import { ACCOUNT, fixture, OWNER, REF, testId } from "../jobs/fixture.ts";
import { FakeClock, settle } from "../kernel/fake-clock.ts";

const CANARY = "DYTEST-PRIVATE-RUNNER-REGISTRATION";
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

async function harness() {
	const f = await fixture();
	cleanups.push(f.cleanup);
	const clock = new FakeClock();
	f.clock.wall = clock.wall;
	const lifecycle = createHubLifecycle({ clock });
	const queue = new JobQueue(f.database, f.events, clock);
	const started: string[] = [];
	const work = Promise.withResolvers<JobAnswer>();
	const order: string[] = [];
	const handlers: JobHandlers = {
		draft: {
			lease: "runner",
			run: async (job, signal) => {
				started.push(job.id);
				signal.addEventListener("abort", () => order.push("aborted"), { once: true });
				return await work.promise;
			},
		},
	};
	const options = { lifecycle, clock, database: f.database, queue, handlers };
	cleanups.push(async () => {
		work.resolve("done");
		await lifecycle.stop("shutdown");
	});
	const add = (n: number): void => {
		f.database.write((scope) =>
			queue.enqueue(scope, {
				id: testId(n),
				accountId: ACCOUNT,
				ownerId: OWNER,
				kind: "draft",
				refId: REF,
			}),
		);
	};
	const stored = (n: number): Job | undefined =>
		f.database.write((scope) => queue.get(scope, testId(n)));
	const unlock = (close = (): void => {}): Promise<unknown> =>
		lifecycle.unlock(async () => ({ close }));
	const pass = async (seconds: number): Promise<void> => {
		for (let second = 0; second < seconds; second++) {
			clock.advance(1_000);
			await settle();
		}
	};
	return {
		...f,
		clock,
		lifecycle,
		queue,
		options,
		started,
		work,
		order,
		add,
		stored,
		unlock,
		pass,
	};
}

function refusal(action: () => unknown): unknown {
	try {
		action();
	} catch (error) {
		expect(error).toBeInstanceOf(SchedulerError);
		expect(String(error)).not.toContain(CANARY);
		expect((error as Error).cause).toBeUndefined();
		return (error as SchedulerError).code;
	}
	return undefined;
}

describe("lifecycle-owned job runner", () => {
	it("starts nothing before the hub is ready and the runner is woken", async () => {
		const h = await harness();
		h.add(100);
		const runner = createLifecycleJobRunner(h.options);
		await h.pass(20);
		expect(runner.status()).toEqual({ state: "paused", handlers: 0 });
		expect(h.started).toEqual([]);
		await h.unlock();
		runner.wake();
		await settle();
		expect(h.started).toEqual([testId(100)]);
		expect(runner.status()).toEqual({ state: "running", handlers: 1 });
	});

	it("starts nothing in maintenance, but keeps and stores what runs", async () => {
		const h = await harness();
		h.add(100);
		h.add(101);
		await h.unlock();
		const runner = createLifecycleJobRunner(h.options);
		await settle();
		const maintenance = await h.lifecycle.enterMaintenance();
		await h.pass(60);
		expect(h.stored(100)).toMatchObject({ state: "RUNNING", attempts: 1 });
		expect(h.stored(100)?.leaseUntil).toBeGreaterThan(h.clock.wall);
		h.work.resolve("done");
		await settle(6);
		expect(h.stored(100)?.state).toBe("SUCCEEDED");
		expect(h.started).toEqual([testId(100)]);
		maintenance.release();
		runner.wake();
		await settle();
		expect(h.started).toEqual([testId(100), testId(101)]);
	});

	it("is stopped, handlers and all, before the hub closes its session", async () => {
		const h = await harness();
		h.add(100);
		await h.unlock(() => {
			h.order.push(`closed with ${h.stored(100)?.state}`);
		});
		const runner = createLifecycleJobRunner(h.options);
		await settle();
		const stopping = h.lifecycle.stop("shutdown");
		await settle();
		expect(h.order).toEqual(["aborted"]);
		expect(h.lifecycle.state).toBe("stopping");
		await h.pass(60);
		expect(h.stored(100)?.leaseUntil).toBeGreaterThan(h.clock.wall);
		h.work.reject(new Error(CANARY));
		expect(await stopping).toMatchObject({ failures: 0 });
		expect(h.order).toEqual(["aborted", "closed with PENDING"]);
		expect(runner.status()).toEqual({ state: "stopped", handlers: 0 });
		expect(createLifecycleJobRunner(h.options)).toBe(runner);
	});

	it("exists once for each lifecycle, next to a scheduler", async () => {
		const h = await harness();
		const onError = vi.fn();
		const options: LifecycleJobRunnerOptions = { ...h.options, accounts: 2, onError };
		const runner = createLifecycleJobRunner(options);
		expect(createLifecycleJobRunner({ ...options })).toBe(runner);
		for (const conflict of [
			{ clock: new FakeClock() },
			{ queue: new JobQueue(h.database, h.events, h.clock) },
			{ handlers: { ...h.options.handlers } },
			{ accounts: 3 },
			{ onError: vi.fn() },
		])
			expect(refusal(() => createLifecycleJobRunner({ ...options, ...conflict }))).toBe(
				"SCHEDULER_STATE",
			);
		const tick = vi.fn(() => 15_000);
		const scheduler = createLifecycleScheduler({ lifecycle: h.lifecycle, clock: h.clock, tick });
		h.add(100);
		await h.unlock();
		runner.wake();
		scheduler.wake();
		await settle();
		expect(h.started).toEqual([testId(100)]);
		expect(tick).toHaveBeenCalledTimes(1);
	});

	it("starts nothing when its stop can't be registered or its options are wrong", async () => {
		const h = await harness();
		h.add(100);
		await h.unlock();
		const register = vi.fn(() => {
			throw new Error(CANARY);
		});
		const lifecycle = {
			...h.lifecycle,
			get state() {
				return h.lifecycle.state;
			},
			addStopStep: register,
		} satisfies HubLifecycle;
		const create = (more: object): JobRunner =>
			createLifecycleJobRunner({ ...h.options, ...more } as LifecycleJobRunnerOptions);
		expect(refusal(() => create({ lifecycle }))).toBe("SCHEDULER_CONFIG");
		expect(register).toHaveBeenCalledTimes(1);
		for (const bad of [
			{ lifecycle, accounts: 0 },
			{ lifecycle, handlers: { mail: h.options.handlers.draft } },
			{ lifecycle, gate: { state: () => "running" } },
			{ lifecycle: null },
			{ queue: undefined },
		])
			expect(refusal(() => create(bad))).toBe("SCHEDULER_CONFIG");
		expect(register).toHaveBeenCalledTimes(1);
		await h.pass(JOB_LEASE_MS / 1_000);
		expect(h.started).toEqual([]);
		expect(h.clock.waits).toEqual([]);
		await h.lifecycle.stop("shutdown");
		expect(refusal(() => create({}))).toBe("SCHEDULER_CONFIG");
	});
});
