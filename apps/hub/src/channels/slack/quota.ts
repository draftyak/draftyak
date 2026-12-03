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
const minuteMs = 60_000;
const windowMinutes = 5;

function isFrozenMinute(value: number): boolean {
	return Number.isSafeInteger(value) && value >= 0 && value % minuteMs === 0;
}

/**
 * Checks for a refusal witness in authenticated rows from the enrolled proposal reader.
 * An undetermined result supplies no admission decision.
 */
export function checkSlackPendingQuota(
	candidate: ScheduledSlackOriginal,
	reservations: readonly ScheduledSlackReservation[],
): "confirmed_full" | "undetermined" {
	const { outboxId, accountId, channelId, frozenMinute } = candidate;
	if (!isFrozenMinute(frozenMinute)) return "undetermined";

	// The enrolled reader bounds the input used for this consistency check.
	const originals = new Map<string, ScheduledSlackReservation>();
	const occupancy = new Uint8Array(windowMinutes);
	for (const reservation of reservations) {
		if (reservation.outboxId === outboxId) return "undetermined";
		const original = originals.get(reservation.outboxId);
		if (original) {
			if (
				original.accountId !== reservation.accountId ||
				original.channelId !== reservation.channelId ||
				original.frozenMinute !== reservation.frozenMinute ||
				original.state !== reservation.state
			) {
				return "undetermined";
			}
			continue;
		}
		originals.set(reservation.outboxId, reservation);
		if (
			reservation.state !== "PENDING_APPROVAL" ||
			reservation.accountId !== accountId ||
			reservation.channelId !== channelId ||
			!isFrozenMinute(reservation.frozenMinute)
		) {
			continue;
		}

		const offset = (reservation.frozenMinute - frozenMinute) / minuteMs;
		// Each half-open window contains the candidate at offset zero.
		for (let window = 0; window < windowMinutes; window++) {
			const end = window + 1;
			if (offset >= end - windowMinutes && offset < end) {
				occupancy[window] = Math.min(channelCapacity, (occupancy[window] ?? 0) + 1);
			}
		}
	}
	return occupancy.includes(channelCapacity) ? "confirmed_full" : "undetermined";
}
