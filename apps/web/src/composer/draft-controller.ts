import { ApiClientError, type ApiClientErrorCode } from "@draftyak/client";
import { CurrentDraft } from "@draftyak/protocol/draft-read";
import { type Draft, DraftContent, type DraftRevision } from "@draftyak/protocol/entities/draft";
import type { OutboxItem } from "@draftyak/protocol/entities/outbox";
import {
	ConversationDrafts,
	DRAFT_HISTORY_ITEMS,
	type DraftDiscardRequest,
	DraftDiscardResult,
	DraftRevisionPage,
	type DraftSaveRequest,
	DraftSaveResult,
	type DraftSendResult,
	OutboxPage,
} from "@draftyak/protocol/inbox-api";
import type { DraftBodyEditIntent } from "./DraftComposer.tsx";
import { locksDraft } from "./draft-lock.ts";

interface CallOptions {
	readonly signal?: AbortSignal;
}

/** The calls of the typed client that a conversation's reply draft needs. */
export interface DraftsClient {
	listConversationDrafts(
		conversationId: string,
		options?: CallOptions,
	): Promise<ConversationDrafts>;
	getCurrentDraft(draftId: string, options?: CallOptions): Promise<CurrentDraft>;
	pageDraftRevisions(
		draftId: string,
		afterRev?: number | null,
		options?: CallOptions,
	): Promise<DraftRevisionPage>;
	saveDraftRevision(
		draftId: string,
		value: DraftSaveRequest,
		options?: CallOptions,
	): Promise<DraftSaveResult>;
	discardDraft(
		draftId: string,
		value: DraftDiscardRequest,
		options?: CallOptions,
	): Promise<DraftDiscardResult>;
	pageOutboxItems(
		accountId: string,
		before?: string | null,
		options?: CallOptions,
	): Promise<OutboxPage>;
}

/** The text in the editor: the current revision's, or the owner's own until it is saved. */
export interface DraftText {
	readonly body: string;
	/** The revision the text was written on. */
	readonly baseRev: number;
	/** A save or a discard is under way or its outcome isn't known yet, so no save may start. */
	readonly saving: boolean;
}

/** One draft's text. It changes with every key, so it is kept out of the snapshot. */
export interface DraftEditor {
	readonly subscribe: (notify: () => void) => () => void;
	readonly getSnapshot: () => DraftText;
	readonly type: (body: string) => void;
	/** To be called once a field shows the text. What it returns is called when the field goes. */
	readonly mount: () => () => void;
}

type SaveOutcome = "idle" | "saved" | "conflict" | "locked" | "refused" | "failed";
/** waiting and locked: a send holds the draft, one that waits for approval or an approved one. */
type DiscardOutcome =
	| "idle"
	| "discarded"
	| "conflict"
	| "waiting"
	| "locked"
	| "refused"
	| "failed";

export interface ReadyDraft {
	readonly status: "ready";
	readonly draft: Draft;
	readonly revision: DraftRevision;
	/** The older revisions loaded so far, newest first and without a gap to the current one. */
	readonly history: readonly DraftRevision[];
	readonly older: "none" | "available" | "loading" | "failed";
	/** The live send proposals, which lock the draft. */
	readonly locks: readonly OutboxItem[];
	/** The send of this very revision that waits for the owner's approval. */
	readonly waiting: OutboxItem | null;
	/** All sends of the draft that the last reading found, newest first, also those that are over. */
	readonly sends: readonly OutboxItem[];
	/** After a failure it stays failed or retrying until a reading succeeds. */
	readonly refresh: "idle" | "pending" | "failed" | "retrying";
	/** checking: no answer came and the draft is read back. unknown: that failed as well. */
	readonly save: SaveOutcome | "saving" | "checking" | "unknown";
	/** What became of the owner's wish to discard the draft, in the same way. */
	readonly discard: DiscardOutcome | "discarding" | "checking" | "unknown";
	/** The editor holds text of the owner that isn't saved. */
	readonly changed: boolean;
	/** That text was written on an older revision than the current one. */
	readonly superseded: boolean;
	/** The conversation has another open draft that would be shown in place of this one. */
	readonly otherDraft: boolean;
	readonly editor: DraftEditor;
}

/** Text of the owner that isn't saved, with enough about its draft to show it without the draft. */
export interface UnsavedText {
	readonly draftId: string;
	readonly accountId: string;
	/** Null in a chat, which has none. */
	readonly subject: string | null;
	readonly body: string;
	/** The revision the text was written on. */
	readonly baseRev: number;
}

export type DraftSnapshot = {
	readonly accountId: string | null;
	readonly conversationId: string | null;
	/** Some draft has unsaved text, this one or one that was left without an answer. */
	readonly unsaved: boolean;
	/** Unsaved text that no field shows, for example since its account went away. */
	readonly left: readonly UnsavedText[];
	/** The field on the screen holds unsaved text, so every way out has to ask. */
	readonly mustAsk: boolean;
	/** Someone wants to leave the draft, and the owner has to say what happens to the text. */
	readonly asking: boolean;
} & ({ readonly status: "none" | "loading" | "error" | "closed" } | ReadyDraft);

export interface DraftController {
	getSnapshot(): DraftSnapshot;
	subscribe(notify: () => void): () => void;
	/** Every text that isn't saved, also the one that a field shows. */
	unsavedTexts(): readonly UnsavedText[];
	/** Shows this conversation's draft. Unsaved text of another draft stays with that draft. */
	open(accountId: string | null, conversationId: string | null): void;
	refetch(signal: AbortSignal): Promise<void>;
	retry(): void;
	loadOlder(): void;
	openOtherDraft(): Promise<void>;
	save(intent: DraftBodyEditIntent): Promise<void>;
	/** Saves the unchanged text once more, which shows warnings that came up since. */
	saveAgain(): Promise<void>;
	/** Takes over what the hub answered to a request for a send of this draft. */
	takeSend(draftId: string, answer: SendAnswer): void;
	/** Saves the owner's text on top of the newer revision. */
	keepMine(): Promise<void>;
	/** Drops the owner's text and shows the newer revision. */
	takeNewer(): void;
	/** Discards the draft with its unsaved text, unless it has a newer revision than this one. */
	discard(draftId: string, expectedRev: number): Promise<void>;
	/** False when the owner wants to stay with the text on the screen. Ask before every way out. */
	confirmLeave(): Promise<boolean>;
	stay(): void;
	leave(): void;
	/** Drops a text of the left ones. The one on the screen has its own ways to do that. */
	dropLeft(draftId: string): void;
	close(): Promise<void>;
}

export type SendAnswer = Exclude<DraftSendResult, { readonly kind: "refused" }>;

/** Why the draft can't be discarded at the moment. */
export type DiscardBlock = "ended" | "discarding" | "saving" | "locked" | "waiting";

export function discardBlock({
	draft,
	save,
	discard,
	locks,
	waiting,
}: ReadyDraft): DiscardBlock | null {
	if (draft.state !== "open") return "ended";
	if (discard === "discarding" || discard === "checking" || discard === "unknown")
		return "discarding";
	if (save === "saving" || save === "checking" || save === "unknown") return "saving";
	if (locks.length > 0 || save === "locked" || discard === "locked") return "locked";
	return waiting !== null || discard === "waiting" ? "waiting" : null;
}

export class DraftRefreshError extends Error {
	readonly code = "DRAFT_REFRESH_FAILED";

	constructor() {
		super("Draft refresh failed");
		this.name = "DraftRefreshError";
	}
}

interface Scope {
	readonly accountId: string;
	readonly conversationId: string;
}

interface Found {
	readonly current: CurrentDraft;
	readonly locks: readonly OutboxItem[];
	readonly pending: readonly OutboxItem[];
	readonly sends: readonly OutboxItem[];
	readonly otherDraft: boolean;
}

interface Shown extends Found {
	readonly history: readonly DraftRevision[];
	readonly text: { value: DraftText; fields: number };
	readonly editor: DraftEditor;
}

interface Attempt {
	readonly request: DraftSaveRequest;
	/** The request ended without telling whether the hub saved the text. */
	lost: boolean;
}

interface Discard {
	readonly expectedRev: number;
	/** The unsaved text that the owner gave up. What is typed after that isn't given up. */
	readonly body: string | undefined;
	lost: boolean;
}

interface Reading {
	readonly abort: AbortController;
	done: Promise<boolean>;
}

const NOTHING_CHANGED: ReadonlySet<ApiClientErrorCode> = new Set([
	"INVALID_REQUEST",
	"FORBIDDEN",
	"NOT_FOUND",
	"CLIENT_INVALID_REQUEST",
]);

/** True when the hub has surely changed nothing. Every other failure leaves that open. */
export function changedNothing(error: unknown): boolean {
	return error instanceof ApiClientError && NOTHING_CHANGED.has(error.code);
}

export function frozen<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value)) frozen(child);
	}
	return value;
}

function same(left: object, right: object): boolean {
	const entries = Object.entries(right);
	return (
		Object.keys(left).length === entries.length &&
		entries.every(([key, value]) => Object.is(Reflect.get(left, key), value))
	);
}

function sameContent(left: DraftContent, right: DraftContent): boolean {
	return JSON.stringify(left) === JSON.stringify(right);
}

function cameFrom(request: DraftSaveRequest, { rev, author, content }: DraftRevision): boolean {
	return (
		rev > request.expectedRev && author.kind === "owner" && sameContent(content, request.content)
	);
}

function sameDraft(left: Draft, right: Draft): boolean {
	return (
		left.id === right.id &&
		left.accountId === right.accountId &&
		left.conversationId === right.conversationId
	);
}

/** What the hub holds now, after a discard that didn't go through or that nobody knows about. */
function afterDiscard(
	{ current: { draft, revision }, locks, pending }: Found,
	expectedRev: number,
): DiscardOutcome {
	if (draft.state === "discarded") return "discarded";
	if (locks.length > 0) return "locked";
	if (pending.length > 0) return "waiting";
	return draft.state === "sent" || revision.rev !== expectedRev ? "conflict" : "failed";
}

function oldestRev({ current, history }: Shown): number {
	return history.at(-1)?.rev ?? current.revision.rev;
}

/** The reply draft of the open conversation, the owner's unsaved text and its way to the hub. */
export function createDraftController(client: DraftsClient): DraftController {
	const subscriptions = new Set<{ readonly notify: () => void }>();
	const requests = new Set<Promise<void>>();
	const texts = new Map<string, UnsavedText>();
	const attempts = new Map<string, Attempt>();
	const discards = new Map<string, Discard>();
	const saves = new AbortController();
	let left: readonly UnsavedText[] = Object.freeze([]);
	let scope: Scope | undefined;
	let shown: Shown | undefined;
	let outcome: SaveOutcome = "idle";
	let discardOutcome: DiscardOutcome = "idle";
	let lastRead: "done" | "failed" | "missing" = "done";
	let reading: Reading | undefined;
	let paging: AbortController | undefined;
	let pagingFailed = false;
	let question: PromiseWithResolvers<boolean> | undefined;
	let changes = 0;
	let turns = 0;
	let closing: Promise<void> | undefined;
	let snapshot: DraftSnapshot = Object.freeze(describe());

	function describe(): DraftSnapshot {
		const common = {
			accountId: scope?.accountId ?? null,
			conversationId: scope?.conversationId ?? null,
			unsaved: texts.size > 0,
			left: leftTexts(),
			mustAsk: mustAsk(),
			asking: question !== undefined,
		};
		if (closing !== undefined) return { ...common, status: "closed" };
		if (shown === undefined) {
			if (lastRead === "done") return { ...common, status: "none" };
			return { ...common, status: reading === undefined ? "error" : "loading" };
		}
		const { current, history, locks, pending, sends, otherDraft, editor } = shown;
		const { draft, revision } = current;
		const typed = texts.get(draft.id);
		return {
			...common,
			status: "ready",
			draft,
			revision,
			history,
			older:
				oldestRev(shown) === 1
					? "none"
					: paging !== undefined
						? "loading"
						: pagingFailed
							? "failed"
							: "available",
			locks,
			waiting: pending.find(({ rev }) => rev === revision.rev) ?? null,
			sends,
			refresh: refreshState(),
			save: progress(attempts.get(draft.id), "saving", outcome),
			discard: progress(discards.get(draft.id), "discarding", discardOutcome),
			changed: typed !== undefined,
			superseded: typed !== undefined && typed.baseRev !== revision.rev,
			otherDraft,
			editor,
		};
	}

	/** A request that got no answer is read back, and then the hub's draft tells what became of it. */
	function progress<Running extends string, Over extends string>(
		request: { readonly lost: boolean } | undefined,
		running: Running,
		over: Over,
	): Running | Over | "checking" | "unknown" {
		if (request === undefined) return over;
		if (!request.lost) return running;
		return reading === undefined ? "unknown" : "checking";
	}

	/** The same list as long as nothing in it changes, so that the snapshot can stay the same too. */
	function leftTexts(): readonly UnsavedText[] {
		const next = [...texts.values()].filter(({ draftId }) => draftId !== onScreen());
		if (!same(left, next)) left = Object.freeze(next);
		return left;
	}

	/** The draft whose text a field shows. A draft can be known here while its view is gone. */
	function onScreen(): string | undefined {
		return shown !== undefined && shown.text.fields > 0 ? shown.current.draft.id : undefined;
	}

	function mustAsk(): boolean {
		return onScreen() !== undefined && hasText();
	}

	function refreshState(): ReadyDraft["refresh"] {
		if (lastRead === "failed") return reading === undefined ? "failed" : "retrying";
		return reading === undefined ? "idle" : "pending";
	}

	function publish(): void {
		if (shown !== undefined) {
			const { draft, revision } = shown.current;
			const typed = texts.get(draft.id);
			const next = {
				body: typed?.body ?? revision.content.body,
				baseRev: typed?.baseRev ?? revision.rev,
				saving: attempts.has(draft.id) || discards.has(draft.id),
			};
			if (!same(shown.text.value, next)) shown.text.value = Object.freeze(next);
		}
		// With nothing left to lose, for example after a running save, the way out is free.
		if (question !== undefined && !hasText()) answer(true);
		const next = describe();
		if (!same(snapshot, next)) snapshot = Object.freeze(next);
		const turn = ++turns;
		for (const subscription of [...subscriptions]) {
			if (turn !== turns) break;
			if (!subscriptions.has(subscription)) continue;
			try {
				void Promise.resolve(subscription.notify()).catch(() => {});
			} catch {
				// A subscriber can't stop a save or its answer.
			}
		}
	}

	function hasText(): boolean {
		return shown !== undefined && texts.has(shown.current.draft.id);
	}

	function keep({ draft, revision }: CurrentDraft, body: string, baseRev: number): void {
		const { id: draftId, accountId } = draft;
		const subject = revision.content.channel === "email" ? revision.content.subject : null;
		texts.set(draftId, Object.freeze({ draftId, accountId, subject, body, baseRev }));
	}

	function answer(leaving: boolean): void {
		const asked = question;
		question = undefined;
		asked?.resolve(leaving);
	}

	function call<T>(signal: AbortSignal, send: (options: CallOptions) => Promise<T>): Promise<T> {
		if (closing !== undefined || signal.aborted) return Promise.reject(new DraftRefreshError());
		const request = new Promise<T>((resolve) => resolve(send({ signal })));
		const ended = request.then(
			() => {},
			() => {},
		);
		requests.add(ended);
		void ended.then(() => requests.delete(ended));
		return request;
	}

	function type(draftId: string, body: string): void {
		if (closing !== undefined || shown?.current.draft.id !== draftId || !writable(shown)) return;
		keep(shown.current, body, texts.get(draftId)?.baseRev ?? shown.current.revision.rev);
		dropSame(shown.current);
		outcome = "idle";
		publish();
	}

	function mount(text: Shown["text"]): () => void {
		text.fields += 1;
		publish();
		return () => {
			text.fields -= 1;
			// Without its field the text is kept in the list, so there is nothing to ask any more.
			if (text === shown?.text && text.fields === 0) answer(false);
			publish();
		};
	}

	/** The shown revision's own text needs no saving, unless an open save may replace that revision. */
	function dropSame({ draft, revision }: CurrentDraft): void {
		if (!attempts.has(draft.id) && texts.get(draft.id)?.body === revision.content.body)
			texts.delete(draft.id);
	}

	function writable({ current, locks }: Shown): boolean {
		return current.draft.state === "open" && locks.length === 0;
	}

	function hide(): void {
		shown = undefined;
		outcome = "idle";
		discardOutcome = "idle";
		paging?.abort();
		paging = undefined;
		pagingFailed = false;
	}

	function show(found: Found): void {
		const { draft, revision } = found.current;
		if (shown?.current.draft.id !== draft.id) hide();
		const before = shown;
		let history: readonly DraftRevision[] = [];
		if (before !== undefined) {
			const { rev } = before.current.revision;
			if (revision.rev === rev) history = before.history;
			else {
				const typed = texts.get(draft.id);
				const arrived = revision.author.kind === "owner" && typed?.body === revision.content.body;
				// An outcome is only true for the revision it was about.
				outcome = arrived ? "saved" : "idle";
				discardOutcome = "idle";
				// Several new revisions at once would leave a gap, so older ones are asked for again.
				if (revision.rev === rev + 1) history = [before.current.revision, ...before.history];
			}
		}
		Object.freeze(history);
		dropSame(found.current);
		// Each draft has an editor of its own, so a view that is about to go never shows another text.
		const text = before?.text ?? {
			value: { body: "", baseRev: revision.rev, saving: false },
			fields: 0,
		};
		const editor =
			before?.editor ??
			Object.freeze({
				subscribe,
				getSnapshot: (): DraftText => text.value,
				type: (body: string): void => type(draft.id, body),
				mount: () => mount(text),
			});
		shown = { ...found, history, text, editor };
	}

	/** Text typed while the save was under way stays unsaved, now on top of the saved revision. */
	function textSaved(draftId: string, request: DraftSaveRequest, revision: DraftRevision): void {
		const typed = texts.get(draftId);
		if (typed === undefined) return;
		if (typed.body === request.content.body) texts.delete(draftId);
		else texts.set(draftId, Object.freeze({ ...typed, baseRev: revision.rev }));
	}

	function settle({ current, locks }: Found): void {
		const { draft, revision } = current;
		const attempt = attempts.get(draft.id);
		const unsaved = (): SaveOutcome => (texts.has(draft.id) ? "failed" : "idle");
		if (attempt !== undefined && cameFrom(attempt.request, revision)) {
			attempts.delete(draft.id);
			textSaved(draft.id, attempt.request, revision);
			outcome = "saved";
		} else if (attempt?.lost) {
			attempts.delete(draft.id);
			dropSame(current);
			outcome = unsaved();
		} else if (outcome === "locked" && locks.length === 0) outcome = unsaved();
	}

	/** The text goes with its draft, but not what the owner typed after giving it up. */
	function giveUp(draftId: string, { body }: Discard): void {
		if (texts.get(draftId)?.body === body) texts.delete(draftId);
	}

	function settleDiscard(found: Found): void {
		const { draft, revision } = found.current;
		const attempt = discards.get(draft.id);
		if (attempt !== undefined && (attempt.lost || draft.state === "discarded")) {
			discards.delete(draft.id);
			if (draft.state === "discarded") giveUp(draft.id, attempt);
			discardOutcome = afterDiscard(found, attempt.expectedRev);
		} else if (discardOutcome === "locked" || discardOutcome === "waiting")
			discardOutcome = afterDiscard(found, revision.rev);
	}

	/**
	 * The shown draft stays until the owner leaves it: it isn't replaced by a newer one, and when it
	 * was sent or discarded, the page can say so.
	 */
	function choose(drafts: readonly Draft[], open: readonly Draft[]): Draft | undefined {
		const draft = shown?.current.draft;
		if (draft !== undefined && texts.has(draft.id)) return draft;
		return (
			drafts.find(({ id }) => texts.has(id)) ?? drafts.find(({ id }) => id === draft?.id) ?? open[0]
		);
	}

	async function readSends(
		draft: Draft,
		signal: AbortSignal,
	): Promise<Pick<Found, "locks" | "pending" | "sends">> {
		const locks: OutboxItem[] = [];
		const pending: OutboxItem[] = [];
		const sends: OutboxItem[] = [];
		let before: string | null = null;
		for (;;) {
			const cursor: string | null = before;
			const { accountId, items, nextBefore } = OutboxPage.parse(
				await call(signal, (options) => client.pageOutboxItems(draft.accountId, cursor, options)),
			);
			if (
				accountId !== draft.accountId ||
				(cursor !== null && items.some(({ id }) => id >= cursor))
			)
				throw new DraftRefreshError();
			for (const item of items) {
				if (item.draftId !== draft.id) continue;
				sends.push(item);
				if (locksDraft(item)) locks.push(item);
				else if (item.state === "PENDING_APPROVAL") pending.push(item);
			}
			if (nextBefore === null || items.some(({ createdAt }) => createdAt < draft.createdAt))
				return { locks, pending, sends };
			before = nextBefore;
		}
	}

	async function read(
		{ accountId, conversationId }: Scope,
		signal: AbortSignal,
	): Promise<Found | null> {
		const list = ConversationDrafts.parse(
			await call(signal, (options) => client.listConversationDrafts(conversationId, options)),
		);
		const belongs = (draft: Draft): boolean =>
			draft.accountId === accountId && draft.conversationId === conversationId;
		if (list.conversationId !== conversationId || !list.drafts.every(belongs))
			throw new DraftRefreshError();
		const open = list.drafts.filter(({ state }) => state === "open");
		const draft = choose(list.drafts, open);
		if (draft === undefined) return null;
		// The draft comes last: it is never older than a proposal that was made from it.
		const found = await readSends(draft, signal);
		const current = CurrentDraft.parse(
			await call(signal, (options) => client.getCurrentDraft(draft.id, options)),
		);
		if (
			current.draft.id !== draft.id ||
			!belongs(current.draft) ||
			found.sends.some(({ rev }) => rev > current.draft.rev)
		)
			throw new DraftRefreshError();
		return frozen({
			current,
			...found,
			otherDraft: open[0] !== undefined && open[0].id !== draft.id,
		});
	}

	async function follow(own: Reading, from: Scope): Promise<boolean> {
		let found: Found | null | undefined;
		let seen: number;
		do {
			seen = changes;
			try {
				found = await read(from, own.abort.signal);
			} catch {
				found = undefined;
			}
			// Another conversation was opened meanwhile, so its own reading counts.
			if (reading !== own) return closing === undefined && (reading?.done ?? true);
		} while (seen !== changes);
		reading = undefined;
		lastRead = found === undefined ? "failed" : "done";
		if (found === null) hide();
		else if (found !== undefined) {
			show(found);
			settle(found);
			settleDiscard(found);
		}
		publish();
		return found !== undefined;
	}

	/** One reading at a time. A request during a reading makes it read once more. */
	function refresh(): Promise<boolean> {
		if (closing !== undefined) return Promise.resolve(false);
		if (scope === undefined) return Promise.resolve(true);
		if (reading !== undefined) {
			changes += 1;
			return reading.done;
		}
		const own: Reading = { abort: new AbortController(), done: Promise.resolve(false) };
		reading = own;
		own.done = follow(own, scope);
		publish();
		return own.done;
	}

	async function refetch(signal: AbortSignal): Promise<void> {
		if (closing !== undefined || signal.aborted) throw new DraftRefreshError();
		const joined = reading !== undefined;
		const done = refresh();
		// A reading that something else began doesn't end with this signal.
		const own = joined ? undefined : reading;
		const cancel = (): void => own?.abort.abort();
		signal.addEventListener("abort", cancel, { once: true });
		try {
			if (!(await done) || signal.aborted) throw new DraftRefreshError();
		} finally {
			signal.removeEventListener("abort", cancel);
		}
	}

	function restart(): void {
		reading?.abort.abort();
		reading = undefined;
		hide();
	}

	function open(accountId: string | null, conversationId: string | null): void {
		const next =
			accountId === null || conversationId === null ? undefined : { accountId, conversationId };
		if (
			closing !== undefined ||
			(scope?.accountId === next?.accountId && scope?.conversationId === next?.conversationId)
		)
			return;
		answer(false);
		restart();
		scope = next;
		lastRead = next === undefined ? "done" : "missing";
		if (next === undefined) publish();
		else void refresh();
	}

	async function openOtherDraft(): Promise<void> {
		if (!shown?.otherDraft || !(await confirmLeave()) || !shown?.otherDraft) return;
		restart();
		lastRead = "missing";
		await refresh();
	}

	function loadOlder(): void {
		if (closing !== undefined || shown === undefined || paging !== undefined) return;
		const oldest = oldestRev(shown);
		if (oldest === 1) return;
		const own = new AbortController();
		paging = own;
		pagingFailed = false;
		void readOlder(shown.current.draft.id, oldest, own);
		publish();
	}

	async function readOlder(draftId: string, oldest: number, own: AbortController): Promise<void> {
		const rows: DraftRevision[] = [];
		// Revision numbers have no gaps, so this is where the page before the oldest one begins.
		let after = Math.max(0, oldest - 1 - DRAFT_HISTORY_ITEMS);
		let failed = false;
		try {
			// Large revisions make a page shorter than asked.
			while (after < oldest - 1) {
				const from = after === 0 ? null : after;
				const page = DraftRevisionPage.parse(
					await call(own.signal, (options) => client.pageDraftRevisions(draftId, from, options)),
				);
				const last = page.revisions.at(-1);
				if (page.draftId !== draftId || last === undefined || page.revisions[0]?.rev !== after + 1)
					throw new DraftRefreshError();
				rows.unshift(...page.revisions.filter(({ rev }) => rev < oldest).reverse());
				after = last.rev;
			}
		} catch {
			failed = true;
		}
		if (paging !== own || shown === undefined) return;
		paging = undefined;
		pagingFailed = failed;
		if (!failed && oldestRev(shown) === oldest)
			shown = { ...shown, history: Object.freeze([...shown.history, ...rows.map(frozen)]) };
		publish();
	}

	/** An answer can be late, and a reading may have shown a newer revision since. */
	function take(current: CurrentDraft): boolean {
		if (shown === undefined) return false;
		const newest = current.revision.rev >= shown.current.revision.rev;
		show(newest ? { ...shown, current } : shown);
		return newest;
	}

	function takeSend(draftId: string, answer: SendAnswer): void {
		if (closing !== undefined) return;
		// A reading that began before this moment may not know the answer.
		changes += 1;
		if (shown?.current.draft.id !== draftId) return;
		if (answer.kind === "conflict") take(answer.current);
		else shown = { ...shown, pending: Object.freeze([answer.item]) };
		publish();
	}

	async function submit(content: DraftContent, again = false): Promise<void> {
		if (closing !== undefined || shown === undefined || !writable(shown)) return;
		const { draft, revision } = shown.current;
		const parsed = DraftContent.safeParse(content);
		if (
			attempts.has(draft.id) ||
			discards.has(draft.id) ||
			!parsed.success ||
			parsed.data.channel !== revision.content.channel ||
			sameContent(parsed.data, revision.content) !== again
		)
			return;
		const request = frozen({ expectedRev: revision.rev, content: parsed.data });
		const attempt: Attempt = { request, lost: false };
		attempts.set(draft.id, attempt);
		if (!again) keep(shown.current, request.content.body, revision.rev);
		outcome = "idle";
		publish();
		let result: DraftSaveResult | undefined;
		let refused = false;
		try {
			const value = DraftSaveResult.parse(
				await call(saves.signal, (options) => client.saveDraftRevision(draft.id, request, options)),
			);
			if (sameDraft(value.current.draft, draft)) result = frozen(value);
		} catch (error) {
			refused = changedNothing(error);
		}
		if (closing !== undefined) return;
		// A reading that began before this moment may not know how the save ended.
		changes += 1;
		if (attempts.get(draft.id) !== attempt) return;
		if (result === undefined && !refused) attempt.lost = true;
		else attempts.delete(draft.id);
		if (result?.outcome === "saved") textSaved(draft.id, request, result.current.revision);
		if (shown?.current.draft.id !== draft.id) return publish();
		if (result !== undefined) outcome = take(result.current) ? result.outcome : "idle";
		else if (refused) {
			dropSame(shown.current);
			outcome = again || texts.has(draft.id) ? "refused" : "idle";
		}
		publish();
		// Reading back is the only way to learn about a lost save, a lock or a refusal.
		if (result === undefined || result.outcome === "locked") await refresh();
	}

	async function save(intent: DraftBodyEditIntent): Promise<void> {
		const current = shown?.current;
		if (intent.draftId === current?.draft.id && intent.expectedRev === current.revision.rev)
			await submit(intent.content);
	}

	async function saveAgain(): Promise<void> {
		if (shown !== undefined && !hasText()) await submit(shown.current.revision.content, true);
	}

	async function keepMine(): Promise<void> {
		if (shown === undefined) return;
		const { draft, revision } = shown.current;
		const typed = texts.get(draft.id);
		if (typed !== undefined) await submit({ ...revision.content, body: typed.body });
	}

	async function discard(draftId: string, expectedRev: number): Promise<void> {
		if (snapshot.status !== "ready" || snapshot.draft.id !== draftId) return;
		if (discardBlock(snapshot) !== null) return;
		const { draft, revision } = snapshot;
		if (revision.rev !== expectedRev) {
			discardOutcome = "conflict";
			return publish();
		}
		const attempt: Discard = { expectedRev, body: texts.get(draftId)?.body, lost: false };
		discards.set(draftId, attempt);
		discardOutcome = "idle";
		publish();
		let result: DraftDiscardResult | undefined;
		let refused = false;
		try {
			const value = DraftDiscardResult.parse(
				await call(saves.signal, (options) =>
					client.discardDraft(draftId, { expectedRev }, options),
				),
			);
			if (sameDraft(value.current.draft, draft)) result = frozen(value);
		} catch (error) {
			refused = changedNothing(error);
		}
		if (closing !== undefined) return;
		// A reading that began before this moment may not know how the discard ended.
		changes += 1;
		if (discards.get(draftId) !== attempt) return;
		if (result === undefined && !refused) attempt.lost = true;
		else discards.delete(draftId);
		// Somebody else can have discarded a newer revision first, and then it's over as well.
		const over = result?.current.draft.state === "discarded";
		if (over) giveUp(draftId, attempt);
		if (shown?.current.draft.id !== draftId) return publish();
		if (result !== undefined) {
			take(result.current);
			if (over) discardOutcome = "discarded";
			else if (result.outcome !== "locked") discardOutcome = "conflict";
			else discardOutcome = result.reason === "PENDING_APPROVAL" ? "waiting" : "locked";
		} else if (refused) discardOutcome = "refused";
		publish();
		// Reading back is the only way to learn about a lost discard, a send or a refusal.
		if (result === undefined || result.outcome === "locked") await refresh();
	}

	function forget(draftId: string): void {
		texts.delete(draftId);
		if (attempts.get(draftId)?.lost) attempts.delete(draftId);
		if (shown?.current.draft.id === draftId) outcome = "idle";
	}

	function dropText(): void {
		if (shown === undefined) return;
		forget(shown.current.draft.id);
		publish();
	}

	function dropLeft(draftId: string): void {
		if (!left.some((text) => text.draftId === draftId)) return;
		forget(draftId);
		publish();
	}

	function takeNewer(): void {
		if (shown !== undefined && !attempts.has(shown.current.draft.id)) dropText();
	}

	function confirmLeave(): Promise<boolean> {
		if (closing !== undefined || !mustAsk()) return Promise.resolve(true);
		answer(false);
		question = Promise.withResolvers<boolean>();
		const { promise } = question;
		publish();
		return promise;
	}

	function stay(): void {
		if (question === undefined) return;
		answer(false);
		publish();
	}

	function leave(): void {
		if (question !== undefined) dropText();
	}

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
		closing = Promise.all([...requests]).then(() => {});
		const joined = closing;
		answer(false);
		saves.abort();
		restart();
		texts.clear();
		attempts.clear();
		discards.clear();
		publish();
		subscriptions.clear();
		return joined;
	}

	return Object.freeze({
		getSnapshot: (): DraftSnapshot => snapshot,
		subscribe,
		unsavedTexts: () => [...texts.values()],
		open,
		refetch,
		retry(): void {
			void refresh();
		},
		loadOlder,
		openOtherDraft,
		save,
		saveAgain,
		takeSend,
		keepMine,
		takeNewer,
		discard,
		confirmLeave,
		stay,
		leave,
		dropLeft,
		close,
	});
}
