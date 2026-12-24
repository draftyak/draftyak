export const CONVERSATIONS_PATH = "/api/v1/conversations";
export const CONVERSATION_MESSAGES_PATH = "/api/v1/conversations/{conversationId}/messages";
export const MESSAGE_BODY_PATH = "/api/v1/messages/{messageId}/body";

const ROOTS = /^\/api\/v1\/(?:conversations|messages)(?:[/?]|$)/;

/** Both roots belong to the mail reads, whatever follows them. */
export function isMailPath(path: string): boolean {
	return ROOTS.test(path);
}
