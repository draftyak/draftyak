import { expect, it } from "vitest";
import { MAX_WAIT_MS } from "../../src/kernel/clock.ts";
import { SchedulerLoop } from "../../src/outbox/scheduler-loop.ts";
import { type PlanRow, planTick } from "../../src/outbox/scheduler-rules.ts";
import { ACCOUNT_A, FakeClock, FakeGate, noHolds, settle, ulidFor } from "./scheduler-fixture.ts";

it("joins the retiring tick before a replacement plans the unchanged scheduled windows", async () => {
	const retiringClock = new FakeClock();
	const due = retiringClock.wall;
	const expired: PlanRow = Object.freeze({
		id: ulidFor(1),
		accountId: ACCOUNT_A,
		kind: "email",
		pacingKey: ACCOUNT_A,
		state: "SCHEDULED",
		notBefore: due,
		deliverBy: due + 1_000,
	});
	const surviving: PlanRow = Object.freeze({
		...expired,
		id: ulidFor(2),
		deliverBy: due + 2_000,
	});
	const rows = Object.freeze([expired, surviving]);
	const before = structuredClone(rows);
	const finishRetiringTick = Promise.withResolvers<void>();
	const order: string[] = [];
	const oldPlans: (readonly PlanRow[])[] = [];
	const newPlans: (readonly PlanRow[])[] = [];
	let retiringSignal: AbortSignal | undefined;

	const retiring = new SchedulerLoop({
		clock: retiringClock,
		gate: new FakeGate(),
		async tick({ now, signal }) {
			retiringSignal = signal;
			order.push("old tick entered");
			oldPlans.push(planTick(rows, noHolds, now).eligible);
			await finishRetiringTick.promise;
			order.push("old tick settled");
			return MAX_WAIT_MS;
		},
	});
	// A fresh process starts with its own monotonic clock after the first window closes.
	const replacement = new SchedulerLoop({
		clock: new FakeClock(expired.deliverBy + 1, 0),
		gate: new FakeGate(),
		tick({ now }) {
			order.push("new tick entered");
			newPlans.push(planTick(rows, noHolds, now).eligible);
			return MAX_WAIT_MS;
		},
	});

	let startReplacement: Promise<void> | undefined;
	try {
		retiring.start();
		await settle();
		expect(oldPlans).toStrictEqual([[expired, surviving]]);
		expect(retiringSignal?.aborted).toBe(false);

		startReplacement = retiring.stop().then(() => {
			order.push("old loop stopped");
			replacement.start();
		});
		await settle();
		expect(retiringSignal?.aborted).toBe(true);
		expect(order).toStrictEqual(["old tick entered"]);
		expect(newPlans).toStrictEqual([]);

		finishRetiringTick.resolve();
		await startReplacement;
		await settle();
		expect(order).toStrictEqual([
			"old tick entered",
			"old tick settled",
			"old loop stopped",
			"new tick entered",
		]);
		expect(newPlans).toStrictEqual([[surviving]]);
		expect(rows).toStrictEqual(before);
	} finally {
		finishRetiringTick.resolve();
		try {
			await startReplacement;
		} finally {
			await Promise.all([retiring.stop(), replacement.stop()]);
		}
	}
});
