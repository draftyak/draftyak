import { describe, expect, it } from "vitest";
import {
	adviseGmailSchedule,
	GMAIL_TESTING_GRANT_MS,
	gmailSignInEnd,
} from "../../src/channels/gmail/horizon.ts";
import type { GmailDailyUsage } from "../../src/channels/gmail/quota-daily.ts";

const consentedAt = 1_800_000_000_000,
	ends = consentedAt + 7 * 86_400_000;
const usage: GmailDailyUsage = {
	sent: 3,
	expected: 10,
	limit: 500,
	complete: true,
	warn: false,
	reached: false,
};
const advise = (change: Partial<Parameters<typeof adviseGmailSchedule>[0]> = {}) =>
	adviseGmailSchedule({
		mode: "full",
		deliverBy: ends - 1,
		usage: () => usage,
		signInEnd: () => ends,
		...change,
	});

describe("when a Gmail sign-in ends", () => {
	it("is seven days after consent for an app in Testing", () => {
		expect(GMAIL_TESTING_GRANT_MS).toBe(604_800_000);
		expect(gmailSignInEnd({ publishing: "testing", consentedAt }, null)).toBe(ends);
	});

	it("is unknown for a published app or without a record", () => {
		expect(gmailSignInEnd({ publishing: "production", consentedAt }, null)).toBeNull();
		expect(gmailSignInEnd(undefined, null)).toBeNull();
	});

	it("is the moment Google already ended it, when that came first", () => {
		const deadline = { invalidAt: consentedAt + 5, deleteAt: consentedAt + 10 };
		expect(gmailSignInEnd({ publishing: "testing", consentedAt }, deadline)).toBe(
			deadline.invalidAt,
		);
		expect(gmailSignInEnd(undefined, deadline)).toBe(deadline.invalidAt);
	});
});

describe("advice before a send is scheduled", () => {
	it("offers no schedule for an account that can't send, and asks nothing else about it", () => {
		const never = (): never => {
			throw new Error("DYTEST not asked");
		};
		for (const [mode, reason] of [
			["read_only", "read_only"],
			["unavailable", "unavailable"],
		] as const)
			expect(advise({ mode, usage: never, signInEnd: never })).toEqual({ schedule: false, reason });
	});

	it("warns only when the sign-in ends by the last moment the send may go out", () => {
		expect(advise()).toEqual({ schedule: true, warnings: [] });
		expect(advise({ deliverBy: ends })).toEqual({
			schedule: true,
			warnings: [{ kind: "sign_in_ends", endsAt: ends }],
		});
		expect(advise({ deliverBy: ends * 2, signInEnd: () => null })).toEqual({
			schedule: true,
			warnings: [],
		});
	});

	it("warns near the daily limit and says when the count may be too low", () => {
		expect(
			advise({
				usage: () => ({ ...usage, expected: 400, warn: true, complete: false }),
				deliverBy: ends,
			}),
		).toEqual({
			schedule: true,
			warnings: [
				{ kind: "daily_limit", expected: 400, limit: 500, complete: false },
				{ kind: "sign_in_ends", endsAt: ends },
			],
		});
	});
});
