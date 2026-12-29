import type { WorkScope } from "../jobs/database.ts";
import { fields, id } from "../jobs/values.ts";
import type { SqlTransaction } from "../store/store.ts";
import {
	abortNativeOutboxScope,
	assertNativeOutboxScope,
	isNativeOutboxItemDamaged,
	NATIVE_OUTBOX_VOID_REASONS,
	type NativeOutboxVoidReason,
	voidNativeOutboxTarget,
	writeNativeOutboxTarget,
} from "./propose.ts";
import { ProposalError, refuseProposal as refused } from "./propose-errors.ts";
import {
	type ExpiryCandidatePage,
	readOutboxCandidatePage,
} from "./scheduler-expiry-candidates.ts";

export const OUTBOX_VOID_PAGE_SIZE = 100;
/** Exactly one of them: an account, a plugin instance with all its accounts, or an approving device. */
export type OutboxVoidSelector =
	| { readonly accountId: string }
	| { readonly pluginInstanceId: string }
	| { readonly deviceId: string };
export interface OutboxVoidPage {
	readonly voided: number;
	/** More open items are left: call again, in the same write or in another one. */
	readonly more: boolean;
}
export interface OutboxStop {
	readonly voided: number;
	/** Open items that stay as they are, because their own data is damaged. Nothing can send them. */
	readonly damaged: number;
}

// These columns only find candidates. The target authenticates each item before it changes one.
// An item that waits for a retry has used its approvals already, so a device finds it through those.
const selectors: Readonly<Record<string, string>> = Object.freeze({
	accountId: "account_id=?",
	pluginInstanceId: "account_id IN (SELECT id FROM main.accounts WHERE plugin_instance_id=?)",
	deviceId: "id IN (SELECT outbox_id FROM main.approvals WHERE device_id=? AND voided_at IS NULL)",
});
const candidates = (condition: string): string =>
	`SELECT CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))=26 THEN id END AS id
 FROM main.outbox WHERE ${condition} ORDER BY id COLLATE BINARY LIMIT ${OUTBOX_VOID_PAGE_SIZE + 1}`;
/** The fixed SQL that finds the open items of a selector, and the one id that it needs. */
function openItems(selector: OutboxVoidSelector): readonly [condition: string, value: string] {
	const [chosen, ...others] = Object.entries(fields(selector, [], Object.keys(selectors)));
	if (!chosen || others.length > 0) refused();
	const [name, value] = chosen;
	return [
		`${selectors[name] ?? refused()} AND state IN ('PENDING_APPROVAL','APPROVED','SCHEDULED','RETRY_WAIT')`,
		id(value),
	];
}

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
/**
 * Stops the open items that the selector finds, at most one page of them in each call. One damaged
 * item refuses its whole page: then stop the ids of readNativeOutboxOpenPage one by one, each in its
 * own write, so that it can't protect the others. stopNativeOutboxItems does all of that.
 */
export function voidNativeOutboxItems(
	target: unknown,
	tx: SqlTransaction,
	scope: WorkScope,
	selector: OutboxVoidSelector,
	reason: NativeOutboxVoidReason,
): OutboxVoidPage {
	return whole(target, scope, () => {
		assertReason(reason);
		assertNativeOutboxScope(target, tx, scope);
		const [condition, value] = openItems(selector),
			rows = tx.all<{ id: unknown }>(candidates(condition), [value]);
		let voided = 0;
		for (const row of rows.slice(0, OUTBOX_VOID_PAGE_SIZE))
			if (voidNativeOutboxTarget(target, tx, scope, id(row.id), reason)) voided++;
		return Object.freeze({ voided, more: rows.length > OUTBOX_VOID_PAGE_SIZE });
	});
}
/** The ids of the same items, page by page and read in a write of its own. Each is only a hint. */
export function readNativeOutboxOpenPage(
	target: unknown,
	selector: OutboxVoidSelector,
	after: string | null = null,
): ExpiryCandidatePage {
	try {
		const [condition, value] = openItems(selector);
		return readOutboxCandidatePage(target, after, condition, [value]);
	} catch {
		throw new ProposalError();
	}
}
/**
 * Stops every open item that the selector finds, page by page in writes of its own, and one by one
 * once a page was refused. A damaged item can't protect the others and is only counted. Any other
 * refusal is thrown on, with what was stopped before it; the next call goes on from there.
 */
export function stopNativeOutboxItems(
	target: unknown,
	selector: OutboxVoidSelector,
	reason: NativeOutboxVoidReason,
): OutboxStop {
	let voided = 0,
		damaged = 0;
	try {
		for (let more = true; more; ) {
			const page = writeNativeOutboxTarget(target, (tx, scope) =>
				voidNativeOutboxItems(target, tx, scope, selector, reason),
			);
			voided += page.voided;
			more = page.more;
		}
		return Object.freeze({ voided, damaged });
	} catch {
		// Each item that is still open now says for itself what is wrong.
	}
	for (let after: string | null = null; ; ) {
		const { ids, nextCursor } = readNativeOutboxOpenPage(target, selector, after);
		for (const outboxId of ids)
			try {
				if (
					writeNativeOutboxTarget(target, (tx, scope) =>
						voidNativeOutboxItem(target, tx, scope, outboxId, reason),
					)
				)
					voided++;
			} catch (error) {
				if (
					!writeNativeOutboxTarget(target, (tx, scope) =>
						isNativeOutboxItemDamaged(target, tx, scope, outboxId),
					)
				)
					throw error;
				damaged++;
			}
		if (nextCursor === null) return Object.freeze({ voided, damaged });
		after = nextCursor;
	}
}
