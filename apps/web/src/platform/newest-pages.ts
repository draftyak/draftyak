import { ApiClientError } from "@draftyak/client";

export interface NewestPage<Row> {
	/** Newest first. */
	readonly rows: readonly Row[];
	readonly nextBefore: string | null;
}

export type OlderPages = "none" | "idle" | "loading" | "failed";
export type PagesRefresh = "idle" | "pending" | "failed";

export type NewestPagesState<Row> =
	| { readonly status: "idle"; readonly key: null }
	| { readonly status: "loading" | "error" | "missing"; readonly key: string }
	| {
			readonly status: "ready";
			readonly key: string;
			/** Newest first, every row once. */
			readonly rows: readonly Row[];
			readonly older: OlderPages;
			readonly refresh: PagesRefresh;
	  };

export interface NewestPagesOptions<Row> {
	readonly read: (
		key: string,
		before: string | null,
		signal: AbortSignal,
	) => Promise<NewestPage<Row>>;
	/** The instant that orders the rows. The id decides between equal ones. */
	readonly at: (row: Row) => number;
	readonly onChange: () => void;
}

export interface NewestPages<Row> {
	readonly getState: () => NewestPagesState<Row>;
	readonly open: (key: string | null) => void;
	readonly loadOlder: () => void;
	readonly retry: () => void;
	readonly refetch: (signal: AbortSignal) => Promise<void>;
	readonly close: () => Promise<void>;
}

interface Held<Row> {
	/** Read since the last first page, without a gap. */
	readonly current: readonly Row[];
	/** Known from before that and older than the current rows. */
	readonly earlier: readonly Row[];
	readonly nextBefore: string | null;
}

interface Refresh {
	readonly settle: (succeeded: boolean) => void;
}

interface Operation {
	readonly scope: object;
	readonly kind: "first" | "older";
	readonly abort: AbortController;
	readonly refresh: Refresh | undefined;
	readonly settled: Promise<void>;
	readonly settle: () => void;
}

const MAX_EMPTY_PAGES = 20;

/** The newest-first pages of one account or conversation at a time, one request at a time. */
export function createNewestPages<Row extends { readonly id: string }>(
	options: NewestPagesOptions<Row>,
): NewestPages<Row> {
	const { read, at, onChange } = options;
	let key: string | null = null;
	/** Changes with every open, also when the same key comes back. */
	let scope: object = {};
	let held: Held<Row> | undefined;
	let rows: readonly Row[] = Object.freeze([]);
	let failure: "error" | "missing" | undefined;
	let refreshFailed = false;
	let olderFailed = false;
	let firstWanted = false;
	let olderWanted = false;
	let queued: Refresh | undefined;
	let active: Operation | undefined;
	let closing: Promise<void> | undefined;
	let state: NewestPagesState<Row> = Object.freeze({ status: "idle", key: null });

	function isOlder(row: Row, than: Row): boolean {
		return at(row) < at(than) || (at(row) === at(than) && row.id < than.id);
	}

	function hold(next: Held<Row> | undefined): void {
		held = next;
		rows = Object.freeze(next === undefined ? [] : [...next.current, ...next.earlier]);
	}

	/** Where a page answers, only its own rows count. Known rows that are older than it stay. */
	function place(page: NewestPage<Row>, current: readonly Row[], earlier: readonly Row[]): void {
		const ids = new Set(page.rows.map((row) => row.id));
		const last = page.rows.at(-1);
		hold({
			current: [...current.filter((row) => !ids.has(row.id)), ...page.rows],
			earlier:
				page.nextBefore === null || last === undefined
					? []
					: earlier.filter((row) => !ids.has(row.id) && isOlder(row, last)),
			nextBefore: page.nextBefore,
		});
	}

	/** The hub may end a page before it found a row. Only a page without a cursor is the end. */
	async function readPage(
		from: string,
		before: string | null,
		signal: AbortSignal,
	): Promise<NewestPage<Row>> {
		let cursor = before;
		for (let empty = 0; empty < MAX_EMPTY_PAGES; empty++) {
			const page = await read(from, cursor, signal);
			signal.throwIfAborted();
			if (new Set(page.rows.map((row) => row.id)).size !== page.rows.length)
				throw new Error("Pages unavailable");
			if (page.rows.length > 0 || page.nextBefore === null) return page;
			cursor = page.nextBefore;
		}
		throw new Error("Pages unavailable");
	}

	async function readFirst(from: string, signal: AbortSignal): Promise<void> {
		const page = await readPage(from, null, signal);
		// Another account can be chosen between the last check and this line.
		signal.throwIfAborted();
		const last = page.rows.at(-1);
		// The page ends on a row that hasn't moved, so the known rows below it still follow. If it
		// doesn't, rows may be missing in between, and the list starts again with this page.
		const follows = rows.some((row) => row.id === last?.id && at(row) === at(last));
		place(page, [], follows ? rows : []);
	}

	async function readOlder(from: string, signal: AbortSignal): Promise<void> {
		const end = rows.at(-1);
		while (held !== undefined && held.nextBefore !== null) {
			const { current, earlier, nextBefore } = held;
			const page = await readPage(from, nextBefore, signal);
			signal.throwIfAborted();
			const [newest] = page.rows;
			const last = current.at(-1);
			if (newest !== undefined && last !== undefined && !isOlder(newest, last))
				throw new Error("Pages unavailable");
			place(page, current, earlier);
			// After a refresh the known rows are read again on the way, until there is an older one.
			const reached = page.rows.at(-1);
			if (reached === undefined || end === undefined || isOlder(reached, end)) return;
			show();
		}
	}

	function show(): void {
		if (closing !== undefined) return;
		if (key === null) state = Object.freeze({ status: "idle", key });
		else if (held === undefined) state = Object.freeze({ status: failure ?? "loading", key });
		else {
			const refreshing = firstWanted || queued !== undefined || active?.kind === "first";
			state = Object.freeze({
				status: "ready",
				key,
				rows,
				older:
					held.nextBefore === null
						? "none"
						: olderWanted
							? "loading"
							: olderFailed
								? "failed"
								: "idle",
				refresh: refreshing ? "pending" : refreshFailed ? "failed" : "idle",
			});
		}
		onChange();
	}

	function advance(): void {
		if (active === undefined && key !== null) {
			if (firstWanted || queued !== undefined) start(key, "first");
			else if (olderWanted) start(key, "older");
		}
		show();
	}

	function start(from: string, kind: Operation["kind"]): void {
		const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
		const operation: Operation = {
			scope,
			kind,
			abort: new AbortController(),
			refresh: kind === "first" ? queued : undefined,
			settled,
			settle,
		};
		active = operation;
		if (kind === "first") {
			firstWanted = false;
			queued = undefined;
		}
		const { signal } = operation.abort;
		void (kind === "first" ? readFirst(from, signal) : readOlder(from, signal)).then(
			() => finish(operation, "done"),
			(reason: unknown) =>
				finish(
					operation,
					reason instanceof ApiClientError && reason.code === "NOT_FOUND" ? "missing" : "error",
				),
		);
	}

	function finish(operation: Operation, outcome: "done" | "missing" | "error"): void {
		active = undefined;
		const superseded = operation.scope !== scope;
		if (closing === undefined) {
			if (!superseded) settleOperation(operation.kind, outcome);
			advance();
		}
		// Whoever is shown now is read afresh, so a superseded refresh has nothing left to do.
		operation.refresh?.settle(closing === undefined && (superseded || outcome !== "error"));
		operation.settle();
	}

	function settleOperation(kind: Operation["kind"], outcome: "done" | "missing" | "error"): void {
		if (outcome === "missing") {
			hold(undefined);
			failure = "missing";
			refreshFailed = false;
			olderFailed = false;
			olderWanted = false;
		} else if (kind === "older") {
			olderWanted = false;
			olderFailed = outcome === "error";
		} else if (outcome === "done") {
			failure = undefined;
			refreshFailed = false;
		} else if (held === undefined) failure = "error";
		else refreshFailed = true;
	}

	function open(next: string | null): void {
		if (closing !== undefined || next === key) return;
		key = next;
		scope = {};
		hold(undefined);
		failure = undefined;
		refreshFailed = false;
		olderFailed = false;
		olderWanted = false;
		firstWanted = next !== null;
		const waiting = queued;
		queued = undefined;
		waiting?.settle(true);
		active?.abort.abort();
		advance();
	}

	function loadOlder(): void {
		if (closing !== undefined || olderWanted || held === undefined || held.nextBefore === null)
			return;
		olderWanted = true;
		olderFailed = false;
		advance();
	}

	function retry(): void {
		if (closing !== undefined || (failure === undefined && !refreshFailed)) return;
		failure = undefined;
		refreshFailed = false;
		firstWanted = active?.kind !== "first" || active.abort.signal.aborted;
		advance();
	}

	function refetch(signal: AbortSignal): Promise<void> {
		if (closing !== undefined || queued !== undefined || signal.aborted)
			return Promise.reject(new Error("Pages unavailable"));
		if (key === null) return Promise.resolve();
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const refresh: Refresh = {
			settle(succeeded: boolean): void {
				signal.removeEventListener("abort", cancel);
				if (succeeded && !signal.aborted) resolve();
				else reject(new Error("Pages unavailable"));
			},
		};
		function cancel(): void {
			if (queued === refresh) {
				queued = undefined;
				refresh.settle(false);
				show();
			} else if (active?.refresh === refresh) active.abort.abort();
		}
		signal.addEventListener("abort", cancel, { once: true });
		queued = refresh;
		advance();
		return promise;
	}

	function close(): Promise<void> {
		if (closing !== undefined) return closing;
		closing = active?.settled ?? Promise.resolve();
		const waiting = queued;
		queued = undefined;
		waiting?.settle(false);
		active?.abort.abort();
		return closing;
	}

	return Object.freeze({ getState: () => state, open, loadOlder, retry, refetch, close });
}
