import { integer } from "../jobs/values.ts";
import {
	type ExpiryCandidatePage,
	readOutboxCandidatePage,
} from "./scheduler-expiry-candidates.ts";
import { SchedulerError } from "./scheduler-ports.ts";

// A damaged item that can't say when it ends is a candidate too: only its own expiry then refuses.
const OVERDUE = `state='PENDING_APPROVAL' AND CASE
 WHEN NOT json_valid(payload) THEN 1
 WHEN json_type(payload,'$.expiresAt') IS NOT 'integer' THEN 1
 ELSE json_extract(payload,'$.expiresAt')<=? END`;

/**
 * Proposals that nobody approved in time by the caller's clock, page by page like the missed sends.
 * An id is only a hint: expireNativeOutboxPending checks its item again, by the target's own clock.
 * The same pass can look for others that end now: `others` is fixed SQL of another module.
 */
export function readPendingExpiryPage(
	target: unknown,
	now: number,
	after: string | null = null,
	others = "0",
): ExpiryCandidatePage {
	let wall: number;
	try {
		wall = integer(now);
	} catch {
		throw new SchedulerError("INVALID_INPUT");
	}
	return readOutboxCandidatePage(target, after, `((${OVERDUE}) OR (${others}))`, [wall]);
}
