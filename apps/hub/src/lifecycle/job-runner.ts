import { JobRunner, type JobRunnerOptions } from "../jobs/runner.ts";
import { snapshot } from "../outbox/scheduler-rules.ts";
import { type LoopBinding, lifecycleLoopBinding } from "./loop-binding.ts";
import type { HubLifecycle } from "./state.ts";

export interface LifecycleJobRunnerOptions extends Omit<JobRunnerOptions, "gate"> {
	readonly lifecycle: HubLifecycle;
}

const bind: LoopBinding<JobRunner> = lifecycleLoopBinding(
	JobRunner.prototype.start,
	JobRunner.prototype.stop,
);

/**
 * Start one job runner behind the hub's lifecycle gate, like createLifecycleScheduler(). Only a
 * ready hub starts jobs. Maintenance lets the running ones go on, and the hub's stop waits for
 * them before it closes the session. The caller wakes the runner after an unlock or maintenance.
 */
export function createLifecycleJobRunner(options: LifecycleJobRunnerOptions): JobRunner {
	const { lifecycle, ...parts } = snapshot(
		options,
		["lifecycle", "clock", "database", "queue", "handlers"],
		["accounts", "onError"],
		"SCHEDULER_CONFIG",
	) as unknown as LifecycleJobRunnerOptions;
	const { clock, database, queue, handlers, accounts, onError } = parts;
	return bind(
		lifecycle,
		[clock, database, queue, handlers, accounts, onError],
		(gate) => new JobRunner({ ...parts, gate }),
	);
}
