import { type Clock, MAX_WAIT_MS, nextTick } from "../kernel/clock.ts";
import type { SidecarOutput } from "../kernel/sidecar-output.ts";
import type { SchedulerGate } from "../outbox/scheduler-ports.ts";
import type { OutboxTick } from "../outbox/tick.ts";

/** How long before a send the machine has to be awake. */
export const KEEP_AWAKE_LEAD_MS = 300_000;

export interface KeepAwakeOptions {
	readonly clock: Clock;
	/** Nothing is told while it is paused. */
	readonly gate: SchedulerGate;
	/** What the last tick found in the stored outbox. */
	readonly nextDue: OutboxTick["nextDue"];
	readonly tell: SidecarOutput["keepAwake"];
}
export interface KeepAwake {
	/** Call it after each tick. Returns the wait until the answer can change by itself. */
	update(): number;
	/** Lets the machine sleep. Nothing is told after it. */
	release(): void;
}

/**
 * Asks the app to keep the machine awake from five minutes before the next approved send until its
 * last allowed moment, and lets it sleep as soon as nothing is due. Only a change is told.
 */
export function createKeepAwake({ clock, gate, nextDue, tell }: KeepAwakeOptions): KeepAwake {
	let told: number | null = null;
	let released = false;

	function say(untilMs: number | null): void {
		if (untilMs === told) return;
		told = untilMs;
		// The hub stops by itself once its output is lost.
		void tell(untilMs).catch(() => {});
	}
	return Object.freeze({
		update(): number {
			if (released || gate.state() !== "running") return MAX_WAIT_MS;
			const now = clock.wallMs();
			const { notBefore = 0, deliverBy = null } = nextDue() ?? {};
			if (deliverBy === null || now > deliverBy) {
				say(null);
				return MAX_WAIT_MS;
			}
			const from = notBefore - KEEP_AWAKE_LEAD_MS;
			say(now < from ? null : deliverBy);
			return nextTick(now, now < from ? from : deliverBy + 1);
		},
		release(): void {
			released = true;
			say(null);
		},
	});
}
