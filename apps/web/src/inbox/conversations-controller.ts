import type { Conversation } from "@draftyak/protocol/entities/conversation";
import { ConversationPage } from "@draftyak/protocol/inbox-api";
import {
	createNewestPages,
	type NewestPage,
	type OlderPages,
	type PagesRefresh,
} from "../platform/newest-pages.ts";
import { createSnapshotStore, deepFreeze } from "../platform/snapshot-store.ts";

export interface ConversationsClient {
	pageConversations(
		accountId: string,
		before?: string | null,
		options?: { readonly signal?: AbortSignal },
	): Promise<ConversationPage>;
}

export type ConversationsSnapshot =
	| { readonly status: "idle" | "closed"; readonly accountId: null }
	| { readonly status: "loading" | "error"; readonly accountId: string }
	| {
			readonly status: "ready";
			readonly accountId: string;
			/** Newest first. */
			readonly conversations: readonly Conversation[];
			readonly older: OlderPages;
			readonly refresh: PagesRefresh;
	  };

export interface ConversationsController {
	readonly getSnapshot: () => ConversationsSnapshot;
	readonly subscribe: (listener: () => void) => () => void;
	readonly selectAccount: (accountId: string | null) => void;
	readonly loadOlder: () => void;
	readonly retry: () => void;
	readonly refetch: (signal: AbortSignal) => Promise<void>;
	readonly close: () => Promise<void>;
}

const IDLE: ConversationsSnapshot = Object.freeze({ status: "idle", accountId: null });
const CLOSED: ConversationsSnapshot = Object.freeze({ status: "closed", accountId: null });

/** The selected account's conversations. The caller owns the client and the choice of account. */
export function createConversationsController(
	client: ConversationsClient,
): ConversationsController {
	const store = createSnapshotStore(IDLE);
	const pages = createNewestPages<Conversation>({
		read,
		at: (conversation) => conversation.lastMessageAt ?? -1,
		onChange: () => store.publish(snapshot()),
	});

	async function read(
		accountId: string,
		before: string | null,
		signal: AbortSignal,
	): Promise<NewestPage<Conversation>> {
		const answer = await client.pageConversations(accountId, before, { signal });
		const page = ConversationPage.parse(answer);
		if (page.accountId !== accountId) throw new Error("Conversations unavailable");
		return { rows: deepFreeze(page.conversations), nextBefore: page.nextBefore };
	}

	function snapshot(): ConversationsSnapshot {
		const state = pages.getState();
		switch (state.status) {
			case "idle":
				return IDLE;
			case "loading":
			case "error":
				return Object.freeze({ status: state.status, accountId: state.key });
			// The hub keeps nothing for this account, or not anymore.
			case "missing":
				return Object.freeze({
					status: "ready",
					accountId: state.key,
					conversations: Object.freeze([]),
					older: "none",
					refresh: "idle",
				});
			case "ready":
				return Object.freeze({
					status: "ready",
					accountId: state.key,
					conversations: state.rows,
					older: state.older,
					refresh: state.refresh,
				});
		}
	}

	return Object.freeze({
		getSnapshot: store.getSnapshot,
		subscribe: store.subscribe,
		selectAccount: pages.open,
		loadOlder: pages.loadOlder,
		retry: pages.retry,
		refetch: pages.refetch,
		close(): Promise<void> {
			const closing = pages.close();
			store.end(CLOSED);
			return closing;
		},
	});
}
