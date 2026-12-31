import type { Clock } from "../kernel/clock.ts";
import {
	type NativeOutboxDueItem,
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
import type { AccountModes } from "./scheduler-ports.ts";
import type { AccountModeView, PlanRow } from "./scheduler-rules.ts";
import type { DueItems, EndItem, ExpirySweep, OutboxTickOptions } from "./tick.ts";
import { voidNativeOutboxItem } from "./void.ts";
import { endGroundlessItem, GROUNDLESS } from "./void-triggers.ts";

/**
 * The hub's own outbox, as the scheduler's tick reads it and ends its items. A channel can know of
 * more that keeps an active account from sending. If it can't tell, the account's items are held.
 */
export function nativeTickPorts(
	target: unknown,
	clock: Clock,
	modes: Readonly<Partial<Record<PlanRow["kind"], AccountModes>>> = {},
): Pick<OutboxTickOptions, "items" | "pending" | "missed" | "end"> {
	function modeOf({ accountId, accountMode, preclaim }: NativeOutboxDueItem): AccountModeView {
		if (accountMode !== "full") return accountMode;
		try {
			const port = modes[preclaim.kind];
			if (port === undefined) return "full";
			const mode = port.mode(accountId);
			return mode === "full" || mode === "read_only" ? mode : "unavailable";
		} catch {
			return "unavailable";
		}
	}
	const items: DueItems = {
		accounts: () => readNativeOutboxDueAccounts(target),
		page(accountId, until, after) {
			const page = readNativeOutboxDuePage(target, accountId, until, after),
				[first] = page.items;
			if (!first) return page;
			// All of them belong to this one account.
			const accountMode = modeOf(first);
			return { ...page, items: page.items.map((item) => ({ ...item, accountMode })) };
		},
		item(outboxId) {
			const item = readNativeOutboxDueItem(target, outboxId);
			return item && { ...item, accountMode: modeOf(item) };
		},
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
