import { afterEach, describe, expect, it } from "vitest";
import {
	createGmailDailyCount,
	GMAIL_DAILY_LIMITS,
	type GmailDailyUsage,
	type GmailSyncedMail,
	gmailDailyUsage,
} from "../../src/channels/gmail/quota-daily.ts";
import type { CountedGmailSend } from "../../src/channels/gmail/sent-evidence.ts";
import { type Fixture, fixture as proposals } from "../outbox/propose-fixture.ts";

const now = 1_800_000_000_000,
	hour = 3_600_000,
	day = 24 * hour;
const usage = (change: Partial<Parameters<typeof gmailDailyUsage>[0]>): GmailDailyUsage =>
	gmailDailyUsage({
		now,
		limit: GMAIL_DAILY_LIMITS.personal,
		sentAt: [],
		scheduledAt: [],
		complete: true,
		...change,
	});
const times = (count: number, at: number): number[] => Array.from({ length: count }, () => at);

describe("an account's mail in any 24 hours", () => {
	it.each([
		["personal", 399, false, false],
		["personal", 400, true, false],
		["personal", 500, true, true],
		["workspace", 1_599, false, false],
		["workspace", 1_600, true, false],
		["workspace", 2_000, true, true],
	] as const)("for %s Gmail with %i sent: warn %s, reached %s", (kind, count, warn, reached) => {
		expect(
			usage({ limit: GMAIL_DAILY_LIMITS[kind], sentAt: times(count, now - hour) }),
		).toMatchObject({ sent: count, expected: count, warn, reached });
	});

	it("no longer counts a message after exactly 24 hours", () => {
		expect(usage({ sentAt: [now - day] }).sent).toBe(0);
		expect(usage({ sentAt: [now - day + 1] }).sent).toBe(1);
	});

	it("adds scheduled sends to the mail they will share 24 hours with", () => {
		const soon = usage({ sentAt: times(300, now - hour), scheduledAt: times(100, now + 5 * hour) });
		expect(soon).toMatchObject({ sent: 300, expected: 400, warn: true, reached: false });
		const apart = usage({
			sentAt: times(300, now - 23 * hour),
			scheduledAt: times(100, now + 5 * hour),
		});
		expect(apart).toMatchObject({ sent: 300, expected: 300, warn: false });
		expect(usage({ scheduledAt: times(400, now + 30 * day) }).warn).toBe(true);
	});

	it("counts a scheduled send whose time has passed as going out now", () => {
		expect(usage({ scheduledAt: [now - 2 * day], limit: 1 })).toMatchObject({
			expected: 1,
			warn: true,
			reached: false,
		});
	});

	it("finds the busiest window, whatever the times", () => {
		let seed = 7;
		const next = (span: number): number => {
			seed = (seed * 48_271) % 2_147_483_647;
			return seed % span;
		};
		for (let round = 0; round < 200; round++) {
			const sentAt = Array.from({ length: next(12) }, () => now - next(2 * day)),
				scheduledAt = Array.from({ length: next(12) }, () => now + next(3 * day)),
				counted = [...sentAt.filter((at) => at > now - day), ...scheduledAt],
				busiest = [now, ...scheduledAt].map(
					(end) => counted.filter((at) => at <= end && at > end - day).length,
				);
			expect(usage({ sentAt, scheduledAt }).expected).toBe(Math.max(...busiest));
		}
	});

	it("refuses a limit that is none", () => {
		for (const limit of [0, -1, 1.5, 100_001, Number.NaN])
			expect(() => usage({ limit })).toThrow(RangeError);
	});
});

describe("what counts", () => {
	let p: Fixture | undefined;
	afterEach(async () => {
		await p?.close();
		p = undefined;
	});
	const counter = (
		{ target, clock }: Fixture,
		sends: readonly CountedGmailSend[],
		synced: readonly GmailSyncedMail[] | undefined,
		limit = 4,
	) =>
		createGmailDailyCount({
			sends: { since: (_id, since) => sends.filter(({ claimedAt }) => claimedAt > since) },
			outbox: target,
			synced: () => synced,
			limit: () => limit,
			clock,
		});

	it("is each sent message once, from the hub and from anywhere else", async () => {
		p = await proposals();
		const at = p.time.wall,
			{ account } = p.proposal(),
			mail = (providerId: string, labelIds: string[], internalDate = at): GmailSyncedMail => ({
				providerId,
				labelIds,
				internalDate,
			}),
			synced = [
				mail("sent_1", ["SENT"]),
				mail("phone", ["SENT", "IMPORTANT"]),
				mail("old", ["SENT"], at - day),
				mail("received", ["INBOX"]),
				mail("draft", ["SENT", "DRAFT"]),
				mail("later", ["SENT", "SCHEDULED"]),
			],
			own: CountedGmailSend[] = [
				{ attemptId: "one", claimedAt: at, namedId: "sent_1" },
				{ attemptId: "two", claimedAt: at, namedId: null },
			];
		// The hub's two, of which one may have arrived, and the one from the phone.
		expect(counter(p, own, synced).usage(account.id)).toEqual({
			sent: 3,
			expected: 3,
			limit: 4,
			complete: true,
			warn: false,
			reached: false,
		});
		expect(counter(p, own, undefined).usage(account.id)).toMatchObject({
			sent: 2,
			complete: false,
		});
		// The attempt in hand is among the hub's own.
		const last = counter(p, own, synced, 3);
		expect(last.reached(account.id)).toBe(true);
		expect(last.reached(account.id, "two")).toBe(false);
	});

	it("includes every live scheduled send of the account", async () => {
		p = await proposals();
		const start = Math.ceil((p.time.wall + hour) / 60_000) * 60_000,
			scheduled = p.proposal({
				schedule: {
					kind: "at",
					notBefore: start,
					zone: "UTC",
					localWallTime: `${new Date(start).toISOString().slice(0, 16)}+00:00`,
					latenessSec: 900,
					holdIfNewInbound: true,
				},
				expiresAt: start + 900_000,
			}),
			immediate = p.proposal(),
			count = counter(p, [], []);
		expect(count.usage(scheduled.account.id)).toMatchObject({ sent: 0, expected: 1 });
		expect(count.usage(immediate.account.id)).toMatchObject({ sent: 0, expected: 0 });
		// Only what has been sent stops the next one.
		expect(counter(p, [], [], 1).reached(scheduled.account.id)).toBe(false);
	});
});
