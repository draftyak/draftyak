import type { WorkScope } from "../jobs/database.ts";
import type { SqlTransaction } from "../store/store.ts";
import {
	abortNativeOutboxScope,
	NATIVE_OUTBOX_VOID_REASONS,
	type NativeOutboxVoidReason,
	voidNativeOutboxTarget,
} from "./propose.ts";
import { ProposalError, refuseProposal as refused } from "./propose-errors.ts";

function assertReason(reason: unknown): asserts reason is NativeOutboxVoidReason {
	if (!NATIVE_OUTBOX_VOID_REASONS.some((allowed) => allowed === reason)) refused();
}
/** A refused void must never become committable because its caller caught the error. */
function whole<T>(target: unknown, scope: WorkScope, work: () => T): T {
	try {
		return work();
	} catch (error) {
		try {
			abortNativeOutboxScope(target, scope);
		} catch {
			/* A foreign or closed scope has nothing left to commit. */
		}
		throw error instanceof ProposalError ? error : new ProposalError();
	}
}

/**
 * Stops one item that waits for its approval, its time or a retry: ends its unused approvals, gives
 * the draft back and asks for a new approval, all in the caller's write. Returns false for an item
 * that is under way, uncertain or finished.
 */
export function voidNativeOutboxItem(
	target: unknown,
	tx: SqlTransaction,
	scope: WorkScope,
	outboxId: string,
	reason: NativeOutboxVoidReason,
): boolean {
	return whole(target, scope, () => {
		assertReason(reason);
		return voidNativeOutboxTarget(target, tx, scope, outboxId, reason);
	});
}
