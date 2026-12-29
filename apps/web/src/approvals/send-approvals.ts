import { type ApiClient, ApiClientError, type ApiOutboxCancelResult } from "@draftyak/client";
import type { OutboxItem } from "@draftyak/protocol/entities/outbox";
import { createPresentationStore } from "../desktop-scheduling/presentation-store.ts";

/** Names one send and nothing else. The trusted window reads from the hub what it shows. */
export interface SendReviewRequest {
	readonly kind: "send";
	readonly ids: readonly [outboxItem: string];
}

export interface ReviewOpening {
	readonly status:
		| "opened"
		/** The window opened and says itself why this send can't be approved there. */
		| "explained"
		| "BUSY"
		| "UNCONFIRMED"
		| "FORBIDDEN"
		| "STALE"
		| "INVALID"
		| "UNAVAILABLE";
	readonly code: string | null;
	/** What helps against this code, if the app knows it. */
	readonly help?: string | undefined;
}

/** Brings the one trusted window to the front. The answer tells only whether it opened. */
export type OpenReview = (review: SendReviewRequest, signal: AbortSignal) => Promise<ReviewOpening>;

export type TakeBackStatus =
	| "asking"
	| "done"
	| "on_its_way"
	| "sent"
	| "may_be_out"
	/** It had ended before without going out. */
	| "over"
	| "missing"
	| "forbidden"
	/** Nobody knows whether the hub took it back, so it may still go out. */
	| "unconfirmed";

export interface SendApprovalsSnapshot {
	/** The last send that this page opened the trusted window for. */
	readonly opening:
		| ({ readonly outboxId: string } & (
				| ReviewOpening
				| { readonly status: "opening"; readonly code: null; readonly help?: undefined }
		  ))
		| null;
	/** The last send that this page asked the hub to take back. */
	readonly takingBack: { readonly outboxId: string; readonly status: TakeBackStatus } | null;
}

export interface SendApprovals {
	readonly getSnapshot: () => SendApprovalsSnapshot;
	readonly subscribe: (notify: () => void) => () => void;
	/** False in a browser. Only the desktop app has the window that approves. */
	readonly canOpen: () => boolean;
	/** One window at a time: another call while one is being opened does nothing. */
	readonly open: (outboxId: string) => Promise<void>;
	readonly takeBack: (outboxId: string) => Promise<void>;
	/** To be told of every answer with sends as it arrives. They tell what time it is at the hub. */
	readonly hear: (items: readonly OutboxItem[]) => void;
	/** Milliseconds until an approved send may go out. Zero means that it can go out at any moment. */
	readonly timeLeft: (item: OutboxItem) => number;
	readonly close: () => Promise<void>;
}

export interface SendApprovalsOptions {
	readonly client: Pick<ApiClient, "cancelOutboxItem">;
	/** Asked at every use, because the host's part is made after this one. */
	readonly openReview: () => OpenReview | undefined;
	/** The hub knows something about a send that this page may not show yet. */
	readonly onNews: () => void;
	/** Milliseconds that passed on this computer. It isn't a time of day. */
	readonly passed?: () => number;
}

const FAILED: ReviewOpening = Object.freeze({ status: "UNAVAILABLE", code: null });

function takeBackStatus({ state, stateReason }: ApiOutboxCancelResult): TakeBackStatus {
	switch (state) {
		case "CANCELLED":
			return "done";
		case "SENDING":
		case "RETRY_WAIT":
		case "UNKNOWN":
			return "on_its_way";
		case "SENT":
			return "sent";
		case "NEEDS_REAPPROVAL":
			return stateReason === "not_found" || stateReason === "restored" ? "may_be_out" : "over";
		case "FAILED":
		case "REJECTED":
		case "SUPERSEDED":
		case "EXPIRED":
			return "over";
		default:
			return "unconfirmed";
	}
}

function takeBackFailure(error: unknown): TakeBackStatus {
	const code = error instanceof ApiClientError ? error.code : undefined;
	if (code === "NOT_FOUND") return "missing";
	return code === "FORBIDDEN" ? "forbidden" : "unconfirmed";
}

/**
 * The two steps that the owner takes for a send from this page: opening the window that approves it,
 * and taking an approved one back. What became of the send, the page reads from the hub.
 */
export function createSendApprovals({
	client,
	openReview,
	onNews,
	passed = () => performance.now(),
}: SendApprovalsOptions): SendApprovals {
	const store = createPresentationStore<SendApprovalsSnapshot>(
		Object.freeze({ opening: null, takingBack: null }),
	);
	/** How far the hub's clock is ahead of `passed`, at least: no answer carries a later time. */
	let ahead = Number.NEGATIVE_INFINITY;

	function update(change: Partial<SendApprovalsSnapshot>): void {
		store.publish(Object.freeze({ ...store.getSnapshot(), ...change }));
	}

	function hear(items: readonly OutboxItem[]): void {
		const at = passed();
		for (const { createdAt, updatedAt } of items)
			ahead = Math.max(ahead, createdAt - at, updatedAt - at);
	}

	return Object.freeze({
		getSnapshot: store.getSnapshot,
		subscribe: store.subscribe,
		canOpen: () => openReview() !== undefined,
		open(outboxId: string): Promise<void> {
			const review = openReview();
			if (review === undefined || store.getSnapshot().opening?.status === "opening")
				return Promise.resolve();
			update({ opening: Object.freeze({ outboxId, status: "opening", code: null }) });
			const request: SendReviewRequest = { kind: "send", ids: [outboxId] };
			return store.track(async (signal) => {
				let answer = FAILED;
				try {
					answer = await review(request, signal);
				} catch {
					// The fixed answer covers every failure.
				}
				update({ opening: Object.freeze({ outboxId, ...answer }) });
				if (answer.status === "STALE" && !signal.aborted) onNews();
			});
		},
		takeBack(outboxId: string): Promise<void> {
			if (store.getSnapshot().takingBack?.status === "asking") return Promise.resolve();
			update({ takingBack: Object.freeze({ outboxId, status: "asking" }) });
			return store.track(async (signal) => {
				let status: TakeBackStatus;
				try {
					status = takeBackStatus(await client.cancelOutboxItem(outboxId, { signal }));
				} catch (error) {
					status = takeBackFailure(error);
				}
				update({ takingBack: Object.freeze({ outboxId, status }) });
				if (!signal.aborted) onNews();
			});
		},
		hear,
		timeLeft(item: OutboxItem): number {
			hear([item]);
			return Math.max(0, (item.notBefore ?? 0) - ahead - passed());
		},
		close: store.close,
	});
}
