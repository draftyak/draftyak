import { snapshot } from "../outbox/scheduler-rules.ts";
import { SyncJobs, type SyncJobsOptions, type SyncServices } from "../sync/jobs.ts";
import { type LoopBinding, lifecycleLoopBinding } from "./loop-binding.ts";
import { type HubSession, nativeMailServices } from "./session.ts";
import type { HubLifecycle } from "./state.ts";

export interface LifecycleSyncJobsOptions
	extends Omit<SyncJobsOptions, "gate" | keyof SyncServices> {
	readonly lifecycle: HubLifecycle;
	readonly session: HubSession;
}

const bind: LoopBinding<SyncJobs> = lifecycleLoopBinding(
	SyncJobs.prototype.start,
	SyncJobs.prototype.stop,
);

/**
 * Start mail sync behind the hub's lifecycle gate, on the mail services that the session shares.
 * Its handler belongs into createLifecycleJobRunner(), on the same services: that runner's stop
 * ends the calls before the session closes. The caller wakes both after an unlock or maintenance.
 */
export function createLifecycleSyncJobs(options: LifecycleSyncJobsOptions): SyncJobs {
	const { lifecycle, session, ...parts } = snapshot(
		options,
		["lifecycle", "session", "clock", "channel", "paused", "wake"],
		["onError"],
		"SCHEDULER_CONFIG",
	) as unknown as LifecycleSyncJobsOptions;
	const { database, accounts, jobs, cursors, engine, pages } = nativeMailServices(session);
	const { clock, channel, paused, wake, onError } = parts;
	return bind(lifecycle, [session, clock, channel, paused, wake, onError], (gate) => {
		const { devices } = session;
		return new SyncJobs({
			...parts,
			gate,
			database,
			accounts,
			devices,
			jobs,
			cursors,
			engine,
			pages,
		});
	});
}
