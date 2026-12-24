import { describe, expect, it } from "vitest";
import {
	GMAIL_CLAIM_RESERVE_UNITS,
	GMAIL_UNITS_PER_MINUTE,
	GmailUnitBudget,
} from "../../src/channels/gmail/quota.ts";
import { FakeClock } from "../kernel/fake-clock.ts";

describe("an account's Gmail units", () => {
	it("are counted over any sixty seconds, and the answer says when some are free again", () => {
		const clock = new FakeClock(),
			budget = new GmailUnitBudget(clock),
			take = (units: number) => budget.reserve("a", "claim", units) !== undefined;
		expect(take(1_800)).toBe(true);
		clock.advance(30_000);
		expect(take(1_200)).toBe(true);
		expect(take(1)).toBe(false);
		expect(budget.waitMs("a", "claim", 1)).toBe(30_000);
		expect(budget.waitMs("a", "claim", 1_801)).toBe(60_000);
		clock.advance(29_999);
		expect(take(1_800)).toBe(false);
		expect(budget.waitMs("a", "claim", 1_800)).toBe(1);
		clock.advance(1);
		expect(budget.waitMs("a", "claim", 1_800)).toBe(0);
		expect(take(1_800)).toBe(true);
		expect(take(1)).toBe(false);
	});

	it("keep a share that only a waiting send can use", () => {
		const budget = new GmailUnitBudget(new FakeClock());
		let taken = 0;
		while (budget.reserve("a", "background", 5)) taken += 5;
		expect(taken).toBe(GMAIL_UNITS_PER_MINUTE - GMAIL_CLAIM_RESERVE_UNITS);
		expect(budget.reserve("a", "claim", GMAIL_CLAIM_RESERVE_UNITS)).toBeDefined();
		expect(budget.reserve("a", "claim", 1)).toBeUndefined();
		// Another account has its own.
		expect(budget.reserve("b", "background", 5)).toBeDefined();
	});

	it("never go past the limit in any window, whatever the times", () => {
		const clock = new FakeClock(),
			budget = new GmailUnitBudget(clock),
			granted: { at: number; units: number }[] = [];
		for (let step = 0; step < 2_000; step++) {
			const units = 1 + ((step * 97) % 389);
			if (budget.reserve("a", "claim", units)) granted.push({ at: clock.mono, units });
			clock.advance((step * 131) % 977);
		}
		for (const { at } of granted) {
			const used = granted
				.filter((other) => other.at > at - 60_000 && other.at <= at)
				.reduce((sum, { units }) => sum + units, 0);
			expect(used).toBeLessThanOrEqual(GMAIL_UNITS_PER_MINUTE);
		}
		expect(granted.length).toBeGreaterThan(50);
	});

	it("are refused in amounts that could never be free", () => {
		const budget = new GmailUnitBudget(new FakeClock());
		for (const units of [0, 0.5, Number.NaN, GMAIL_UNITS_PER_MINUTE + 1])
			expect(() => budget.reserve("a", "claim", units)).toThrow(RangeError);
		expect(() => budget.waitMs("a", "background", GMAIL_UNITS_PER_MINUTE)).toThrow(RangeError);
	});
});
