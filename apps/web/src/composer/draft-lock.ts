import type { OutboxItem, OutboxState } from "@draftyak/protocol/entities/outbox";

const LIVE: ReadonlySet<OutboxState> = new Set([
	"APPROVED",
	"SCHEDULED",
	"SENDING",
	"RETRY_WAIT",
	"UNKNOWN",
]);

/** A draft takes no new revision while one of its send proposals is live. */
export function locksDraft(item: OutboxItem): boolean {
	return LIVE.has(item.state);
}
