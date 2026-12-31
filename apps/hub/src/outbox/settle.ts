import type { OutboxState, StateReason } from "@draftyak/protocol/entities/outbox";
import { Ulid } from "@draftyak/protocol/scalars";
import type { WorkScope } from "../jobs/database.ts";
import type { SqlTransaction } from "../store/store.ts";
import {
	joinNativeOutboxTarget,
	settleNativeOutboxTarget,
	writeNativeOutboxTarget,
} from "./propose.ts";
import { ProposalError, refuseProposal } from "./propose-errors.ts";
import type { SendAttempt, SendAttemptState } from "./ticket-storage.ts";

export interface SendSettlement {
	readonly outboxId: string;
	readonly state: OutboxState;
	readonly stateReason: StateReason | null;
	/** False while the attempt is under way, and when the item had already ended this way. */
	readonly changed: boolean;
}
export interface SendEnding {
	readonly action:
		| "outbox.sent"
		| "outbox.failed"
		| "outbox.refused"
		| "outbox.missed"
		| "outbox.unknown"
		| "outbox.not_found";
	/** What becomes of the draft. Without it the draft stays locked. */
	readonly draft?: "sent" | "returned";
}
/** The item at which the settling after a restart stopped. It says nothing else about it. */
export class SendSettlementError extends ProposalError {
	readonly outboxId: string;
	constructor(outboxId: string) {
		super();
		this.name = "SendSettlementError";
		this.outboxId = outboxId;
	}
}

const PAGE = 8;
/** An attempt that isn't listed is under way. Nothing is retried by itself; a retry would be a line here. */
const endings: Partial<Record<SendAttemptState, SendEnding>> = {
	SENT: Object.freeze({ action: "outbox.sent", draft: "sent" }),
	FAILED: Object.freeze({ action: "outbox.failed", draft: "returned" }),
	NEEDS_REAPPROVAL: Object.freeze({ action: "outbox.refused", draft: "returned" }),
	EXPIRED: Object.freeze({ action: "outbox.missed", draft: "returned" }),
	// It may have gone out, so nobody may send this draft again.
	UNKNOWN: Object.freeze({ action: "outbox.unknown" }),
};
/** The same for an item that was UNKNOWN, whose attempt has ended for the second time. */
const compared: Partial<Record<SendAttemptState, SendEnding>> = {
	SENT: endings.SENT,
	NEEDS_REAPPROVAL: Object.freeze({ action: "outbox.not_found", draft: "returned" }),
	UNKNOWN: endings.UNKNOWN,
};

/** How an attempt ends its item, or undefined while it is under way. */
export function sendEnding(
	attempt: SendAttempt | undefined,
	item: { readonly state: OutboxState; readonly stateReason: StateReason | null },
	afterRestart: boolean,
): SendEnding | undefined {
	// Nothing can go out without a ticket. After a restart nobody can still be about to issue one.
	if (!attempt) return afterRestart ? endings.NEEDS_REAPPROVAL : refuseProposal();
	if (item.state === "UNKNOWN" || item.stateReason === "not_found")
		return compared[attempt.state] ?? refuseProposal();
	// An attempt that is still under way after a restart means that the ledger hasn't ended it yet.
	return endings[attempt.state] ?? (afterRestart ? refuseProposal() : undefined);
}

/**
 * Ends a claimed item and its draft the way its send attempt ended. Call it in the write that stored
 * the attempt's outcome, which has to be a write of the target (`writeNativeOutboxTarget`).
 */
export function settleNativeOutboxSend(
	target: unknown,
	tx: SqlTransaction,
	scope: WorkScope,
	outboxId: string,
): SendSettlement {
	const { item, changed } = settleNativeOutboxTarget(target, tx, scope, outboxId, false);
	return Object.freeze({
		outboxId: item.id,
		state: item.state,
		stateReason: item.stateReason,
		changed,
	});
}

/**
 * The same in a write that the ticket ledger opened, for the attempt that it ended there. A refusal
 * undoes all of that write, also when the caller catches it.
 */
export function settleNativeOutboxAttempt(
	target: unknown,
	tx: SqlTransaction,
	attemptId: string,
): SendSettlement {
	return joinNativeOutboxTarget(target, tx, (joined, scope) => {
		const attempt = joined.get<{ outbox_id: string }>(
			"SELECT outbox_id FROM main.native_send_attempts WHERE id=?",
			[attemptId],
		);
		return settleNativeOutboxSend(target, joined, scope, attempt?.outbox_id ?? refuseProposal());
	});
}

/**
 * After a restart, ends every item that is still being sent the way its attempt ended. Call it once
 * the ticket ledger is open, which ends the attempts it finds under way, and before the first claim.
 * Returns how many items ended. At an item that it can't end it stops with a `SendSettlementError`,
 * or calls `aside` for it and goes on. Such an item stays as it is, so it is never sent again. One
 * whose attempt is still under way is among them.
 */
export function settleNativeOutboxSends(target: unknown, aside?: () => void): number {
	const left = new Set<string>();
	let after = "",
		settled = 0;
	for (;;) {
		let stuck: string | undefined;
		try {
			const page = writeNativeOutboxTarget(target, (tx, scope) =>
				tx
					.all<{ id: string }>(
						"SELECT id FROM main.outbox WHERE state='SENDING' AND id>? ORDER BY id LIMIT ?",
						[after, PAGE],
					)
					.map(({ id }) => {
						if (left.has(id)) return { id, changed: false };
						try {
							const { changed } = settleNativeOutboxTarget(target, tx, scope, id, true);
							return { id, changed };
						} catch {
							stuck = id;
							throw new SendSettlementError(Ulid.parse(id));
						}
					}),
			);
			settled += page.filter(({ changed }) => changed).length;
			const last = page.at(-1);
			if (!last || page.length < PAGE) return settled;
			after = last.id;
		} catch (error) {
			if (!aside || stuck === undefined) throw error;
			// The refusal undid its whole page, which is written again without this item.
			left.add(stuck);
			aside();
		}
	}
}
