import type { Draft } from "@draftyak/protocol/entities/draft";
import type { OutboxItem } from "@draftyak/protocol/entities/outbox";
import { DraftSendRequest, DraftSendResult, type SendRefusal } from "@draftyak/protocol/inbox-api";
import {
	changedNothing,
	type DraftController,
	frozen,
	type ReadyDraft,
	type SendAnswer,
} from "./draft-controller.ts";
import { locksDraft } from "./draft-lock.ts";

/** The call of the typed client that asks for a send. It approves nothing. */
export interface SendRequestsClient {
	requestDraftSend(
		draftId: string,
		value: DraftSendRequest,
		options?: { readonly signal?: AbortSignal },
	): Promise<DraftSendResult>;
}

/** What became of the last request for a draft, or of a send that the page knew. */
export type SendRequest =
	| ({ readonly request: DraftSendRequest } & (
			| { readonly status: "asking" | "lost" }
			/** The hub names no time for a send that waits, so its request is kept with its id. */
			| { readonly status: "waiting"; readonly itemId: string }
			| { readonly status: "conflict"; readonly rev: number }
			/** The reason is null when it isn't one that this page knows. */
			| { readonly status: "refused"; readonly reason: SendRefusal | null }
	  ))
	/** The send is over. The revision is the one on the screen when that became known. */
	| { readonly status: "over"; readonly rev: number };

/** Why no send can be asked for at the moment. */
export type SendBlock =
	| "ended"
	| "waiting"
	| "locked"
	| "asking"
	| "lost"
	| "saving"
	| "discarding"
	| "undecided"
	| "unsaved";

export interface SendRequests {
	readonly subscribe: (notify: () => void) => () => void;
	readonly get: (draftId: string) => SendRequest | undefined;
	/** Asks once for a send of the shown revision. */
	ask(draftId: string, request: DraftSendRequest): Promise<void>;
	/** Repeats the very same request, which the hub answers with the same send. */
	tryAgain(draftId: string): Promise<void>;
	close(): Promise<void>;
}

export function sendBlock(
	{ draft, waiting, locks, save, discard, superseded, changed }: ReadyDraft,
	last: SendRequest | undefined,
): SendBlock | null {
	if (draft.state !== "open") return "ended";
	if (locks.length > 0 || save === "locked") return "locked";
	if (waiting !== null) return "waiting";
	if (last?.status === "asking" || last?.status === "lost") return last.status;
	if (save === "saving" || save === "checking" || save === "unknown") return "saving";
	if (discard === "discarding" || discard === "checking" || discard === "unknown")
		return "discarding";
	if (superseded) return "undecided";
	return changed ? "unsaved" : null;
}

export function isOver(item: OutboxItem): boolean {
	return item.state !== "PENDING_APPROVAL" && !locksDraft(item);
}

function answers(result: SendAnswer, draft: Draft, { expectedRev }: DraftSendRequest): boolean {
	if (result.kind === "waiting") {
		const { item } = result;
		return (
			item.draftId === draft.id && item.accountId === draft.accountId && item.rev === expectedRev
		);
	}
	const { id, accountId, conversationId } = result.current.draft;
	return (
		id === draft.id && accountId === draft.accountId && conversationId === draft.conversationId
	);
}

/** Asks the hub to make a send of a saved draft wait for the owner's approval. */
export function createSendRequests(
	client: SendRequestsClient,
	drafts: DraftController,
): SendRequests {
	const last = new Map<string, SendRequest>();
	/** The sends that a draft showed when its last request was made or refused. */
	const known = new Map<string, readonly OutboxItem[]>();
	/** The send of a draft that waited or went out when the page last looked. */
	const followed = new Map<string, string>();
	/** The drafts with a request that got no answer. It can have made a send that only a reading shows. */
	const unclear = new Set<string>();
	const subscriptions = new Set<{ readonly notify: () => void }>();
	const open = new Set<Promise<void>>();
	const abort = new AbortController();
	let closing: Promise<void> | undefined;

	function put(draftId: string, next: SendRequest | undefined): void {
		if (next === undefined) last.delete(draftId);
		else last.set(draftId, Object.freeze(next));
		for (const subscription of [...subscriptions]) {
			if (!subscriptions.has(subscription)) continue;
			try {
				subscription.notify();
			} catch {
				// A subscriber can't stop a request or its answer.
			}
		}
	}

	function shown(draftId: string): ReadyDraft | undefined {
		const snapshot = drafts.getSnapshot();
		return snapshot.status === "ready" && snapshot.draft.id === draftId ? snapshot : undefined;
	}

	/** The answer, null for a refusal without a known reason, undefined when nobody knows. */
	async function call(
		draft: Draft,
		request: DraftSendRequest,
	): Promise<DraftSendResult | null | undefined> {
		try {
			const value: unknown = await client.requestDraftSend(draft.id, request, {
				signal: abort.signal,
			});
			const { success, data } = DraftSendResult.safeParse(value);
			if (success && (data.kind === "refused" || answers(data, draft, request)))
				return frozen(data);
			// A newer hub may know a reason that this page doesn't.
			return (value as { readonly kind?: unknown } | null)?.kind === "refused" ? null : undefined;
		} catch (error) {
			return changedNothing(error) ? null : undefined;
		}
	}

	/** Every reading brings a list of locks of its own. One since the press can know more than the answer. */
	function overtaken(draftId: string, itemId: string, before: ReadyDraft["locks"]): boolean {
		const draft = shown(draftId);
		return draft !== undefined && draft.locks !== before && draft.waiting?.id !== itemId;
	}

	async function send({ draft, locks }: ReadyDraft, request: DraftSendRequest): Promise<void> {
		put(draft.id, { request, status: "asking" });
		const answer = call(draft, request);
		const ended = answer.then(() => {});
		open.add(ended);
		const result = await answer;
		open.delete(ended);
		if (closing !== undefined) return;
		if (result === undefined) {
			unclear.add(draft.id);
			put(draft.id, { request, status: "lost" });
			// What became of the request can be on the screen already.
			return follow();
		}
		if (result === null || result.kind === "refused") {
			const reason = result === null ? null : result.reason;
			const now = shown(draft.id);
			known.set(draft.id, now?.sends ?? []);
			put(draft.id, { request, status: "refused", reason });
			// The draft has another send, or something about it isn't as shown here.
			if (now !== undefined && (reason === null || reason === "DRAFT_LOCKED")) drafts.retry();
			return;
		}
		if (result.kind === "waiting") {
			const itemId = result.item.id;
			const reread =
				(unclear.delete(draft.id) || overtaken(draft.id, itemId, locks)) &&
				(await drafts.refetch(abort.signal).then(
					() => true,
					() => false,
				));
			if (closing !== undefined) return;
			if (!reread) drafts.takeSend(draft.id, result);
			put(draft.id, { request, status: "waiting", itemId });
			// Its end can be on the screen already.
			followed.set(draft.id, itemId);
			return follow();
		}
		drafts.takeSend(draft.id, result);
		// A reading may have shown an even newer revision than the answer names.
		const rev = shown(draft.id)?.revision.rev ?? result.current.revision.rev;
		put(draft.id, { request, status: "conflict", rev });
	}

	async function ask(draftId: string, value: DraftSendRequest): Promise<void> {
		const draft = shown(draftId);
		const { success, data } = DraftSendRequest.safeParse(value);
		if (
			closing === undefined &&
			draft !== undefined &&
			success &&
			data.expectedRev === draft.revision.rev &&
			sendBlock(draft, last.get(draftId)) === null
		) {
			known.set(draftId, draft.sends);
			followed.delete(draftId);
			await send(draft, frozen(data));
		}
	}

	async function tryAgain(draftId: string): Promise<void> {
		const draft = shown(draftId);
		const lost = last.get(draftId);
		if (
			closing === undefined &&
			draft !== undefined &&
			lost?.status === "lost" &&
			sendBlock(draft, lost) === "lost"
		)
			await send(draft, lost.request);
	}

	/** A send of the owner's that wasn't there before the lost request can only come from that one. */
	function cameFrom({ expectedRev }: DraftSendRequest, item: OutboxItem): boolean {
		const { id, rev, draftId, proposedBy } = item;
		return (
			rev === expectedRev &&
			proposedBy.kind === "owner" &&
			!known.get(draftId)?.some((before) => before.id === id)
		);
	}

	/** Each reading can show how a send ended, or that a message about a request isn't true any more. */
	function follow(): void {
		const snapshot = drafts.getSnapshot();
		if (snapshot.status !== "ready") return;
		const { draft, revision, waiting, locks, sends } = snapshot;
		const live = locks[0] ?? waiting;
		if (live !== null) followed.set(draft.id, live.id);
		const before = last.get(draft.id);
		// The answer to an open request comes first, and then this looks again.
		if (before?.status === "asking") return;
		const lost = before?.status === "lost" ? before.request : undefined;
		const over =
			live === null &&
			sends.some(
				(item) =>
					isOver(item) &&
					(item.id === followed.get(draft.id) || (lost !== undefined && cameFrom(lost, item))),
			);
		if (over) {
			followed.delete(draft.id);
			put(draft.id, { status: "over", rev: revision.rev });
		} else if (lost !== undefined) {
			if (sendBlock(snapshot, before) !== "lost" || revision.rev !== lost.expectedRev)
				put(draft.id, undefined);
		} else if (
			before?.status === "refused" &&
			before.reason === "DRAFT_LOCKED" &&
			live === null &&
			sends !== known.get(draft.id)
		)
			put(draft.id, undefined);
	}

	const leaveDrafts = drafts.subscribe(follow);

	function subscribe(notify: () => void): () => void {
		if (closing !== undefined || typeof notify !== "function") return () => {};
		const subscription = { notify };
		subscriptions.add(subscription);
		return () => {
			subscriptions.delete(subscription);
		};
	}

	function close(): Promise<void> {
		if (closing !== undefined) return closing;
		closing = Promise.all([...open]).then(() => {});
		leaveDrafts();
		abort.abort();
		for (const kept of [last, known, followed, unclear]) kept.clear();
		subscriptions.clear();
		return closing;
	}

	return Object.freeze({
		subscribe,
		get: (draftId: string): SendRequest | undefined => last.get(draftId),
		ask,
		tryAgain,
		close,
	});
}
