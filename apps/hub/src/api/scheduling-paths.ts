export const SCHEDULING_BASE = "/api/v1/scheduling/";
export const SCHEDULING_NOTICE_PATH = "/api/v1/scheduling/notice";
export const SCHEDULED_SENDS_PATH = "/api/v1/scheduling/outbox";
export const OUTBOX_CANCEL_PATH = "/api/v1/scheduling/outbox/{outboxId}/cancel";
/** UTF-8 response limits of these routes. */
export const SCHEDULING_MAX_BYTES = 4096;
export const SCHEDULED_PAGE_MAX_BYTES = 262_144;

const CANCEL = /^\/api\/v1\/scheduling\/outbox\/([^/?#]{26})\/cancel$/;

/** The id is request data; the caller still has to check it. */
export function cancelledOutboxId(path: string): string | undefined {
	return CANCEL.exec(path)?.[1];
}

/** The two changes without a body; HTTP clients announce an empty one on every POST and PUT. */
export function isBodylessSchedulingWrite(method: string, path: string): boolean {
	return (
		(method === "PUT" && path === SCHEDULING_NOTICE_PATH) ||
		(method === "POST" && cancelledOutboxId(path) !== undefined)
	);
}
