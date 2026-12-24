import { afterEach, describe, expect, it } from "vitest";
import {
	createGmailDailyUsage,
	createGmailScheduledTimes,
	GMAIL_DAILY_LIMITS,
	type GmailDailyUsage,
	type GmailSyncedMail,
	gmailDailyUsage,
} from "../../src/channels/gmail/quota-daily.ts";
import { newId } from "../../src/kernel/ids.ts";
import { type Fixture, fixture as proposals } from "../outbox/propose-fixture.ts";
import { type GmailFixture, gmailFixture } from "./send-fixture.ts";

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
	let f: GmailFixture | undefined, p: Fixture | undefined;
	afterEach(async () => {
		await f?.close();
		await p?.close();
		f = p = undefined;
	});

	it("is each sent message once, from the hub and from anywhere else", async () => {
		const g = await gmailFixture();
		f = g;
		const own = await g.issue(),
			withdrawn = await g.issue();
		await g.online(() =>
			g.sender.send(own.attemptId, { retryAttempt: 0 }, new AbortController().signal),
		);
		g.sends.withdraw(withdrawn.attemptId);
		await g.uncertain({ subject: "Lost" });
		const at = g.time.wall,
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
			count = (known: readonly GmailSyncedMail[] | undefined) =>
				createGmailDailyUsage({
					sends: g.sends,
					synced: () => known,
					scheduled: () => [at + hour],
					limit: () => 4,
					clock: g.time,
				})(g.accountId);
		// The hub's sent and uncertain messages, the one from the phone and the scheduled one.
		expect(count(synced)).toEqual({
			sent: 3,
			expected: 4,
			limit: 4,
			complete: true,
			warn: true,
			reached: false,
		});
		expect(count(undefined)).toMatchObject({ sent: 2, complete: false });
	});

	it("is every live scheduled send of the account", async () => {
		p = await proposals();
		const start = Math.ceil((p.time.wall + day) / 60_000) * 60_000,
			schedule = (at: number) => ({
				kind: "at" as const,
				notBefore: at,
				zone: "UTC",
				localWallTime: `${new Date(at).toISOString().slice(0, 16)}+00:00`,
				latenessSec: 900 as const,
				holdIfNewInbound: true,
			}),
			scheduled = p.proposal({ schedule: schedule(start), expiresAt: start + 900_000 }),
			immediate = p.proposal(),
			times = createGmailScheduledTimes(p.target);
		expect(times(scheduled.account.id)).toEqual([start]);
		expect(times(immediate.account.id)).toEqual([]);
		expect(times(newId())).toEqual([]);
	});
});
