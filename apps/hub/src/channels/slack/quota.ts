import type { OutboxState } from "@draftyak/protocol/entities/outbox";

export interface ScheduledSlackOriginal {
	readonly outboxId: string;
	readonly accountId: string;
	readonly channelId: string;
	readonly frozenMinute: number;
}

export interface ScheduledSlackReservation extends ScheduledSlackOriginal {
	readonly state: OutboxState;
}

const channelCapacity = 30;

/**
 * Checks for a refusal witness in authenticated rows from the enrolled proposal reader.
 * An undetermined result supplies no admission decision.
 */
export function checkSlackPendingQuota(
	candidate: ScheduledSlackOriginal,
	reservations: readonly ScheduledSlackReservation[],
): "confirmed_full" | "undetermined" {
	const { outboxId, accountId, channelId, frozenMinute } = candidate;
	if (!Number.isSafeInteger(frozenMinute) || frozenMinute < 0 || frozenMinute % 60_000 !== 0) {
		return "undetermined";
	}

	const pending = new Set<string>();
	for (const reservation of reservations) {
		if (reservation.outboxId === outboxId) return "undetermined";
		if (
			pending.size < channelCapacity &&
			reservation.state === "PENDING_APPROVAL" &&
			reservation.accountId === accountId &&
			reservation.channelId === channelId &&
			reservation.frozenMinute === frozenMinute
		) {
			pending.add(reservation.outboxId);
		}
	}

	return pending.size === channelCapacity ? "confirmed_full" : "undetermined";
}
