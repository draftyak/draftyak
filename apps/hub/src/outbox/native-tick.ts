import type { Clock } from "../kernel/clock.ts";
import {
	readNativeOutboxDueAccounts,
	readNativeOutboxDueItem,
	readNativeOutboxDuePage,
	readNativeOutboxNextDue,
} from "./due-items.ts";
import { readPendingExpiryPage } from "./pending-expiry.ts";
import {
	expireNativeOutboxMissed,
	expireNativeOutboxPending,
	writeNativeOutboxTarget,
} from "./propose.ts";
import { readExpiryCandidatePage } from "./scheduler-expiry-candidates.ts";
import type { DueItems, EndItem, ExpirySweep, OutboxTickOptions } from "./tick.ts";
import { voidNativeOutboxItem } from "./void.ts";
import { endGroundlessItem, GROUNDLESS } from "./void-triggers.ts";

/** The hub's own outbox, as the scheduler's tick reads it and ends its items. */
export function nativeTickPorts(
	target: unknown,
	clock: Clock,
): Pick<OutboxTickOptions, "items" | "pending" | "missed" | "end"> {
	const items: DueItems = {
		accounts: () => readNativeOutboxDueAccounts(target),
		page: (accountId, until, after) => readNativeOutboxDuePage(target, accountId, until, after),
		item: (outboxId) => readNativeOutboxDueItem(target, outboxId),
		nextDue: (after) => readNativeOutboxNextDue(target, after),
	};
	const pending: ExpirySweep = {
		page: (after) => readPendingExpiryPage(target, clock.wallMs(), after, GROUNDLESS),
		expire: (outboxId) =>
			expireNativeOutboxPending(target, outboxId) || endGroundlessItem(target, outboxId),
	};
	const missed: ExpirySweep = {
		page: (after) => readExpiryCandidatePage(target, after),
		expire: (outboxId) => expireNativeOutboxMissed(target, outboxId),
	};
	const end: EndItem = ({ outboxId }, reason) =>
		// A read-only account cancels its items. If only its channel says so, they end with a reason.
		(reason === "policy" && endGroundlessItem(target, outboxId)) ||
		writeNativeOutboxTarget(target, (tx, scope) =>
			voidNativeOutboxItem(target, tx, scope, outboxId, reason),
		);
	return Object.freeze({
		items: Object.freeze(items),
		pending: Object.freeze(pending),
		missed: Object.freeze(missed),
		end,
	});
}
