import { ApiClientError, type ApiMailSearchHit, type ApiMailSearchPage } from "@draftyak/client";
import {
	createNewestPages,
	type NewestPage,
	type OlderPages,
	type PagesRefresh,
} from "../platform/newest-pages.ts";
import { createSnapshotStore, deepFreeze } from "../platform/snapshot-store.ts";

export interface MailSearchClient {
	searchMail(
		accountId: string,
		query: string,
		before?: string | null,
		options?: { readonly signal?: AbortSignal },
	): Promise<ApiMailSearchPage>;
}

/** The id is the one of the mail. */
export type MailSearchHit = ApiMailSearchHit & { readonly id: string };

interface Typed {
	readonly accountId: string | null;
	/** What the owner typed, to the letter. It's kept here and nowhere else. */
	readonly text: string;
}

export type MailSearchSnapshot =
	| (Typed & {
			/**
			 * unsearchable: what is typed has no letter and no digit. refused: it has too many words.
			 * missing: the hub doesn't have the account anymore, or it doesn't know this call yet.
			 */
			readonly status:
				| "none"
				| "closed"
				| "unsearchable"
				| "searching"
				| "refused"
				| "missing"
				| "error";
	  })
	| (Typed & {
			readonly status: "ready";
			/** Newest first. */
			readonly hits: readonly MailSearchHit[];
			readonly older: OlderPages;
			readonly refresh: PagesRefresh;
			/** The time of the oldest mail that the hub looked at. */
			readonly oldestAt: number | null;
			/** False while the hub still loads the account's mail for the first time. */
			readonly complete: boolean;
	  });

export interface MailSearchController {
	readonly getSnapshot: () => MailSearchSnapshot;
	readonly subscribe: (listener: () => void) => () => void;
	/** Another account starts with an empty search. */
	readonly selectAccount: (accountId: string | null) => void;
	readonly setText: (text: string) => void;
	readonly loadOlder: () => void;
	readonly retry: () => void;
	readonly refetch: (signal: AbortSignal) => Promise<void>;
	readonly close: () => Promise<void>;
}

/** Long enough for the next letter of a word, so that the hub isn't asked for each of them. */
export const SEARCH_PAUSE_MS = 300;
const SEARCHABLE = /[\p{L}\p{N}]/u;
const NONE: MailSearchSnapshot = Object.freeze({ status: "none", accountId: null, text: "" });
const CLOSED: MailSearchSnapshot = Object.freeze({ status: "closed", accountId: null, text: "" });

/** The form in which the hub takes a query. */
const queryOf = (text: string): string =>
	text
		.toWellFormed()
		.normalize("NFC")
		.replace(/[\p{Cc}\s]+/gu, " ")
		.trim();

/** The mail of the selected account that has every typed word. The caller owns the client. */
export function createMailSearchController(client: MailSearchClient): MailSearchController {
	const store = createSnapshotStore(NONE);
	const pages = createNewestPages<MailSearchHit>({
		read,
		at: (hit) => hit.sentAt,
		onChange: () => store.publish(snapshot()),
	});
	let accountId: string | null = null;
	let text = "";
	let pause: ReturnType<typeof setTimeout> | undefined;
	let refused: string | null = null;
	let coverage: Pick<ApiMailSearchPage, "oldestAt" | "complete"> = {
		oldestAt: null,
		complete: false,
	};
	let closed = false;

	async function read(
		key: string,
		before: string | null,
		signal: AbortSignal,
	): Promise<NewestPage<MailSearchHit>> {
		const [account, query] = JSON.parse(key) as [string, string];
		try {
			const page = await client.searchMail(account, query, before, { signal });
			signal.throwIfAborted();
			coverage = { oldestAt: page.oldestAt, complete: page.complete };
			const rows = page.hits.map((hit) => ({ ...hit, id: hit.messageId }));
			return { rows: deepFreeze(rows), nextBefore: page.nextBefore };
		} catch (reason) {
			if (before === null && reason instanceof ApiClientError && reason.code === "INVALID_REQUEST")
				refused = key;
			throw reason;
		}
	}

	function snapshot(): MailSearchSnapshot {
		const typed = { accountId, text };
		const query = queryOf(text);
		if (accountId === null || query === "") return Object.freeze({ ...typed, status: "none" });
		if (!SEARCHABLE.test(query)) return Object.freeze({ ...typed, status: "unsearchable" });
		const state = pages.getState();
		switch (state.status) {
			case "idle":
			case "loading":
				return Object.freeze({ ...typed, status: "searching" });
			case "error":
				return Object.freeze({ ...typed, status: refused === state.key ? "refused" : "error" });
			case "missing":
				return Object.freeze({ ...typed, status: "missing" });
			case "ready":
				return Object.freeze({
					...typed,
					status: "ready",
					hits: state.rows,
					older: state.older,
					refresh: state.refresh,
					...coverage,
				});
		}
	}

	function change(account: string | null, next: string): void {
		if (closed || (account === accountId && next === text)) return;
		accountId = account;
		text = next;
		clearTimeout(pause);
		const query = queryOf(next);
		if (account !== null && SEARCHABLE.test(query))
			// The last hits stay until the owner has stopped typing.
			pause = setTimeout(() => pages.open(JSON.stringify([account, query])), SEARCH_PAUSE_MS);
		else pages.open(null);
		store.publish(snapshot());
	}

	return Object.freeze({
		getSnapshot: store.getSnapshot,
		subscribe: store.subscribe,
		selectAccount(next: string | null): void {
			if (next !== accountId) change(next, "");
		},
		setText(next: string): void {
			if (accountId !== null) change(accountId, next);
		},
		loadOlder: pages.loadOlder,
		retry: pages.retry,
		refetch: pages.refetch,
		close(): Promise<void> {
			closed = true;
			clearTimeout(pause);
			accountId = null;
			text = "";
			const closing = pages.close();
			store.end(CLOSED);
			return closing;
		},
	});
}
