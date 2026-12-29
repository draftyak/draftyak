import type { ApiClient } from "@draftyak/client";
import type { Conversation } from "@draftyak/protocol/entities/conversation";
import { ConversationPage } from "@draftyak/protocol/inbox-api";

const MAX_PAGES = 40;

/** The conversation that a draft answers. Null when it answers none, or an older one than are read. */
export async function findConversation(
	client: Pick<ApiClient, "getCurrentDraft" | "pageConversations">,
	draftId: string,
	signal: AbortSignal,
): Promise<Conversation | null> {
	const { draft } = await client.getCurrentDraft(draftId, { signal });
	if (draft.conversationId === null) return null;
	let before: string | null = null;
	for (let count = 0; count < MAX_PAGES; count += 1) {
		const page: ConversationPage = ConversationPage.parse(
			await client.pageConversations(draft.accountId, before, { signal }),
		);
		const found = page.conversations.find(({ id }) => id === draft.conversationId);
		if (found !== undefined) return found;
		if (page.nextBefore === null || page.nextBefore === before) return null;
		before = page.nextBefore;
	}
	return null;
}
