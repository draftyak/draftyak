import { describe, expect, it } from "vitest";
import { GmailPacing, GmailUnitBudget } from "../../src/channels/gmail/quota.ts";
import { ManualTime } from "./send-fixture.ts";

describe("Gmail unit budget", () => {
	it("counts any sixty seconds and says when units are free again", () => {
		const time = new ManualTime(),
			budget = new GmailUnitBudget(time, 100, 0);
		expect(budget.take("a", 60, "claim")).toEqual({ ok: true });
		time.advance(30_000);
		expect(budget.take("a", 40, "claim")).toEqual({ ok: true });
		expect(budget.take("a", 1, "claim")).toEqual({ ok: false, retryInMs: 30_000 });
		expect(budget.take("a", 61, "claim")).toEqual({ ok: false, retryInMs: 60_000 });
		time.advance(29_999);
		expect(budget.take("a", 60, "claim")).toEqual({ ok: false, retryInMs: 1 });
		time.advance(1);
		expect(budget.take("a", 60, "claim")).toEqual({ ok: true });
		expect(budget.take("a", 1, "claim")).toEqual({ ok: false, retryInMs: 30_000 });
	});

	it("never lets background reads use up what a waiting send needs", () => {
		const time = new ManualTime(),
			budget = new GmailUnitBudget(time);
		let taken = 0;
		while (budget.take("a", 5, "background").ok) taken += 5;
		expect(taken).toBe(2_700);
		expect(budget.take("a", 300, "claim")).toEqual({ ok: true });
		expect(budget.take("a", 1, "claim").ok).toBe(false);
	});

	it("keeps sends and other accounts apart from an account's reads", () => {
		const budget = new GmailUnitBudget(new ManualTime(), 100, 0);
		expect(budget.take("a", 100, "claim").ok).toBe(true);
		expect(budget.take("a", 100, "send").ok).toBe(true);
		expect(budget.take("a", 1, "send").ok).toBe(false);
		expect(budget.take("b", 100, "background").ok).toBe(true);
	});

	it("never exceeds the limit in any window, whatever the times", () => {
		const time = new ManualTime(),
			budget = new GmailUnitBudget(time, 50, 0),
			granted: { at: number; units: number }[] = [];
		for (let step = 0; step < 2_000; step++) {
			const units = 1 + ((step * 7) % 13);
			if (budget.take("a", units, "claim").ok) granted.push({ at: time.mono, units });
			time.advance((step * 131) % 977);
		}
		for (const { at } of granted) {
			const used = granted
				.filter((other) => other.at > at - 60_000 && other.at <= at)
				.reduce((sum, { units }) => sum + units, 0);
			expect(used).toBeLessThanOrEqual(50);
		}
		expect(granted.length).toBeGreaterThan(50);
	});

	it("refuses limits above Gmail's and units it could never grant", () => {
		const time = new ManualTime();
		for (const limit of [0, 3_001, 1.5, Number.NaN])
			expect(() => new GmailUnitBudget(time, limit, 0)).toThrow(RangeError);
		expect(() => new GmailUnitBudget(time, 10, 10)).toThrow(RangeError);
		for (const units of [0, 101, 0.5])
			expect(() => new GmailUnitBudget(time, 100, 0).take("a", units, "claim")).toThrow(RangeError);
	});
});

describe("Gmail pacing", () => {
	it("keeps two seconds after a request started and after it ended", () => {
		const time = new ManualTime(),
			pacing = new GmailPacing(time, () => undefined);
		expect(pacing.waitMs("a")).toBe(0);
		pacing.touch("a");
		time.advance(1_500);
		expect(pacing.waitMs("a")).toBe(500);
		pacing.touch("a");
		expect(pacing.waitMs("a")).toBe(2_000);
		expect(pacing.waitMs("b")).toBe(0);
		time.advance(2_000);
		expect(pacing.waitMs("a")).toBe(0);
	});

	it("is not shortened or stretched by a wall clock that jumps", () => {
		const time = new ManualTime(),
			pacing = new GmailPacing(time, () => undefined);
		pacing.touch("a");
		time.wall += 3_600_000;
		expect(pacing.waitMs("a")).toBe(2_000);
		time.wall -= 7_200_000;
		expect(pacing.waitMs("a")).toBe(2_000);
		const ahead = new GmailPacing(time, () => time.wall + 3_600_000);
		expect(ahead.waitMs("a")).toBe(2_000);
	});
});
