import { expect, it } from "vitest";
import { EventLog } from "../../src/events/log.ts";
import { JOB_LEASE_MS, type Job, JobQueue } from "../../src/jobs/queue.ts";
import { JobRunner } from "../../src/jobs/runner.ts";
import { FakeClock, settle } from "../kernel/fake-clock.ts";
import { testId } from "./fixture.ts";
import { withFixture } from "./processes.ts";

it("finishes the job of a killed process once, when its lease has ended", async () => {
	await withFixture(async (f) => {
		const id = testId(160);
		f.enqueue(id);
		const child = await f.child();
		expect(await child.request("run")).toMatchObject({
			ok: true,
			value: { id, state: "RUNNING", attempts: 1, leaseUntil: f.clock.wall + JOB_LEASE_MS },
		});
		await child.kill();
		f.reopen();
		expect(f.job(id)).toMatchObject({ state: "RUNNING", attempts: 1 });

		// The next process starts ten seconds later, with a monotonic clock of its own.
		const clock = new FakeClock(f.clock.wall + 10_000, 0);
		const events = new EventLog(f.database, () => clock.wall);
		const started: Job[] = [];
		const runner = new JobRunner({
			clock,
			gate: { state: () => "running" },
			database: f.database,
			queue: new JobQueue(f.database, events, clock),
			handlers: {
				sync: {
					lease: "runner",
					run: (job) => {
						started.push(job);
						return "done";
					},
				},
			},
		});
		const pass = async (seconds: number): Promise<void> => {
			for (let second = 0; second < seconds; second++) {
				clock.advance(1_000);
				await settle();
			}
		};
		runner.start();
		try {
			await pass(19);
			expect(started).toEqual([]);
			await pass(1);
			expect(started).toMatchObject([{ id, attempts: 2 }]);
			expect(f.job(id)).toMatchObject({ state: "SUCCEEDED", attempts: 2 });
			await pass(120);
			expect(started).toHaveLength(1);
		} finally {
			await runner.stop();
		}
	});
}, 60_000);
