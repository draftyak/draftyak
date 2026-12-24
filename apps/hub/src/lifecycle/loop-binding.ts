import { types } from "node:util";
import { SchedulerError, type SchedulerGate } from "../outbox/scheduler-ports.ts";

const then = Promise.prototype.then;
const ignore = (): void => {};

function observeInvalidRegistration(value: unknown): void {
	if (
		types.isPromise(value) &&
		Object.getPrototypeOf(value) === Promise.prototype &&
		!Object.hasOwn(value, "constructor")
	)
		Reflect.apply(then, value, [ignore, ignore]);
}

/** Builds the loop on the lifecycle's gate, or returns the one already bound to the same parts. */
export type LoopBinding<Loop> = (
	lifecycle: unknown,
	parts: readonly unknown[],
	build: (gate: SchedulerGate) => Loop,
) => Loop;

/**
 * Binds at most one loop of a kind to a lifecycle: closed unless the hub is ready, and with its
 * awaited stop registered before its start.
 *
 * The actual lifecycle supplies an own state getter and an own addStopStep data method. Both are
 * captured once; the registrar synchronously returns undefined. Collaborator prototypes and native
 * promise constructors remain intact. Configuration and registration failures refuse with SCHEDULER_CONFIG;
 * repeating an identical binding returns the same loop, and different collaborators refuse with
 * SCHEDULER_STATE. A stopped loop is never restarted by repeating the factory call.
 */
export function lifecycleLoopBinding<Loop extends object>(
	start: (this: Loop) => void,
	stop: (this: Loop) => Promise<void>,
): LoopBinding<Loop> {
	const bindings = new WeakMap<
		object,
		{ readonly parts: readonly unknown[]; readonly loop: Loop }
	>();
	const registering = new WeakSet<object>();
	return (lifecycle, parts, build) => {
		if (typeof lifecycle !== "object" || lifecycle === null || types.isProxy(lifecycle))
			throw new SchedulerError("SCHEDULER_CONFIG");
		const prior = bindings.get(lifecycle);
		if (prior !== undefined) {
			if (parts.some((part, index) => part !== prior.parts[index]))
				throw new SchedulerError("SCHEDULER_STATE");
			return prior.loop;
		}
		if (registering.has(lifecycle)) throw new SchedulerError("SCHEDULER_STATE");

		let loop: Loop;
		try {
			const prototype: unknown = Object.getPrototypeOf(lifecycle);
			if (prototype !== Object.prototype && prototype !== null)
				throw new SchedulerError("SCHEDULER_CONFIG");
			const state = Object.getOwnPropertyDescriptor(lifecycle, "state");
			const step = Object.getOwnPropertyDescriptor(lifecycle, "addStopStep");
			const readState: unknown = state?.get;
			const addStopStep: unknown = step !== undefined && "value" in step ? step.value : undefined;
			if (
				typeof readState !== "function" ||
				types.isProxy(readState) ||
				state?.set !== undefined ||
				typeof addStopStep !== "function" ||
				types.isProxy(addStopStep) ||
				types.isAsyncFunction(addStopStep)
			)
				throw new SchedulerError("SCHEDULER_CONFIG");
			loop = build({
				state: () => {
					try {
						return Reflect.apply(readState, lifecycle, []) === "ready" ? "running" : "paused";
					} catch {
						return "paused";
					}
				},
			});
			registering.add(lifecycle);
			try {
				const registered: unknown = Reflect.apply(addStopStep, lifecycle, [
					() => Reflect.apply(stop, loop, []),
				]);
				if (registered !== undefined) {
					observeInvalidRegistration(registered);
					throw new SchedulerError("SCHEDULER_CONFIG");
				}
				Reflect.apply(start, loop, []);
			} finally {
				registering.delete(lifecycle);
			}
		} catch {
			// A registration error can contain service details; expose only the fixed refusal code.
			throw new SchedulerError("SCHEDULER_CONFIG");
		}
		bindings.set(lifecycle, { parts, loop });
		return loop;
	};
}
