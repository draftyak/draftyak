import { expect } from "vitest";
import type { TimerClock } from "../../src/kernel/clock.ts";
import { HubLifecycleError, type HubLifecycleSession } from "../../src/lifecycle/state.ts";

interface Wait {
	readonly ms: number;
	readonly signal: AbortSignal | undefined;
	fire(): void;
}

/** Timers end only when a test fires them; an abort rejects, as Node's timers do. */
export function manualClock(): TimerClock & { readonly waits: Wait[] } {
	const waits: Wait[] = [];
	return {
		waits,
		wallMs: () => 0,
		monotonicMs: () => 0,
		after: (ms, signal) =>
			new Promise<void>((resolve, reject) => {
				waits.push({ ms, signal, fire: resolve });
				signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			}),
	};
}

export function fakeSession(
	onClose: () => void = () => {},
): HubLifecycleSession & { closes: number } {
	const session = {
		closes: 0,
		close(): void {
			session.closes++;
			onClose();
		},
	};
	return session;
}

/** The lifecycle waits only on promises and the manual clock, so one turn runs every reaction. */
export const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export function watch<T>(promise: Promise<T>): { settled: boolean; value?: T; error?: unknown } {
	const seen: { settled: boolean; value?: T; error?: unknown } = { settled: false };
	promise.then(
		(value) => Object.assign(seen, { settled: true, value }),
		(error: unknown) => Object.assign(seen, { settled: true, error }),
	);
	return seen;
}

export function refusal(action: () => unknown): string | undefined {
	try {
		action();
	} catch (error) {
		expect(error).toBeInstanceOf(HubLifecycleError);
		return (error as HubLifecycleError).code;
	}
	return undefined;
}
