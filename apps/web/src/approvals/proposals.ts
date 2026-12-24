import type { SendReview } from "@draftyak/protocol/device-api";
import type { OutboxItem, OutboxState } from "@draftyak/protocol/entities/outbox";

/**
 * waiting needs the owner, scheduled goes out at a chosen time, underWay goes out now, ended is
 * over. Only the state tells them apart: the hub gives every approved send its times.
 */
export type ProposalGroup = "waiting" | "scheduled" | "underWay" | "ended";

const GROUPS: Readonly<Record<OutboxState, ProposalGroup>> = Object.freeze({
	PENDING_APPROVAL: "waiting",
	NEEDS_REAPPROVAL: "waiting",
	APPROVED: "underWay",
	SCHEDULED: "scheduled",
	SENDING: "underWay",
	RETRY_WAIT: "underWay",
	UNKNOWN: "underWay",
	SENT: "ended",
	FAILED: "ended",
	CANCELLED: "ended",
	REJECTED: "ended",
	SUPERSEDED: "ended",
	EXPIRED: "ended",
});

export function proposalGroup(item: OutboxItem): ProposalGroup {
	return GROUPS[item.state];
}

/** A frozen review belongs to exactly one proposal, and to the state it was read in. */
export function reviewMatches(item: OutboxItem, review: SendReview): boolean {
	const { snapshot } = review;
	return (
		review.id === item.id &&
		review.state === item.state &&
		review.stateReason === item.stateReason &&
		review.contentHash === item.contentHash &&
		review.flagsHash === item.flagsHash &&
		snapshot.outbox === item.id &&
		snapshot.account === item.accountId &&
		snapshot.source.draft === item.draftId &&
		snapshot.source.rev === item.rev
	);
}
