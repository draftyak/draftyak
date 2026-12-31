import {
	DRAFT_COMMAND_BYTES,
	DRAFT_REQUEST_BYTES,
	DRAFT_RESPONSE_BYTES,
	INBOX_RESPONSE_BYTES,
} from "@draftyak/protocol/inbox-api";

export const DRAFTS_PATH = "/api/v1/drafts";
export const OUTBOX_PATH = "/api/v1/outbox";
/** A revision number and one chosen time. */
export const SEND_REQUEST_BYTES = 1024;

const NAMESPACE = /^\/api\/v1\/(?:drafts|outbox)(?:[/?]|$)/;
const REPLIES = /^\/api\/v1\/messages\/[^/?]*\/drafts(?:[/?]|$)/;
const SAVE = /^\/api\/v1\/drafts\/[^/?#]{26}\/revisions$/;
const COMMAND = /^\/api\/v1\/(?:messages\/[^/?#]{26}\/drafts|drafts\/[^/?#]{26}\/discard)$/;
const SEND = /^\/api\/v1\/drafts\/[^/?#]{26}\/send-requests$/;

/** The drafts that answer a message. Everything else below a message isn't a draft's. */
export function isReplyDraftPath(path: string): boolean {
	return REPLIES.test(path);
}

export function isDraftApiPath(path: string): boolean {
	return NAMESPACE.test(path) || isReplyDraftPath(path);
}

/** The UTF-8 limit of a request with a body, or zero for a request that has none. */
export function draftRequestBytes(method: string, path: string): number {
	if (method !== "POST") return 0;
	if (SAVE.test(path)) return DRAFT_REQUEST_BYTES;
	if (SEND.test(path)) return SEND_REQUEST_BYTES;
	return COMMAND.test(path) ? DRAFT_COMMAND_BYTES : 0;
}

export function draftResponseBytes(path: string): number {
	return path.startsWith(OUTBOX_PATH) ? INBOX_RESPONSE_BYTES : DRAFT_RESPONSE_BYTES;
}
