import {
	DRAFT_REQUEST_BYTES,
	DRAFT_RESPONSE_BYTES,
	INBOX_RESPONSE_BYTES,
} from "@draftyak/protocol/inbox-api";

export const DRAFTS_PATH = "/api/v1/drafts";
export const OUTBOX_PATH = "/api/v1/outbox";

const NAMESPACE = /^\/api\/v1\/(?:drafts|outbox)(?:[/?]|$)/;
const SAVE = /^\/api\/v1\/drafts\/[^/?#]{26}\/revisions$/;

export function isDraftApiPath(path: string): boolean {
	return NAMESPACE.test(path);
}

/** The one request with a body: its UTF-8 limit, or zero for every other request. */
export function draftRequestBytes(method: string, path: string): number {
	return method === "POST" && SAVE.test(path) ? DRAFT_REQUEST_BYTES : 0;
}

export function draftResponseBytes(path: string): number {
	return path.startsWith(DRAFTS_PATH) ? DRAFT_RESPONSE_BYTES : INBOX_RESPONSE_BYTES;
}
