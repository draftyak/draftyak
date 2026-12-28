export const CONVERSATIONS_PATH = "/api/v1/conversations";
export const CONVERSATION_MESSAGES_PATH = "/api/v1/conversations/{conversationId}/messages";
export const MESSAGE_BODY_PATH = "/api/v1/messages/{messageId}/body";
export const MAIL_SEARCH_PATH = "/api/v1/search";
/** Room for the longest query with every character escaped, an account and a cursor. */
export const MAIL_SEARCH_REQUEST_BYTES = 4096;

const SERVED =
	/^\/api\/v1\/(?:conversations(?:\/[^/?]+\/messages)?|messages\/[^/?]+\/body|search)(?:\?|$)/;

/** The four paths above with any id and query; the rest below them is left to other routes. */
export function isMailPath(path: string): boolean {
	return SERVED.test(path);
}

/** The UTF-8 limit of a request with a body, or zero for a request that has none. */
export function mailRequestBytes(method: string, path: string): number {
	return method === "POST" && path === MAIL_SEARCH_PATH ? MAIL_SEARCH_REQUEST_BYTES : 0;
}
