import { setImmediate as settled } from "node:timers/promises";
import type { ApiAiInstance } from "@draftyak/client";
import type { CurrentDraft } from "@draftyak/protocol/draft-read";
import { Draft, DraftContent, DraftRevision } from "@draftyak/protocol/entities/draft";
import { OutboxItem, type OutboxState } from "@draftyak/protocol/entities/outbox";
import type { DraftSaveRequest } from "@draftyak/protocol/inbox-api";
import {
	createDraftController,
	type DraftController,
	type DraftSnapshot,
	type DraftsClient,
} from "../../src/composer/draft-controller.ts";
import {
	createSendRequests,
	type SendRequests,
	type SendRequestsClient,
} from "../../src/composer/send-request.ts";
import {
	createSuggestions,
	type Suggestions,
	type SuggestionsClient,
} from "../../src/features/ai-drafting/suggestions.ts";

export const id = (value: number): string => String(value).padStart(26, "0");
export const ACCOUNT: string = id(20);
export const CONVERSATION: string = id(10);
export const OTHER_CONVERSATION: string = id(11);
export const DRAFT: string = id(40);
export const OTHER_DRAFT: string = id(41);
export const OWNER: string = id(90);

export function content(body: string): DraftContent {
	return DraftContent.parse({
		channel: "email",
		to: ["recipient@example.invalid"],
		cc: [],
		bcc: [],
		subject: "Subject",
		body,
		attachments: [],
	});
}

export function draft(rev: number, overrides: Partial<Draft> = {}): Draft {
	return Draft.parse({
		id: DRAFT,
		accountId: ACCOUNT,
		conversationId: CONVERSATION,
		rev,
		state: "open",
		createdAt: 100,
		updatedAt: 100 + rev,
		...overrides,
	});
}

export function revision(
	rev: number,
	body = `Saved text ${rev}`,
	kind: DraftRevision["author"]["kind"] = "owner",
	draftId: string = DRAFT,
): DraftRevision {
	return DraftRevision.parse({
		draftId,
		rev,
		author: { kind, id: OWNER },
		content: content(body),
		contentSha256: "a".repeat(64),
		flags: [],
		createdAt: 100 + rev,
	});
}

export function current(
	rev: number,
	body?: string,
	kind?: DraftRevision["author"]["kind"],
	overrides: Partial<Draft> = {},
): CurrentDraft {
	return {
		draft: draft(rev, overrides),
		revision: revision(rev, body, kind, overrides.id ?? DRAFT),
	};
}

export function proposal(
	value: number,
	state: OutboxState,
	overrides: Record<string, unknown> = {},
): OutboxItem {
	return OutboxItem.parse({
		id: id(value),
		accountId: ACCOUNT,
		draftId: DRAFT,
		rev: 1,
		proposedBy: { kind: "owner", id: OWNER },
		contentHash: "c".repeat(64),
		flagsHash: "d".repeat(64),
		notBefore: null,
		deliverBy: null,
		requiredApprovals: 1,
		createdAt: 200,
		updatedAt: 200,
		state,
		stateReason: state === "NEEDS_REAPPROVAL" ? "missed" : null,
		...overrides,
	});
}

export type CallName =
	| "list"
	| "current"
	| "history"
	| "save"
	| "outbox"
	| "send"
	| "ask"
	| "run"
	| "stop"
	| "route";

export interface Call {
	readonly name: CallName;
	readonly args: readonly unknown[];
	readonly signal: AbortSignal;
	readonly open: boolean;
	/** Releases the answer and lets everything that waits for it run. */
	answer(value: unknown): Promise<void>;
	fail(error?: unknown): Promise<void>;
}

export interface Harness {
	readonly controller: DraftController;
	readonly requests: SendRequests;
	/** Made on the first use, because it reads the run of every suggestion that a draft shows. */
	readonly suggestions: () => Suggestions;
	/** The hub answers at once with these. Null: they can't be read. */
	providers: readonly ApiAiInstance[] | null;
	readonly calls: readonly Call[];
	readonly names: () => readonly CallName[];
	/** The oldest call of this name that still waits for its answer. */
	readonly waiting: (name: CallName) => Call;
	readonly openCalls: () => readonly Call[];
}

const harnesses: Harness[] = [];

/**
 * A client that answers nothing by itself; the controller under test is the real one. With `route` it
 * can also be asked which provider an account uses.
 */
export function harness({ route = false }: { readonly route?: boolean } = {}): Harness {
	const calls: Call[] = [];
	function send<T>(name: CallName, args: readonly unknown[], signal: AbortSignal | undefined) {
		if (signal === undefined) throw new Error("Every call needs its signal");
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		let open = true;
		const end = async (finish: () => void): Promise<void> => {
			if (!open) throw new Error(`The ${name} call was already answered`);
			open = false;
			finish();
			await settled();
		};
		calls.push({
			name,
			args,
			signal,
			get open() {
				return open;
			},
			answer: (value) => end(() => resolve(structuredClone(value) as T)),
			fail: (error = new Error("DYTEST private failure")) => end(() => reject(error)),
		});
		return promise;
	}
	const client: DraftsClient & SendRequestsClient & SuggestionsClient = {
		listConversationDrafts: (conversationId, options) =>
			send("list", [conversationId], options?.signal),
		getCurrentDraft: (draftId, options) => send("current", [draftId], options?.signal),
		pageDraftRevisions: (draftId, afterRev, options) =>
			send("history", [draftId, afterRev], options?.signal),
		saveDraftRevision: (draftId, value, options) => send("save", [draftId, value], options?.signal),
		pageOutboxItems: (accountId, before, options) =>
			send("outbox", [accountId, before], options?.signal),
		requestDraftSend: (draftId, value, options) => send("send", [draftId, value], options?.signal),
		askForDraft: (value, options) => send("ask", [value], options?.signal),
		getDraftRun: (runId, options) => send("run", [runId], options?.signal),
		stopDraftRun: (runId, options) => send("stop", [runId], options?.signal),
		async listAiInstances() {
			if (value.providers === null) throw new Error("DYTEST private failure");
			return { instances: structuredClone([...value.providers]) };
		},
		...(route && {
			getAccountRouting: (accountId, options) => send("route", [accountId], options?.signal),
		}),
	};
	const controller = createDraftController(client);
	let suggestions: Suggestions | undefined;
	const value: Harness = {
		controller,
		requests: createSendRequests(client, controller),
		suggestions: () => (suggestions ??= createSuggestions(client, controller)),
		providers: [],
		calls,
		names: () => calls.map(({ name }) => name),
		waiting(name) {
			const found = calls.find((call) => call.open && call.name === name);
			if (found === undefined) throw new Error(`No open ${name} call`);
			return found;
		},
		openCalls: () => calls.filter(({ open }) => open),
	};
	harnesses.push(value);
	return value;
}

export async function closeHarnesses(): Promise<void> {
	for (const h of harnesses.splice(0)) {
		const closing = Promise.all([
			h.suggestions().close(),
			h.requests.close(),
			h.controller.close(),
		]);
		for (const call of h.openCalls()) await call.fail();
		await closing;
	}
}

export interface HubState {
	readonly current: CurrentDraft | null;
	readonly drafts?: readonly Draft[];
	readonly items?: readonly OutboxItem[];
}

/** Answers one complete reading with what the hub holds. */
export async function answerReading(h: Harness, state: HubState): Promise<void> {
	const list = h.waiting("list");
	const drafts = state.drafts ?? (state.current === null ? [] : [state.current.draft]);
	await list.answer({ conversationId: list.args[0], drafts });
	if (state.current === null) return;
	await h
		.waiting("outbox")
		.answer({ accountId: ACCOUNT, items: state.items ?? [], nextBefore: null });
	await h.waiting("current").answer(state.current);
}

export function ready(h: Harness): Extract<DraftSnapshot, { status: "ready" }> {
	const snapshot = h.controller.getSnapshot();
	if (snapshot.status !== "ready") throw new Error(`Expected a draft, got ${snapshot.status}`);
	return snapshot;
}

export function editorText(h: Harness): string {
	return ready(h).editor.getSnapshot().body;
}

/** Shows the draft's text in a field, as the composer does, until the answer is called. */
export function putOnScreen(h: Harness): () => void {
	return ready(h).editor.mount();
}

/** A conversation whose reply is read and on the screen. */
export async function opened(state: HubState = { current: current(2) }): Promise<Harness> {
	const h = harness();
	h.controller.open(ACCOUNT, CONVERSATION);
	await answerReading(h, state);
	if (h.controller.getSnapshot().status === "ready") putOnScreen(h);
	return h;
}

/** Presses the save button once, as the composer does. */
export function press(h: Harness): Promise<void> {
	const { draft: shown, revision: newest, editor } = ready(h);
	const { body, baseRev } = editor.getSnapshot();
	return h.controller.save({
		draftId: shown.id,
		expectedRev: baseRev,
		content: { ...newest.content, body },
	});
}

export function sent(call: Call): DraftSaveRequest {
	return call.args[1] as DraftSaveRequest;
}

export { settled };
