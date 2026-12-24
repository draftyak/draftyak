import type { TimerClock } from "../kernel/clock.ts";
import {
	SchedulerLoop,
	type SchedulerLoopError,
	type SchedulerTick,
} from "../outbox/scheduler-loop.ts";
import { snapshot } from "../outbox/scheduler-rules.ts";
import { type LoopBinding, lifecycleLoopBinding } from "./loop-binding.ts";
import type { HubLifecycle } from "./state.ts";

export interface LifecycleSchedulerOptions {
	readonly lifecycle: HubLifecycle;
	readonly clock: TimerClock;
	readonly tick: SchedulerTick;
	readonly onError?: (code: SchedulerLoopError) => void;
}

const bind: LoopBinding<SchedulerLoop> = lifecycleLoopBinding(
	SchedulerLoop.prototype.start,
	SchedulerLoop.prototype.stop,
);

/**
 * Start one loop behind the hub's lifecycle gate and register its awaited stop before any tick.
 * Only ready admits a tick; locked, opening, maintenance, stopping and stopped remain paused.
 * The caller explicitly wakes the loop after an owner-authorized lifecycle transition. This does
 * not unlock the hub, acquire a claim permit, clear stored holds or grant send authority.
 * lifecycleLoopBinding() says what it refuses.
 */
export function createLifecycleScheduler(options: LifecycleSchedulerOptions): SchedulerLoop {
	const captured = snapshot(
		options,
		["lifecycle", "clock", "tick"],
		["onError"],
		"SCHEDULER_CONFIG",
	);
	const { lifecycle, clock, tick, onError } = captured;
	return bind(
		lifecycle,
		[clock, tick, onError],
		(gate) =>
			new SchedulerLoop({
				clock: clock as TimerClock,
				tick: tick as SchedulerTick,
				onError: onError as LifecycleSchedulerOptions["onError"],
				gate,
			}),
	);
}
