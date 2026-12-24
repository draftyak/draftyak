export const CONVERSATIONS_PATH = "/api/v1/conversations";
export const CONVERSATION_MESSAGES_PATH = "/api/v1/conversations/{conversationId}/messages";
export const MESSAGE_BODY_PATH = "/api/v1/messages/{messageId}/body";

const SERVED =
	/^\/api\/v1\/(?:conversations(?:\/[^/?]+\/messages)?|messages\/[^/?]+\/body)(?:\?|$)/;

/** The three paths above with any id and query; the rest below them is left to other routes. */
export function isMailPath(path: string): boolean {
	return SERVED.test(path);
}
