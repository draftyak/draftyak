import {
	type ApiAiInstance,
	type ApiAiInstanceList,
	ApiClientError,
	type ApiDraftAsk,
	type ApiDraftAskAnswer,
	type ApiDraftRun,
} from "@draftyak/client";
import type { DraftRevision } from "@draftyak/protocol/entities/draft";
import {
	changedNothing,
	type DraftController,
	frozen,
	type ReadyDraft,
} from "../../composer/draft-controller.ts";

interface CallOptions {
	readonly signal?: AbortSignal;
}

/** The provider that the hub would take for an account. */
export interface AccountRoute {
	/** Null if none may write for the account now. */
	readonly providerId: string | null;
	/** Why there is none, in a word of the hub's. */
	readonly refusal: string | null;
	/** Another number after each choice. */
	readonly revision: number;
}

/** The calls of the typed client that suggestions need. */
export interface SuggestionsClient {
	askForDraft(value: ApiDraftAsk, options?: CallOptions): Promise<ApiDraftAskAnswer>;
	getDraftRun(runId: string, options?: CallOptions): Promise<ApiDraftRun>;
	/** Answers with how the run ended. */
	stopDraftRun(runId: string, options?: CallOptions): Promise<ApiDraftRun>;
	/** A run names its provider by id only. */
	listAiInstances(options?: CallOptions): Promise<ApiAiInstanceList>;
	/** A client without this call can't tell which provider an account uses before it's asked. */
	getAccountRouting?(accountId: string, options?: CallOptions): Promise<AccountRoute>;
}

/** How the owner's newest request for a suggestion went. */
export type SuggestionAttempt =
	| { readonly status: "asking" }
	/**
	 * Nothing runs that this page can follow. The reason is a code of the hub's or of the client's,
	 * and the revision is the one that the owner asked on.
	 */
	| { readonly status: "declined"; readonly reason: string; readonly rev: number }
	| {
			readonly status: "running";
			readonly run: ApiDraftRun;
			/** False for a run that was at work already, for example one of another device. */
			readonly own: boolean;
			readonly stop: "idle" | "asking" | "failed";
			/** The last look at the run got no answer. The next one follows. */
			readonly unseen: boolean;
	  }
	| { readonly status: "ended"; readonly run: ApiDraftRun }
	/** It wasn't clear how the request went, but since then this revision came with a suggestion. */
	| { readonly status: "arrived"; readonly rev: number };

/** Who would write for the account, as the page says it before anything is asked. */
export interface ShownRoute extends Omit<AccountRoute, "providerId"> {
	/** Null if none may write now. */
	readonly provider: ApiAiInstance | null;
}

export interface SuggestionState {
	/** What the owner wants the reply to say. */
	readonly instruction: string;
	readonly attempt: SuggestionAttempt | null;
	/** The run that wrote the draft's newest suggested revision, once it is read. */
	readonly written: ApiDraftRun | null;
	/** The hub's providers as they were read last. Empty until the name of one is needed. */
	readonly providers: readonly ApiAiInstance[];
	/** Null while this page can't tell. */
	readonly route: ShownRoute | null;
}

/** Why no suggestion can be asked for. "never": the draft isn't open any more, or isn't a mail. */
export type AskBlock =
	| "never"
	| "asking"
	| "running"
	| "locked"
	| "waiting"
	| "saving"
	| "undecided"
	| "too-long";

export interface Suggestions {
	readonly subscribe: (notify: () => void) => () => void;
	readonly get: (draftId: string) => SuggestionState;
	type(draftId: string, instruction: string): void;
	/** Asks once for a suggestion on top of the shown revision. */
	ask(draftId: string, expectedRev: number): Promise<void>;
	stop(draftId: string): Promise<void>;
	close(): Promise<void>;
}

const NOTHING: SuggestionState = frozen({
	instruction: "",
	attempt: null,
	written: null,
	providers: [],
	route: null,
});
/** The hub's limit for an instruction, in UTF-8 bytes of its normalized text. */
const INSTRUCTION_BYTES = 8_000;
const FIRST_LOOK_MS = 1_000;
const LONGEST_WAIT_MS = 5_000;
/** After these the draft may not be as this page shows it. */
const REREAD: ReadonlySet<string> = new Set([
	"conflict",
	"locked",
	"INVALID_REQUEST",
	"NOT_FOUND",
	"LOST",
	"RUN_GONE",
]);
/** After these a suggestion can still come. */
const UNCLEAR: ReadonlySet<string> = new Set(["LOST", "RUN_GONE", "UNAVAILABLE"]);

function tooLong(instruction: string): boolean {
	const normalized = instruction.replace(/\r\n?/g, "\n").normalize("NFC");
	return new TextEncoder().encode(normalized).byteLength > INSTRUCTION_BYTES;
}

export function askBlock(
	{ draft, revision, locks, waiting, save, superseded }: ReadyDraft,
	{ attempt, instruction }: SuggestionState,
): AskBlock | null {
	if (draft.state !== "open" || revision.content.channel !== "email") return "never";
	if (attempt?.status === "asking" || attempt?.status === "running") return attempt.status;
	if (locks.length > 0 || save === "locked") return "locked";
	if (waiting !== null) return "waiting";
	if (save === "saving" || save === "checking" || save === "unknown") return "saving";
	if (superseded) return "undecided";
	return tooLong(instruction) ? "too-long" : null;
}

/** The newest loaded revision that a run wrote. Its author id is the id of that run. */
export function suggestedRevision({ revision, history }: ReadyDraft): DraftRevision | undefined {
	return [revision, ...history].find(({ author }) => author.kind === "ai");
}

/** Asks the hub for suggestions, one per draft at a time. A suggestion is a revision of the draft. */
export function createSuggestions(client: SuggestionsClient, drafts: DraftController): Suggestions {
	const states = new Map<string, SuggestionState>();
	/** The reading of the draft in which a run's details were asked for, so that each asks once. */
	const asked = new Map<string, ReadyDraft["sends"]>();
	/** Ends the wait for the next look at a run. */
	const looks = new Map<string, () => void>();
	const subscriptions = new Set<{ readonly notify: () => void }>();
	const open = new Set<Promise<void>>();
	const abort = new AbortController();
	const { signal } = abort;
	let seen: string | undefined;
	/** The newest question about the account's provider and the reading of the draft it came with. */
	let routed: { readonly sends: ReadyDraft["sends"] } | undefined;
	let closing: Promise<void> | undefined;

	const get = (draftId: string): SuggestionState => states.get(draftId) ?? NOTHING;

	function put(draftId: string, changes: Partial<SuggestionState>): void {
		if (closing !== undefined) return;
		states.set(draftId, frozen({ ...get(draftId), ...changes }));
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

	function reread(draftId: string): void {
		if (closing === undefined && shown(draftId) !== undefined) drafts.retry();
	}

	function decline(draftId: string, rev: number, reason: string): void {
		put(draftId, { attempt: { status: "declined", reason, rev } });
		if (REREAD.has(reason)) reread(draftId);
	}

	/** The attempt, as long as it still waits for this run. */
	function waiting(
		draftId: string,
		runId: string,
	): Extract<SuggestionAttempt, { status: "running" }> | undefined {
		const { attempt } = get(draftId);
		return attempt?.status === "running" && attempt.run.id === runId ? attempt : undefined;
	}

	function settle(draftId: string, run: ApiDraftRun): void {
		const attempt = waiting(draftId, run.id);
		if (attempt === undefined) return;
		if (run.state === "RUNNING") {
			put(draftId, { attempt: { ...attempt, run, unseen: false } });
			return;
		}
		put(draftId, { attempt: { status: "ended", run } });
		// Either way the draft can have a revision that isn't on the screen yet.
		if (run.state === "SUCCEEDED" || run.reason === "DRAFT_CHANGED") reread(draftId);
		if (run.reason === "ROUTE_REFUSED") rereadRoute(draftId);
	}

	function pause(runId: string, ms: number): Promise<void> {
		return new Promise((resolve) => {
			const end = (): void => {
				clearTimeout(timer);
				signal.removeEventListener("abort", end);
				looks.delete(runId);
				resolve();
			};
			const timer = setTimeout(end, ms);
			signal.addEventListener("abort", end, { once: true });
			looks.set(runId, end);
		});
	}

	/** A list that can't be read, or that no longer has the provider, only leaves its name out. */
	async function readProviders(draftId: string, instanceId: string): Promise<void> {
		if (get(draftId).providers.some(({ id }) => id === instanceId)) return;
		const list = await client.listAiInstances({ signal }).catch(() => undefined);
		if (list !== undefined && states.has(draftId)) put(draftId, { providers: list.instances });
	}

	/**
	 * Only the hub decides who gets the messages; this says it beforehand. A provider that changes
	 * loses the account's choice, so a name and a place that are read after a choice hold for as long
	 * as its revision does. Older ones aren't shown.
	 */
	async function readRoute({ draft, sends }: ReadyDraft): Promise<void> {
		const question = { sends };
		routed = question;
		const answer = await client
			.getAccountRouting?.(draft.accountId, { signal })
			.catch(() => undefined);
		const list = answer?.providerId
			? await client.listAiInstances({ signal }).catch(() => undefined)
			: undefined;
		if (routed !== question) return;
		const provider = list?.instances.find(({ id }) => id === answer?.providerId) ?? null;
		put(draft.id, {
			route:
				answer === undefined || (answer.providerId !== null && provider === null)
					? null
					: { provider, refusal: answer.refusal, revision: answer.revision },
			...(list && { providers: list.instances }),
		});
	}

	/** Asks with every reading of the draft, because the owner can choose another one somewhere else. */
	function followRoute(): void {
		const snapshot = drafts.getSnapshot();
		if (
			client.getAccountRouting !== undefined &&
			subscriptions.size > 0 &&
			snapshot.status === "ready" &&
			snapshot.sends !== routed?.sends &&
			askBlock(snapshot, get(snapshot.draft.id)) !== "never"
		)
			void track(readRoute(snapshot));
	}

	/** An answer that is on its way doesn't count any more either. */
	function forgetRoute(): void {
		routed = undefined;
		if (seen !== undefined && get(seen).route !== null) put(seen, { route: null });
	}

	/** The hub said something that doesn't fit to what the page says about the provider. */
	function rereadRoute(draftId: string): void {
		if (seen !== draftId) return;
		forgetRoute();
		followRoute();
	}

	/** The hub tells by itself only that a draft changed, so a run that fails has to be looked at. */
	async function watch(
		draftId: string,
		askedOn: number,
		run: ApiDraftRun,
		own: boolean,
	): Promise<void> {
		put(draftId, { attempt: { status: "running", run, own, stop: "idle", unseen: false } });
		if (get(draftId).route?.provider?.id !== run.instanceId) rereadRoute(draftId);
		void track(readProviders(draftId, run.instanceId));
		settle(draftId, run);
		let wait = FIRST_LOOK_MS;
		while (waiting(draftId, run.id) !== undefined) {
			await pause(run.id, wait);
			wait = Math.min(wait * 1.5, LONGEST_WAIT_MS);
			// The answer to a stop can come first.
			if (waiting(draftId, run.id) === undefined) return;
			try {
				settle(draftId, await client.getDraftRun(run.id, { signal }));
			} catch (error) {
				const attempt = waiting(draftId, run.id);
				if (attempt === undefined) return;
				if (changedNothing(error)) decline(draftId, askedOn, "RUN_GONE");
				else put(draftId, { attempt: { ...attempt, unseen: true } });
			}
		}
	}

	async function request(draftId: string, expectedRev: number): Promise<void> {
		const { instruction, route } = get(draftId);
		const routingRevision = route?.revision ?? null;
		let answer: ApiDraftAskAnswer | undefined;
		// Without a refusal of the hub's own nobody knows whether it started something.
		let reason = "LOST";
		try {
			answer = await client.askForDraft(
				{ draftId, expectedRev, instruction, routingRevision },
				{ signal },
			);
			reason = answer.refusal ?? answer.outcome;
		} catch (error) {
			if (
				error instanceof ApiClientError &&
				(error.code === "UNAVAILABLE" || changedNothing(error))
			)
				reason = error.code;
		}
		if (closing !== undefined) return;
		if (answer?.run) await watch(draftId, expectedRev, answer.run, answer.outcome === "started");
		else decline(draftId, expectedRev, reason);
		if (answer?.refusal) rereadRoute(draftId);
	}

	async function track(work: Promise<void>): Promise<void> {
		open.add(work);
		await work;
		open.delete(work);
	}

	async function ask(draftId: string, expectedRev: number): Promise<void> {
		const draft = shown(draftId);
		if (
			closing !== undefined ||
			draft === undefined ||
			draft.revision.rev !== expectedRev ||
			askBlock(draft, get(draftId)) !== null
		)
			return;
		put(draftId, { attempt: { status: "asking" } });
		await track(request(draftId, expectedRev));
	}

	async function end(draftId: string, runId: string): Promise<void> {
		const run = await client.stopDraftRun(runId, { signal }).catch(() => undefined);
		const attempt = waiting(draftId, runId);
		if (attempt === undefined) return;
		if (run === undefined || run.state === "RUNNING")
			put(draftId, { attempt: { ...attempt, stop: "failed" } });
		else settle(draftId, run);
	}

	async function stop(draftId: string): Promise<void> {
		const { attempt } = get(draftId);
		if (attempt?.status !== "running" || attempt.stop === "asking") return;
		put(draftId, { attempt: { ...attempt, stop: "asking" } });
		await track(end(draftId, attempt.run.id));
	}

	async function describe(draftId: string, runId: string): Promise<void> {
		const run = await client.getDraftRun(runId, { signal }).catch(() => undefined);
		const draft = shown(draftId);
		if (
			run?.draftId !== draftId ||
			draft === undefined ||
			suggestedRevision(draft)?.author.id !== runId
		)
			return;
		put(draftId, { written: run });
		await readProviders(draftId, run.instanceId);
	}

	/** Keeps only what the owner wrote and what is still open. */
	function leave(draftId: string): void {
		asked.clear();
		routed = undefined;
		const { attempt, instruction } = get(draftId);
		const busy = attempt?.status === "asking" || attempt?.status === "running";
		if (busy || instruction !== "")
			put(draftId, { attempt: busy ? attempt : null, written: null, route: null });
		else states.delete(draftId);
	}

	/**
	 * A suggestion that was only saved again is still one, but after a fresh opening only the
	 * revisions before tell that. The first other text ends the search.
	 */
	function lookBack(snapshot: ReadyDraft): void {
		const { draft, revision, history, older } = snapshot;
		if (
			older === "available" &&
			history.every(({ content }) => content.body === revision.content.body) &&
			askBlock(snapshot, get(draft.id)) !== "never"
		)
			drafts.loadOlder(1);
	}

	/** Each reading can show a suggestion, also one that another device asked for. */
	function follow(): void {
		const snapshot = drafts.getSnapshot();
		const draftId = snapshot.status === "ready" ? snapshot.draft.id : undefined;
		if (seen !== undefined && seen !== draftId) leave(seen);
		seen = draftId;
		if (snapshot.status !== "ready" || draftId === undefined) return;
		followRoute();
		const suggested = suggestedRevision(snapshot);
		if (suggested === undefined) {
			lookBack(snapshot);
			return;
		}
		const { attempt, written } = get(draftId);
		const { rev } = suggested;
		if (attempt?.status === "declined" && UNCLEAR.has(attempt.reason) && rev > attempt.rev)
			put(draftId, { attempt: { status: "arrived", rev } });
		const runId = suggested.author.id;
		if (runId === written?.id) return;
		if (attempt?.status === "ended" && attempt.run.id === runId)
			put(draftId, { written: attempt.run });
		else if (waiting(draftId, runId) !== undefined) looks.get(runId)?.();
		else if (asked.get(runId) !== snapshot.sends) {
			asked.set(runId, snapshot.sends);
			void track(describe(draftId, runId));
		}
	}

	const leaveDrafts = drafts.subscribe(follow);

	function subscribe(notify: () => void): () => void {
		if (closing !== undefined || typeof notify !== "function") return () => {};
		const subscription = { notify };
		subscriptions.add(subscription);
		followRoute();
		return () => {
			subscriptions.delete(subscription);
			// Until a panel is back, the owner can have chosen another provider.
			if (subscriptions.size === 0) forgetRoute();
		};
	}

	function close(): Promise<void> {
		if (closing !== undefined) return closing;
		closing = Promise.all([...open]).then(() => {});
		leaveDrafts();
		abort.abort();
		subscriptions.clear();
		for (const map of [states, asked, looks]) map.clear();
		return closing;
	}

	return Object.freeze({
		subscribe,
		get,
		type(draftId: string, instruction: string): void {
			if (shown(draftId) !== undefined) put(draftId, { instruction });
		},
		ask,
		stop,
		close,
	});
}
