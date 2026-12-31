import { ApiClientError } from "@draftyak/client";
import type { Conversation } from "@draftyak/protocol/entities/conversation";
import type { Message } from "@draftyak/protocol/entities/message";
import { MessageBody, MessagePage } from "@draftyak/protocol/inbox-api";
import {
	createNewestPages,
	type NewestPage,
	type OlderPages,
	type PagesRefresh,
} from "../platform/newest-pages.ts";
import { createSnapshotStore, deepFreeze } from "../platform/snapshot-store.ts";

interface CallOptions {
	readonly signal?: AbortSignal;
}

export interface ConversationClient {
	pageMessages(
		conversationId: string,
		before?: string | null,
		options?: CallOptions,
	): Promise<MessagePage>;
	getMessageBody(messageId: string, options?: CallOptions): Promise<MessageBody>;
}

export type MessageBodyState =
	| { readonly status: "loading" | "error" | "missing"; readonly messageId: string }
	/** Also a withheld or shortened body: the answer says which. */
	| { readonly status: "ready"; readonly messageId: string; readonly message: MessageBody };

export type ConversationSnapshot =
	| { readonly status: "none" | "closed"; readonly conversation: null }
	| { readonly status: "loading" | "error" | "missing"; readonly conversation: Conversation }
	| {
			readonly status: "ready";
			readonly conversation: Conversation;
			/** Oldest first. */
			readonly messages: readonly Message[];
			readonly older: OlderPages;
			readonly refresh: PagesRefresh;
			readonly selectedMessageId: string | null;
			readonly body: MessageBodyState | null;
	  };

export interface ConversationController {
	readonly getSnapshot: () => ConversationSnapshot;
	readonly subscribe: (listener: () => void) => () => void;
	/** Opens the newest message, or the given one, for which it reads older pages if it has to. */
	readonly open: (conversation: Conversation | null, messageId?: string) => void;
	readonly selectMessage: (messageId: string) => void;
	readonly loadOlder: () => void;
	readonly retry: () => void;
	readonly retryBody: () => void;
	readonly refetch: (signal: AbortSignal) => Promise<void>;
	readonly close: () => Promise<void>;
}

interface BodyRequest {
	readonly messageId: string;
	readonly abort: AbortController;
	readonly settled: Promise<void>;
}

const NONE: ConversationSnapshot = Object.freeze({ status: "none", conversation: null });
const CLOSED: ConversationSnapshot = Object.freeze({ status: "closed", conversation: null });

/** One open conversation with its messages, and the body of the selected message. */
export function createConversationController(client: ConversationClient): ConversationController {
	const store = createSnapshotStore(NONE);
	const pages = createNewestPages<Message>({
		read,
		at: (message) => message.sentAt,
		onChange: messagesChanged,
	});
	/** Complete bodies of the open conversation. */
	const bodies = new Map<string, MessageBody>();
	let conversation: Conversation | null = null;
	/** Nothing was shown yet, so a message opens by itself: the wanted one, or else the newest. */
	let fresh = true;
	let wanted: string | undefined;
	let body: MessageBodyState | null = null;
	let active: BodyRequest | undefined;
	let closing: Promise<void> | undefined;
	let newestFirst: readonly Message[] = [];
	let oldestFirst: readonly Message[] = [];

	async function read(
		conversationId: string,
		before: string | null,
		signal: AbortSignal,
	): Promise<NewestPage<Message>> {
		const page = MessagePage.parse(await client.pageMessages(conversationId, before, { signal }));
		if (
			page.conversationId !== conversationId ||
			page.messages.some((message) => message.accountId !== conversation?.accountId)
		)
			throw new Error("Messages unavailable");
		return { rows: deepFreeze(page.messages), nextBefore: page.nextBefore };
	}

	function snapshot(): ConversationSnapshot {
		const state = pages.getState();
		if (conversation === null || state.status === "idle") return NONE;
		if (state.status !== "ready") return Object.freeze({ status: state.status, conversation });
		if (state.rows !== newestFirst || state.rows.length === 0) {
			newestFirst = state.rows;
			oldestFirst = Object.freeze(state.rows.toReversed());
		}
		return Object.freeze({
			status: "ready",
			conversation,
			messages: oldestFirst,
			older: state.older,
			refresh: state.refresh,
			selectedMessageId: body?.messageId ?? null,
			body,
		});
	}

	function messagesChanged(): void {
		const state = pages.getState();
		if (state.status === "ready") {
			const [newest] = state.rows;
			if (fresh && newest !== undefined) {
				const reached = wanted === undefined || state.rows.some((message) => message.id === wanted);
				if (reached || state.older === "none" || state.older === "failed") {
					fresh = false;
					choose(reached && wanted !== undefined ? wanted : newest.id);
				} else if (state.older === "idle") {
					// This comes back here for each state of the older page.
					pages.loadOlder();
					return;
				}
			} else if (!state.rows.some((message) => message.id === body?.messageId)) choose(null);
		} else if (state.status !== "loading") forget();
		store.publish(snapshot());
	}

	function forget(): void {
		bodies.clear();
		newestFirst = [];
		oldestFirst = [];
		fresh = true;
		choose(null);
	}

	function choose(messageId: string | null): void {
		const kept = messageId === null ? undefined : bodies.get(messageId);
		if (messageId === null) body = null;
		else if (kept === undefined) body = Object.freeze({ status: "loading", messageId });
		else body = Object.freeze({ status: "ready", messageId, message: kept });
		if (active !== undefined && (body?.status !== "loading" || active.messageId !== messageId))
			active.abort.abort();
		requestBody();
	}

	/** One request at a time. The latest choice starts as soon as the canceled one has settled. */
	function requestBody(): void {
		if (closing !== undefined || active !== undefined || body?.status !== "loading") return;
		const { messageId } = body;
		const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
		const request: BodyRequest = { messageId, abort: new AbortController(), settled };
		active = request;
		void readBody(messageId, request.abort.signal).then((next) => {
			active = undefined;
			settle();
			if (closing !== undefined) return;
			if (!request.abort.signal.aborted && body?.messageId === messageId) {
				if (next.status === "ready" && next.message.bodyRefusal === null)
					bodies.set(messageId, next.message);
				body = Object.freeze(next);
				store.publish(snapshot());
			} else requestBody();
		});
	}

	async function readBody(messageId: string, signal: AbortSignal): Promise<MessageBodyState> {
		try {
			const message = MessageBody.parse(await client.getMessageBody(messageId, { signal }));
			if (
				message.messageId !== messageId ||
				message.conversationId !== conversation?.id ||
				message.accountId !== conversation.accountId
			)
				return { status: "error", messageId };
			return { status: "ready", messageId, message: deepFreeze(message) };
		} catch (reason) {
			const missing = reason instanceof ApiClientError && reason.code === "NOT_FOUND";
			return { status: missing ? "missing" : "error", messageId };
		}
	}

	function open(next: Conversation | null, messageId?: string): void {
		if (closing !== undefined) return;
		if (next?.id === conversation?.id) {
			if (messageId === undefined) return;
			wanted = messageId;
			fresh = true;
			messagesChanged();
			return;
		}
		conversation = next;
		wanted = messageId;
		forget();
		pages.open(next?.id ?? null);
	}

	function selectMessage(messageId: string): void {
		const state = pages.getState();
		if (
			closing !== undefined ||
			state.status !== "ready" ||
			body?.messageId === messageId ||
			!state.rows.some((message) => message.id === messageId)
		)
			return;
		fresh = false;
		choose(messageId);
		store.publish(snapshot());
	}

	function retryBody(): void {
		if (closing !== undefined || (body?.status !== "error" && body?.status !== "missing")) return;
		choose(body.messageId);
		store.publish(snapshot());
	}

	async function refetch(signal: AbortSignal): Promise<void> {
		await pages.refetch(signal);
		retryBody();
	}

	function close(): Promise<void> {
		if (closing !== undefined) return closing;
		const { promise, resolve } = Promise.withResolvers<void>();
		closing = promise;
		const open = [pages.close(), active?.settled];
		conversation = null;
		forget();
		store.end(CLOSED);
		void Promise.all(open).then(() => resolve());
		return closing;
	}

	return Object.freeze({
		getSnapshot: store.getSnapshot,
		subscribe: store.subscribe,
		open,
		selectMessage,
		loadOlder: pages.loadOlder,
		retry: pages.retry,
		retryBody,
		refetch,
		close,
	});
}
