import { describe, expect, it } from "vitest";
import { GmailReadBudget, type GmailReadLane } from "../../src/channels/gmail/sync-budget.ts";
import { FakeClock } from "../kernel/fake-clock.ts";

const ACCOUNT = "01KJ0000000000000000000001";
const OTHER = "01KJ0000000000000000000002";

function setup() {
	const clock = new FakeClock();
	const budget = new GmailReadBudget(clock);
	const spend = (lane: GmailReadLane, units: number, account = ACCOUNT) =>
		budget.reserve(account, lane, units) !== undefined;
	return { clock, budget, spend };
}

describe("Gmail read budget", () => {
	it("allows 3,000 units in any minute and frees each one a minute after it was spent", () => {
		const { clock, budget, spend } = setup();
		expect(spend("claim", 2_000)).toBe(true);
		clock.advance(30_000);
		expect(spend("claim", 1_000)).toBe(true);
		expect(spend("claim", 1)).toBe(false);
		expect(budget.waitMs(ACCOUNT, "claim", 1)).toBe(30_000);
		expect(budget.waitMs(ACCOUNT, "claim", 2_500)).toBe(60_000);
		clock.advance(29_999);
		expect(spend("claim", 1)).toBe(false);
		clock.advance(1);
		expect(spend("claim", 2_000)).toBe(true);
		expect(spend("claim", 1)).toBe(false);
	});

	it("keeps room for more urgent reads in every lane", () => {
		const { spend } = setup();
		expect(spend("background", 1_398)).toBe(true);
		expect(spend("background", 1)).toBe(false);
		expect(spend("sync", 1_002)).toBe(true);
		expect(spend("sync", 1)).toBe(false);
		expect(spend("body", 300)).toBe(true);
		expect(spend("body", 1)).toBe(false);
		expect(spend("claim", 300)).toBe(true);
		expect(spend("claim", 1)).toBe(false);
	});

	it("counts each account by itself", () => {
		const { spend } = setup();
		expect(spend("sync", 2_400)).toBe(true);
		expect(spend("sync", 1)).toBe(false);
		expect(spend("sync", 2_400, OTHER)).toBe(true);
	});

	it("corrects an estimate once, down to nothing for a call that was not made", () => {
		const { budget, spend } = setup();
		const reservation = budget.reserve(ACCOUNT, "sync", 2_000);
		reservation?.settle(0);
		reservation?.settle(2_400);
		expect(spend("sync", 2_400)).toBe(true);
	});

	it("pays an oversized call off over the next minutes without starving a due send", () => {
		const { clock, budget, spend } = setup();
		budget.reserve(ACCOUNT, "sync", 146)?.settle(10_006);
		expect(spend("sync", 1)).toBe(false);
		expect(spend("body", 60)).toBe(false);
		expect(spend("claim", 300)).toBe(true);
		expect(spend("claim", 1)).toBe(false);
		expect(budget.waitMs(ACCOUNT, "sync", 22)).toBe(240_000);
		clock.advance(239_999);
		expect(spend("sync", 22)).toBe(false);
		clock.advance(1);
		expect(spend("sync", 22)).toBe(true);
	});

	it("refuses to count something that is not a cost", () => {
		const { budget } = setup();
		for (const units of [0, -1, 1.5, Number.NaN, 100_001])
			expect(() => budget.reserve(ACCOUNT, "sync", units)).toThrow();
		expect(() => budget.reserve("not-an-account", "sync", 1)).toThrow();
		expect(() => budget.reserve(ACCOUNT, "sync", 1)?.settle(-1)).toThrow();
	});
});
