import { ApiClientError } from "@draftyak/client";
import type { SendReview } from "@draftyak/protocol/device-api";
import type { OutboxItem } from "@draftyak/protocol/entities/outbox";
import type { SchedulingStatus } from "@draftyak/protocol/hub-runtime";
import { INBOX_PAGE_ITEMS, OutboxPage } from "@draftyak/protocol/inbox-api";
import { Ulid } from "@draftyak/protocol/scalars";
import { proposalGroup, reviewMatches } from "./proposals.ts";

/** The one call of the typed client that this view needs. */
export interface ReviewClient {
	pageOutboxItems(
		accountId: string,
		before?: string | null,
		options?: { readonly signal?: AbortSignal },
	): Promise<OutboxPage>;
}

export interface ReviewControllerOptions {
	readonly client: ReviewClient;
	/** Both answer with checked data; createReviewReaders makes them for a platform. */
	readonly readReview: (outboxId: string, signal: AbortSignal) => Promise<SendReview>;
	readonly readScheduling: (signal: AbortSignal) => Promise<SchedulingStatus>;
}

/** What became of a waiting proposal's frozen review. Without an entry it isn't read yet. */
export type ReviewDetails =
	| { readonly status: "ready"; readonly review: SendReview }
	| { readonly status: "failed" }
	| { readonly status: "unchecked" };

/** failed stays set until a later read works, so old data is never shown as current. */
export interface ReadState {
	readonly running: boolean;
	readonly failed: boolean;
}

export type OlderProposals = "none" | "available" | "loading" | "failed" | "limit";

export interface ReviewSnapshot {
	readonly status: "idle" | "loading" | "error" | "ready" | "closed";
	readonly accountId: string | null;
	/** The selected account's proposals, newest first, as far as they are loaded. */
	readonly items: readonly OutboxItem[];
	readonly details: Readonly<Record<string, ReviewDetails>>;
	readonly older: OlderProposals;
	readonly scheduling: SchedulingStatus | null;
	readonly proposalsRead: ReadState;
	readonly schedulingRead: ReadState;
}

export interface ReviewController {
	readonly getSnapshot: () => ReviewSnapshot;
	readonly subscribe: (notify: () => void) => () => void;
	readonly select: (accountId: string | null) => void;
	/** Names the proposals on screen. Only their reviews are read. */
	readonly show: (outboxIds: readonly string[]) => void;
	readonly loadOlder: () => void;
	readonly retry: () => void;
	readonly retryReview: (outboxId: string) => void;
	/** Settles with the proposals. The scheduling status reports its own failure in the snapshot. */
	readonly refetch: (signal: AbortSignal) => Promise<void>;
	readonly close: () => Promise<void>;
}

export class ReviewRefetchError extends Error {
	readonly code = "REVIEW_REFETCH_FAILED";

	constructor() {
		super("Review refresh failed");
		this.name = "ReviewRefetchError";
	}
}

/** Everything known about one selected account. Another selection drops it with its answers. */
interface Scope {
	readonly accountId: string;
	readonly abort: AbortController;
	readonly details: Map<string, ReviewDetails>;
	readonly reading: Set<string>;
	/** Reviews that couldn't be shown and are due for a new read. The failure stays until it ends. */
	readonly again: Set<string>;
	readonly proposals: Progress;
	readonly status: Progress;
	items: readonly OutboxItem[] | null;
	nextBefore: string | null;
	older: OlderProposals;
	scheduling: SchedulingStatus | null;
}

interface Progress {
	pending: number;
	failed: boolean;
}

interface Rows {
	readonly items: readonly OutboxItem[];
	readonly nextBefore: string | null;
}

type Outcome<Value> =
	| { readonly status: "done"; readonly value: Value }
	| { readonly status: "failed"; readonly error: unknown }
	| { readonly status: "dropped" };

export const MAX_REVIEWS_AT_ONCE = 4;
export const MAX_PROPOSAL_PAGES = 20;
export const MAX_PROPOSALS: number = MAX_PROPOSAL_PAGES * INBOX_PAGE_ITEMS;

const NOTHING = Object.freeze({
	items: Object.freeze([]),
	details: Object.freeze({}),
	older: "none",
	scheduling: null,
	proposalsRead: Object.freeze({ running: false, failed: false }),
	schedulingRead: Object.freeze({ running: false, failed: false }),
} as const);
const IDLE: ReviewSnapshot = Object.freeze({ status: "idle", accountId: null, ...NOTHING });
/** What a view shows until the controller has switched to its account. */
export const SWITCHING: ReviewSnapshot = Object.freeze({
	status: "loading",
	accountId: null,
	...NOTHING,
});
const CLOSED: ReviewSnapshot = Object.freeze({ status: "closed", accountId: null, ...NOTHING });

function freezeData<Value>(value: Value): Value {
	if (value !== null && typeof value === "object") {
		for (const child of Object.values(value)) freezeData(child);
		Object.freeze(value);
	}
	return value;
}

/** Runs one job after the other, so that at most one request of its kind is open. */
function createLane(): <Value>(job: () => Promise<Value>) => Promise<Value> {
	let last: Promise<unknown> = Promise.resolve();
	return (job) => {
		const result = last.then(job);
		last = result.catch(() => {});
		return result;
	};
}

function readState({ pending, failed }: Progress): ReadState {
	return Object.freeze({ running: pending > 0, failed });
}

/** Keeps a proposal that didn't change as the same object, and an unchanged list as the same list. */
function joinRows(
	old: readonly OutboxItem[] | null,
	rows: readonly OutboxItem[],
): readonly OutboxItem[] {
	const known = new Map(old?.map((item) => [item.id, item]));
	const joined = rows.map((item) => {
		const before = known.get(item.id);
		return before !== undefined && JSON.stringify(before) === JSON.stringify(item) ? before : item;
	});
	return old !== null &&
		old.length === joined.length &&
		joined.every((item, index) => item === old[index])
		? old
		: Object.freeze(joined);
}

/** The send proposals of the selected account, for display. Nothing here approves or sends. */
export function createReviewController({
	client,
	readReview,
	readScheduling,
}: ReviewControllerOptions): ReviewController {
	const pageOutboxItems = client.pageOutboxItems;
	const subscriptions = new Set<{ readonly notify: () => void }>();
	const open = new Set<Promise<void>>();
	const proposalsLane = createLane();
	const schedulingLane = createLane();
	let onScreen: ReadonlySet<string> = new Set();
	let openReviews = 0;
	let refetching = false;
	let current: Scope | null = null;
	let closed = false;
	let closing: Promise<void> | undefined;
	let snapshot: ReviewSnapshot = IDLE;

	function publish(next: ReviewSnapshot): void {
		snapshot = next;
		for (const subscription of [...subscriptions]) {
			if (snapshot !== next) break;
			if (!subscriptions.has(subscription)) continue;
			try {
				void Promise.resolve(subscription.notify()).catch(() => {});
			} catch {
				// A subscriber can't stop a request from settling.
			}
		}
	}

	function isLive(scope: Scope): boolean {
		return !closed && scope === current;
	}

	function update(scope: Scope): void {
		if (!isLive(scope)) return;
		const { accountId, items, details, older, scheduling, proposals, status } = scope;
		publish(
			Object.freeze({
				status: items !== null ? "ready" : proposals.failed ? "error" : "loading",
				accountId,
				items: items ?? NOTHING.items,
				details: Object.freeze(Object.fromEntries(details)),
				older,
				scheduling,
				proposalsRead: readState(proposals),
				schedulingRead: readState(status),
			}),
		);
	}

	/** Owns one read until it has really ended. An answer for a former account is dropped. */
	async function attempt<Value>(
		scope: Scope,
		outer: AbortSignal | undefined,
		action: (signal: AbortSignal) => Promise<Value>,
	): Promise<Outcome<Value>> {
		if (!isLive(scope)) return { status: "dropped" };
		if (outer?.aborted === true) return { status: "failed", error: undefined };
		const abort = new AbortController();
		const stop = (): void => abort.abort();
		const signals = outer === undefined ? [scope.abort.signal] : [scope.abort.signal, outer];
		for (const signal of signals) signal.addEventListener("abort", stop, { once: true });
		const ended = Promise.withResolvers<void>();
		open.add(ended.promise);
		let outcome: Outcome<Value>;
		try {
			const value = await action(abort.signal);
			outcome = abort.signal.aborted
				? { status: "failed", error: undefined }
				: { status: "done", value };
		} catch (error) {
			outcome = { status: "failed", error };
		} finally {
			for (const signal of signals) signal.removeEventListener("abort", stop);
			open.delete(ended.promise);
			ended.resolve();
		}
		return isLive(scope) ? outcome : { status: "dropped" };
	}

	async function readPage(
		accountId: string,
		before: string | null,
		signal: AbortSignal,
	): Promise<OutboxPage> {
		signal.throwIfAborted();
		const answer = await Reflect.apply(pageOutboxItems, client, [accountId, before, { signal }]);
		const page = OutboxPage.parse(answer);
		const newest = page.items[0];
		if (
			page.accountId !== accountId ||
			(before !== null && newest !== undefined && newest.id >= before)
		)
			throw new Error("Proposals unavailable");
		return freezeData(page);
	}

	/** Any loaded proposal can have changed, so this reads down to the oldest one again. */
	async function readLoaded(scope: Scope, signal: AbortSignal): Promise<Rows> {
		const oldest = scope.items?.at(-1)?.id;
		const rows: OutboxItem[] = [];
		let before: string | null = null;
		for (let pages = 1; ; pages += 1) {
			const page = await readPage(scope.accountId, before, signal);
			rows.push(...page.items);
			before = page.nextBefore;
			if (before === null || oldest === undefined || before <= oldest) break;
			if (pages === MAX_PROPOSAL_PAGES) break;
		}
		if (oldest === undefined) return { items: rows, nextBefore: before };
		// New proposals push older ones onto a further page. Without the cut, each refresh would grow.
		const kept = rows.filter((item) => item.id >= oldest);
		const last = kept.at(-1);
		if (last === undefined) return { items: rows, nextBefore: before };
		return { items: kept, nextBefore: kept.length < rows.length ? last.id : before };
	}

	function olderThan({ items, nextBefore }: Rows): OlderProposals {
		if (nextBefore === null) return "none";
		return items.length < MAX_PROPOSALS ? "available" : "limit";
	}

	function takeRows(scope: Scope, rows: Rows): void {
		const former = new Map(scope.items?.map((item) => [item.id, item]));
		scope.items = joinRows(scope.items, rows.items);
		scope.nextBefore = rows.nextBefore;
		if (scope.older !== "loading") scope.older = olderThan(rows);
		const items = new Map(scope.items.map((item) => [item.id, item]));
		for (const [id, details] of scope.details) {
			const item = items.get(id);
			const fits =
				item !== undefined &&
				(details.status === "ready"
					? reviewMatches(item, details.review)
					: item === former.get(id));
			if (!fits) scope.details.delete(id);
			else if (details.status !== "ready") scope.again.add(id);
		}
	}

	/** Runs a lane's job and keeps its progress. True unless this very read failed. */
	async function track<Value>(
		scope: Scope,
		progress: Progress,
		lane: ReturnType<typeof createLane>,
		signal: AbortSignal | undefined,
		action: (signal: AbortSignal) => Promise<Value>,
		take: (value: Value) => void,
	): Promise<boolean> {
		progress.pending += 1;
		update(scope);
		const outcome = await lane(() => attempt(scope, signal, action));
		progress.pending -= 1;
		if (outcome.status === "dropped") return true;
		progress.failed = outcome.status === "failed";
		if (outcome.status === "done") take(outcome.value);
		update(scope);
		readReviews();
		return outcome.status === "done";
	}

	function syncProposals(scope: Scope, signal?: AbortSignal): Promise<boolean> {
		return track(
			scope,
			scope.proposals,
			proposalsLane,
			signal,
			(active) => readLoaded(scope, active),
			(rows) => takeRows(scope, rows),
		);
	}

	function syncScheduling(scope: Scope, signal?: AbortSignal): Promise<boolean> {
		return track(
			scope,
			scope.status,
			schedulingLane,
			signal,
			async (active) => {
				const { mode, scheduler, syncPaused } = await readScheduling(active);
				return Object.freeze({ mode, scheduler, syncPaused });
			},
			(value) => {
				scope.scheduling = value;
			},
		);
	}

	async function appendOlder(scope: Scope): Promise<void> {
		const outcome = await proposalsLane(() =>
			attempt(scope, undefined, async (signal): Promise<Rows> => {
				// A refresh that ran in between can have moved the end of the list.
				if (scope.nextBefore === null) return { items: [], nextBefore: null };
				return readPage(scope.accountId, scope.nextBefore, signal);
			}),
		);
		if (outcome.status === "dropped") return;
		if (outcome.status === "done") {
			const all = [...(scope.items ?? []), ...outcome.value.items];
			const items = Object.freeze(all.slice(0, MAX_PROPOSALS));
			const cut = items.length < all.length ? items.at(-1)?.id : undefined;
			scope.items = items;
			scope.nextBefore = cut ?? outcome.value.nextBefore;
			scope.older = olderThan({ items, nextBefore: scope.nextBefore });
		} else scope.older = "failed";
		update(scope);
		readReviews();
	}

	function readReviews(): void {
		const scope = current;
		if (closed || scope === null) return;
		for (const item of scope.items ?? []) {
			if (openReviews >= MAX_REVIEWS_AT_ONCE || !isLive(scope)) return;
			if (
				proposalGroup(item) === "waiting" &&
				onScreen.has(item.id) &&
				(!scope.details.has(item.id) || scope.again.has(item.id)) &&
				!scope.reading.has(item.id)
			)
				void readDetails(scope, item);
		}
	}

	async function readDetails(scope: Scope, item: OutboxItem): Promise<void> {
		openReviews += 1;
		scope.reading.add(item.id);
		scope.again.delete(item.id);
		const outcome = await attempt(scope, undefined, async (signal) =>
			freezeData(await readReview(item.id, signal)),
		);
		openReviews -= 1;
		scope.reading.delete(item.id);
		if (outcome.status !== "dropped") {
			const latest = scope.items?.find(({ id }) => id === item.id);
			const details = latest && detailsOf(item, latest, outcome);
			if (details !== undefined) {
				scope.details.set(item.id, Object.freeze(details));
				update(scope);
			}
		}
		readReviews();
	}

	/** Nothing when the proposal changed meanwhile and this answer is about its former state. */
	function detailsOf(
		requested: OutboxItem,
		latest: OutboxItem,
		outcome: Exclude<Outcome<SendReview>, { status: "dropped" }>,
	): ReviewDetails | undefined {
		if (outcome.status === "done" && reviewMatches(latest, outcome.value))
			return { status: "ready", review: outcome.value };
		if (latest !== requested) return undefined;
		const refused =
			outcome.status === "failed" &&
			!(
				outcome.error instanceof ApiClientError && outcome.error.code === "CLIENT_INVALID_RESPONSE"
			);
		return { status: refused ? "failed" : "unchecked" };
	}

	function select(accountId: string | null): void {
		const wanted = Ulid.safeParse(accountId).data ?? null;
		if (closed || wanted === (current?.accountId ?? null)) return;
		const former = current;
		const scope: Scope | null =
			wanted === null
				? null
				: {
						accountId: wanted,
						abort: new AbortController(),
						details: new Map(),
						reading: new Set(),
						again: new Set(),
						proposals: { pending: 0, failed: false },
						status: { pending: 0, failed: false },
						items: null,
						nextBefore: null,
						older: "none",
						scheduling: null,
					};
		current = scope;
		former?.abort.abort();
		if (scope === null) {
			publish(IDLE);
			return;
		}
		void syncProposals(scope);
		if (isLive(scope)) void syncScheduling(scope);
	}

	function show(outboxIds: readonly string[]): void {
		onScreen = new Set(outboxIds);
		readReviews();
	}

	function loadOlder(): void {
		const scope = current;
		if (scope === null || (scope.older !== "available" && scope.older !== "failed")) return;
		scope.older = "loading";
		update(scope);
		void appendOlder(scope);
	}

	function retry(): void {
		const scope = current;
		if (scope === null) return;
		if (scope.proposals.failed) {
			// Without any rows, the owner's new try is a first load again.
			if (scope.items === null) scope.proposals.failed = false;
			if (scope.proposals.pending === 0) void syncProposals(scope);
			else update(scope);
		}
		if (scope.status.failed && scope.status.pending === 0 && isLive(scope))
			void syncScheduling(scope);
	}

	function retryReview(outboxId: string): void {
		const scope = current;
		const status = scope?.details.get(outboxId)?.status;
		if (scope === null || status === undefined || status === "ready") return;
		scope.details.delete(outboxId);
		update(scope);
		readReviews();
	}

	async function refetch(signal: AbortSignal): Promise<void> {
		if (closed || refetching || signal.aborted) throw new ReviewRefetchError();
		const scope = current;
		if (scope === null) return;
		refetching = true;
		try {
			const [proposals] = await Promise.all([
				syncProposals(scope, signal),
				syncScheduling(scope, signal),
			]);
			if (closed || !proposals) throw new ReviewRefetchError();
		} finally {
			refetching = false;
		}
	}

	function close(): Promise<void> {
		if (closing !== undefined) return closing;
		const finished = Promise.withResolvers<void>();
		closing = finished.promise;
		const scope = current;
		closed = true;
		current = null;
		publish(CLOSED);
		subscriptions.clear();
		scope?.abort.abort();
		void Promise.all([...open]).then(() => finished.resolve());
		return closing;
	}

	return Object.freeze({
		getSnapshot: () => snapshot,
		subscribe(notify: () => void): () => void {
			if (closed) return () => {};
			const subscription = { notify };
			subscriptions.add(subscription);
			return () => {
				subscriptions.delete(subscription);
			};
		},
		select,
		show,
		loadOlder,
		retry,
		retryReview,
		refetch,
		close,
	});
}
