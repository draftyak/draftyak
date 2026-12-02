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

function peers(count: number): ScheduledSlackReservation[] {
	return Array.from({ length: count }, (_, index) => pending(`peer-${index}`));
}

describe("Slack pending channel quota", () => {
	it("confirms a full minute from 30 distinct pending originals", () => {
		expect(checkSlackPendingQuota(candidate, peers(30))).toBe("confirmed_full");
	});

	it("leaves 29 pending originals inconclusive", () => {
		expect(checkSlackPendingQuota(candidate, peers(29))).toBe("undetermined");
	});

	const ignored: Record<string, ScheduledSlackReservation> = {
		"a duplicate original": pending("peer-0"),
		"another linked account": { ...pending("extra"), accountId: "other-account" },
		"another channel": { ...pending("extra"), channelId: "other-channel" },
		"another minute": { ...pending("extra"), frozenMinute: candidate.frozenMinute + 60_000 },
		"an approved original": { ...pending("extra"), state: "SCHEDULED" },
		"an unresolved attempt": { ...pending("extra"), state: "UNKNOWN" },
		"a completed original": { ...pending("extra"), state: "SENT" },
	};

	it.each(Object.entries(ignored))("does not count %s toward the pending witness", (_, row) => {
		expect(checkSlackPendingQuota(candidate, [...peers(29), row])).toBe("undetermined");
	});

	it("leaves an existing original inconclusive even after 30 other rows", () => {
		expect(checkSlackPendingQuota(candidate, [...peers(30), pending(candidate.outboxId)])).toBe(
			"undetermined",
		);
	});

	it("preserves a valid pending witness alongside other authenticated rows", () => {
		expect(checkSlackPendingQuota(candidate, [...Object.values(ignored), ...peers(30)])).toBe(
			"confirmed_full",
		);
	});

	it("requires the candidate to have a valid frozen UTC minute", () => {
		const offGrid = { ...candidate, frozenMinute: candidate.frozenMinute + 1 };
		const rows = peers(30).map((row) => ({ ...row, frozenMinute: offGrid.frozenMinute }));
		expect(checkSlackPendingQuota(offGrid, rows)).toBe("undetermined");
	});
});
