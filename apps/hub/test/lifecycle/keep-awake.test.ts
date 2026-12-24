import { expect, it, vi } from "vitest";
import { MAX_WAIT_MS } from "../../src/kernel/clock.ts";
import { createKeepAwake, KEEP_AWAKE_LEAD_MS } from "../../src/lifecycle/keep-awake.ts";
import type { DueTime } from "../../src/outbox/tick.ts";
import { FakeClock } from "../kernel/fake-clock.ts";

const START = Date.UTC(2026, 9, 17, 12);
const LAST = START + 60_000;

function setup(due: DueTime | null = { notBefore: START, deliverBy: LAST }) {
	const clock = new FakeClock(START - KEEP_AWAKE_LEAD_MS - 10_000),
		gate = { value: "running" as "running" | "paused", state: () => gate.value },
		tell = vi.fn(async (_untilMs: number | null) => {}),
		source = { due },
		awake = createKeepAwake({ clock, gate, nextDue: () => source.due, tell });
	return {
		clock,
		gate,
		tell,
		source,
		awake,
		told: () => tell.mock.calls.flat(),
	};
}

it("tells each change once, and waits no longer than until the next one", () => {
	const { clock, awake, told } = setup();
	expect(awake.update()).toBe(10_000);
	clock.advance(9_999);
	expect(awake.update()).toBe(1);
	expect(told()).toEqual([]);
	clock.advance(1);
	expect(awake.update()).toBe(MAX_WAIT_MS);
	awake.update();
	expect(told()).toEqual([LAST]);
	clock.advance(LAST - clock.wall - 5_000);
	expect(awake.update()).toBe(5_001);
	clock.advance(5_000);
	expect(awake.update()).toBe(1);
	expect(told()).toEqual([LAST]);
	// The window is over, whatever is still being sent.
	clock.advance(1);
	expect(awake.update()).toBe(MAX_WAIT_MS);
	expect(told()).toEqual([LAST, null]);
});

it("tells nothing while the hub is paused, and nothing after the release", () => {
	const { clock, gate, awake, source, told } = setup();
	gate.value = "paused";
	clock.advance(START - clock.wall);
	expect(awake.update()).toBe(MAX_WAIT_MS);
	expect(told()).toEqual([]);
	gate.value = "running";
	awake.update();
	gate.value = "paused";
	source.due = null;
	awake.update();
	expect(told()).toEqual([LAST]);
	gate.value = "running";
	source.due = { notBefore: START, deliverBy: LAST };
	awake.release();
	awake.release();
	awake.update();
	expect(told()).toEqual([LAST, null]);
});

it("goes on when the app can't be told", async () => {
	const { clock, awake, tell, told } = setup();
	tell.mockRejectedValue(new Error("DYTEST output lost"));
	clock.advance(START - clock.wall);
	awake.update();
	await new Promise((resolve) => setImmediate(resolve));
	awake.release();
	await new Promise((resolve) => setImmediate(resolve));
	expect(told()).toEqual([LAST, null]);
});
