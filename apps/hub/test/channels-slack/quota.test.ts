import { describe, expect, it } from "vitest";
import {
	checkSlackPendingQuota,
	type ScheduledSlackOriginal,
	type ScheduledSlackReservation,
} from "../../src/channels/slack/quota.ts";

const candidate: ScheduledSlackOriginal = {
	outboxId: "candidate",
	accountId: "account",
	channelId: "channel",
	frozenMinute: Date.UTC(2026, 11, 2, 12),
};

function pending(outboxId: string): ScheduledSlackReservation {
	return { ...candidate, outboxId, state: "PENDING_APPROVAL" };
}

function peers(count: number, offset = 0): ScheduledSlackReservation[] {
	return Array.from({ length: count }, (_, index) => ({
		...pending(`peer-${offset}-${index}`),
		frozenMinute: candidate.frozenMinute + offset * 60_000,
	}));
}

describe("Slack pending channel quota", () => {
	it("confirms a full minute from 30 distinct pending originals", () => {
		expect(checkSlackPendingQuota(candidate, peers(30))).toBe("confirmed_full");
	});

	it("leaves 29 pending originals inconclusive", () => {
		expect(checkSlackPendingQuota(candidate, peers(29))).toBe("undetermined");
	});

	const ignored: Record<string, ScheduledSlackReservation> = {
		"a duplicate original": pending("peer-0-0"),
		"another linked account": { ...pending("other-account-original"), accountId: "other-account" },
		"another channel": { ...pending("other-channel-original"), channelId: "other-channel" },
		"a minute outside all candidate windows": {
			...pending("outside-window-original"),
			frozenMinute: candidate.frozenMinute + 5 * 60_000,
		},
		"an approved original": { ...pending("approved-original"), state: "SCHEDULED" },
		"an unresolved attempt": { ...pending("unresolved-original"), state: "UNKNOWN" },
		"a completed original": { ...pending("sent-original"), state: "SENT" },
	};

	it.each(Object.entries(ignored))("does not count %s toward the pending witness", (_, row) => {
		expect(checkSlackPendingQuota(candidate, [...peers(29), row])).toBe("undetermined");
	});

	it.each([0, 5])(
		"checks for an existing original across the whole input at offset %i",
		(offset) => {
			const original = {
				...pending(candidate.outboxId),
				frozenMinute: candidate.frozenMinute + offset * 60_000,
			};
			expect(checkSlackPendingQuota(candidate, [...peers(30), original])).toBe("undetermined");
		},
	);

	it("preserves a valid pending witness alongside other authenticated rows", () => {
		expect(checkSlackPendingQuota(candidate, [...Object.values(ignored), ...peers(30)])).toBe(
			"confirmed_full",
		);
	});

	it.each([
		[14, "undetermined"],
		[15, "confirmed_full"],
	] as const)(
		"counts distinct mixed-minute peers with 15 before and %i after",
		(after, expected) => {
			expect(checkSlackPendingQuota(candidate, [...peers(15, -2), ...peers(after, 2)])).toBe(
				expected,
			);
		},
	);

	it.each([
		[-5, "undetermined"],
		[-4, "confirmed_full"],
		[4, "confirmed_full"],
		[5, "undetermined"],
	] as const)("checks the rolling endpoints with peers at offset %i", (offset, expected) => {
		expect(checkSlackPendingQuota(candidate, peers(30, offset))).toBe(expected);
	});

	it("requires all 30 peers to fit in a common candidate window", () => {
		expect(checkSlackPendingQuota(candidate, [...peers(15, -4), ...peers(15, 4)])).toBe(
			"undetermined",
		);
	});

	it.each([
		{ accountId: "other-account" },
		{ channelId: "other-channel" },
		{ frozenMinute: candidate.frozenMinute + 5 * 60_000 },
		{ state: "SCHEDULED" as const },
	])("rejects a conflicting copy of a counted original", (conflict) => {
		const duplicate = { ...pending("peer-0-0"), ...conflict };
		expect(checkSlackPendingQuota(candidate, [...peers(30), duplicate])).toBe("undetermined");
	});

	it("requires the candidate to have a valid frozen UTC minute", () => {
		const offGrid = { ...candidate, frozenMinute: candidate.frozenMinute + 1 };
		const rows = peers(30).map((row) => ({ ...row, frozenMinute: offGrid.frozenMinute }));
		expect(checkSlackPendingQuota(offGrid, rows)).toBe("undetermined");
	});
});
