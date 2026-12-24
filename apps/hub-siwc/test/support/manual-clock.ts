import type { TimerClock } from "../../../hub/src/index.ts";

// Ported from apps/hub/test/extensions/helpers.ts (manualClock), with the hub's wait checks.

export interface ManualClock extends TimerClock {
	/** Every wait's ms, in order. */
	readonly waits: number[];
	/** The same wall time as `{ now() }`, for a fake that keeps its own clock. */
	readonly time: { now(): number };
	/** Ends every pending wait. */
	fire(): void;
	/** Moves the wall and the monotonic time on together. */
	advance(ms: number): void;
	/** Moves only the wall time, as a clock step would. */
	stepWall(ms: number): void;
	pending(): number;
}

export const MANUAL_CLOCK_START: number = Date.UTC(2026, 0, 5, 9, 0, 0);

function abortError(signal: AbortSignal): Error {
	return Object.assign(new Error("The operation was aborted", { cause: signal.reason }), {
		name: "AbortError",
		code: "ABORT_ERR",
	});
}

export function manualClock(start: number = MANUAL_CLOCK_START): ManualClock {
	const pending = new Set<() => void>();
	const waits: number[] = [];
	let monotonic = 0;
	let wall = start;
	return {
		waits,
		time: { now: () => wall },
		wallMs: () => wall,
		monotonicMs: () => monotonic,
		after(ms: number, signal?: AbortSignal): Promise<void> {
			if (!Number.isSafeInteger(ms) || ms < 0 || ms > 15_000)
				throw new RangeError("Clock wait must be whole milliseconds from 0 to 15000");
			waits.push(ms);
			if (signal?.aborted) return Promise.reject(abortError(signal));
			return new Promise<void>((resolve, reject) => {
				const done = (): void => {
					pending.delete(done);
					signal?.removeEventListener("abort", abort);
					resolve();
				};
				const abort = (): void => {
					pending.delete(done);
					reject(abortError(signal as AbortSignal));
				};
				pending.add(done);
				signal?.addEventListener("abort", abort, { once: true });
			});
		},
		fire() {
			for (const done of [...pending]) done();
		},
		advance(ms: number) {
			monotonic += ms;
			wall += ms;
		},
		stepWall(ms: number) {
			wall += ms;
		},
		pending: () => pending.size,
	};
}
