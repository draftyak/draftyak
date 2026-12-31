import { type NativeOutboxVoidReason, writeNativeOutboxTarget } from "./propose.ts";
import { ProposalError } from "./propose-errors.ts";
import {
	type OutboxVoidSelector,
	readNativeOutboxOpenPage,
	voidNativeOutboxItem,
	voidNativeOutboxItems,
} from "./void.ts";

/** Whichever way the plugin went off: no other reason points the owner at the plugin. */
const REASON: NativeOutboxVoidReason = "plugin_quarantined";

/** False as soon as a page is refused. */
function stopPages(target: unknown, selector: OutboxVoidSelector): boolean {
	for (;;) {
		try {
			const { voided, more } = writeNativeOutboxTarget(target, (tx, scope) =>
				voidNativeOutboxItems(target, tx, scope, selector, REASON),
			);
			if (!more) return true;
			if (voided === 0) return false;
		} catch {
			return false;
		}
	}
}
function stopEach(target: unknown, selector: OutboxVoidSelector): void {
	let after: string | null = null;
	do {
		const { ids, nextCursor } = readNativeOutboxOpenPage(target, selector, after);
		for (const id of ids)
			try {
				writeNativeOutboxTarget(target, (tx, scope) =>
					voidNativeOutboxItem(target, tx, scope, id, REASON),
				);
			} catch {
				/* It is still open, which the caller finds out. */
			}
		after = nextCursor;
	} while (after !== null);
}

/**
 * Stops every message that still waits in the accounts of a plugin that went off. One that can't be
 * stopped doesn't keep the others waiting, but as long as one is left this throws.
 */
export function stopNativePluginOutbox(target: unknown, pluginInstanceId: string): void {
	const selector = { pluginInstanceId };
	if (!stopPages(target, selector)) stopEach(target, selector);
	if (readNativeOutboxOpenPage(target, selector).ids.length > 0) throw new ProposalError();
}
