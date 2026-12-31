import { types } from "node:util";
import type { AiProfile } from "@draftyak/protocol/manifest/ai-http";
import { NativeAccounts } from "../accounts/records.ts";
import { draftBinding } from "../api/device/draft-context.ts";
import { Authorizer } from "../authz/authorizer.ts";
import { AuthzError } from "../authz/errors.ts";
import {
	type HeldDevicePeer,
	holdNativeDevicePeer,
	type NativeDevicePeer,
} from "../authz/native-peer.ts";
import type { NativeReplySourceStore } from "../drafts/reply-source.ts";
import { type DraftBinding, NativeDraftRevisions } from "../drafts/revisions.ts";
import type { DeviceRegistry } from "../identity/devices.ts";
import { WorkDatabase, type WorkScope } from "../jobs/database.ts";
import { type Clock, systemClock } from "../kernel/clock.ts";
import type { NativeProviderRouting } from "../policy/routing.ts";
import type { SqlTransaction } from "../store/store.ts";
import { NativeDrafting, type StartedDraft } from "./drafting.ts";
import { DraftingError } from "./errors.ts";
import type { NativeDraftPrompts } from "./prompt.ts";
import type { DraftProvider } from "./provider.ts";
import { assertProviderCallOrigin, type ProviderCallOrigin } from "./providers/on-demand.ts";
import {
	type DraftDestination,
	type DraftRunFailure,
	type DraftRunRecord,
	type DraftRunState,
	type DraftUsage,
	NativeDraftRuns,
} from "./runs.ts";

/** The live providers. An instance keeps the same object until its provider is replaced. */
export interface DraftProviders {
	/** Rejects with an error whose code says why the instance can't draft for the account now. */
	provider(accountId: string, instanceId: string): Promise<DraftProvider>;
	close(): Promise<void>;
}
/** The instance that drafts for an account; each choice has another revision. */
interface DraftProviderChoice {
	readonly instanceId: string;
	readonly revision: number;
}
/** The choice that counts for an account, or the code of the reason why none does. */
export type ChosenDraftProvider = (
	accountId: string,
) => DraftProviderChoice | { readonly refused: string };

/**
 * Why no provider may draft for an account now. "CHOICE_CHANGED": the owner saw another choice.
 * "DRAFT_FULL": this draft can take no further author or revision.
 */
export type DraftProviderRefusal =
	| "NOT_CHOSEN"
	| "NOT_ALLOWED"
	| "DISABLED"
	| "MODEL_MISSING"
	| "KEY_MISSING"
	| "PLUGIN_OFF"
	| "CONSENT_MISSING"
	| "ACCOUNT_INACTIVE"
	| "CHOICE_CHANGED"
	| "DRAFT_FULL"
	| "UNAVAILABLE";

export interface DraftAsk {
	readonly draftId: string;
	/** The revision that the owner sees. */
	readonly expectedRev: number;
	/** What the owner wants the reply to say; may be empty. */
	readonly instruction: string;
	/** The revision of the account's routing that the owner sees; null while none is shown. */
	readonly routingRevision: number | null;
}

/** What a device sees of a run: no prompt, and of the answer only its notes to the owner. */
export interface DraftRunView {
	readonly id: string;
	readonly draftId: string;
	readonly accountId: string;
	readonly instanceId: string;
	readonly state: DraftRunState;
	readonly reason: DraftRunFailure | null;
	/** Where the mail went; null until the first request was allowed. */
	readonly destination: DraftDestination | null;
	readonly model: string;
	readonly tokens: DraftUsage | null;
	/** The revision that holds the written text. */
	readonly draftRev: number | null;
	readonly ownerNotes: string | null;
	readonly questions: readonly string[];
	/** How much of a long thread the model wasn't shown; null until it has written. */
	readonly omittedMessages: number | null;
	readonly truncatedCharacters: number | null;
	readonly retryAt: number | null;
	readonly startedAt: number;
	readonly finishedAt: number | null;
}

/**
 * "conflict": the draft has another revision by now. "locked": a send holds it. "busy": a run is
 * already at work, or the provider doesn't let go of the last one. "syncing": the hub is fetching the
 * account's mail, and an account has one job at a time. "incomplete": the thread is too long, or a
 * part of it is still to come. "unreadable": a message of the thread can't be read, however long one
 * waits. "refused": see `refusal`.
 */
export type DraftAskOutcome =
	| "started"
	| "conflict"
	| "locked"
	| "busy"
	| "syncing"
	| "incomplete"
	| "unreadable"
	| "refused";
export interface DraftAskAnswer {
	readonly outcome: DraftAskOutcome;
	readonly refusal: DraftProviderRefusal | null;
	/** The new run, or the one that is still at work on this draft. */
	readonly run: DraftRunView | null;
}

export interface DraftingServiceParts {
	readonly registry: DeviceRegistry;
	readonly authorizer: Authorizer;
	readonly database: WorkDatabase;
	readonly accounts: NativeAccounts;
	readonly revisions: NativeDraftRevisions;
	readonly replies: NativeReplySourceStore;
	readonly prompts: NativeDraftPrompts;
	readonly runs: NativeDraftRuns;
	readonly routing: NativeProviderRouting;
	readonly providers: DraftProviders;
	readonly chosenProvider: ChosenDraftProvider;
	readonly clock?: Clock;
}

interface Asked {
	readonly binding: DraftBinding;
	readonly ownerId: string;
	readonly threadId: string;
}
interface Active {
	readonly drafting: NativeDrafting;
	readonly controller: AbortController;
	readonly ended: Promise<void>;
}

/** How long an ask waits for its turn. A device's request may take ten seconds in all. */
export const DRAFT_ASK_WAIT_MS = 8_000;

const writeDatabase = WorkDatabase.prototype.write;
const sqlFor = WorkDatabase.prototype.sql;
const requirePeer = Authorizer.prototype.requirePeerDevice;
const accountFor = NativeAccounts.prototype.getInTransaction;
const currentRevision = NativeDraftRevisions.prototype.currentInTransaction;
const recoverRuns = NativeDraftRuns.prototype.recover;
const readRun = NativeDraftRuns.prototype.read;
const watchJobs = NativeDraftRuns.prototype.watch;

// The first sync creates the mail tables; a restored hub has drafts before it has mail.
const HAS_MAIL =
	"SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='content_conversations'";
const THREAD =
	"SELECT provider_id AS threadId FROM main.content_conversations WHERE id=? AND account_id=? AND generation=? AND user_id=?";

const REFUSALS: Readonly<Record<string, DraftProviderRefusal>> = Object.freeze({
	AI_PROVIDER_NOT_CHOSEN: "NOT_CHOSEN",
	AI_PROVIDER_NOT_ALLOWED: "NOT_ALLOWED",
	AI_PROVIDER_ACCOUNT_REFUSED: "ACCOUNT_INACTIVE",
	AI_PROVIDER_CONSENT_MISSING: "CONSENT_MISSING",
	AI_PROVIDER_PLUGIN_OFF: "PLUGIN_OFF",
	AI_INSTANCE_NOT_FOUND: "NOT_ALLOWED",
	AI_INSTANCE_DISABLED: "DISABLED",
	AI_INSTANCE_MODEL_MISSING: "MODEL_MISSING",
	AI_INSTANCE_CREDENTIAL_MISSING: "KEY_MISSING",
});

function refusalOf(code: unknown): DraftProviderRefusal {
	return typeof code === "string" && Object.hasOwn(REFUSALS, code)
		? (REFUSALS[code] ?? "UNAVAILABLE")
		: "UNAVAILABLE";
}
function codeOf(error: unknown): unknown {
	return error !== null && typeof error === "object" && !types.isProxy(error)
		? Object.getOwnPropertyDescriptor(error, "code")?.value
		: undefined;
}
const answer = (
	outcome: DraftAskOutcome,
	{ refusal = null, run = null }: Partial<Omit<DraftAskAnswer, "outcome">> = {},
): DraftAskAnswer => Object.freeze({ outcome, refusal, run });

const view = (run: DraftRunRecord): DraftRunView =>
	Object.freeze({
		id: run.id,
		draftId: run.draftId,
		accountId: run.accountId,
		instanceId: run.instanceId,
		state: run.state,
		reason: run.reason,
		destination: run.destination,
		model: run.model,
		tokens: run.usage,
		draftRev: run.draftRev,
		ownerNotes: run.notes?.ownerNotes ?? null,
		questions: run.notes?.needsOwnerInput ?? Object.freeze([]),
		omittedMessages: run.notes?.omittedMessages ?? null,
		truncatedCharacters: run.notes?.truncatedCharacters ?? null,
		retryAt: run.retryAt,
		startedAt: run.startedAt,
		finishedAt: run.finishedAt,
	});

/** Drafts an owner's device asks for, each written by the provider chosen for its account. */
export class DraftingService {
	readonly #parts: DraftingServiceParts;
	readonly #clock: Clock;
	readonly #draftings = new WeakMap<DraftProvider, NativeDrafting>();
	readonly #active = new Map<string, Active>();
	/** Ends the wait of each ask whose turn hasn't come. */
	readonly #waits = new Set<() => void>();
	#closing: Promise<void> | undefined;

	/** Ends the runs that a restart cut off. They are not repeated. */
	constructor(parts: DraftingServiceParts) {
		this.#parts = Object.freeze({ ...parts });
		this.#clock = parts.clock ?? systemClock;
		this.#write((scope) => {
			recoverRuns.call(parts.runs, scope);
		});
	}

	#open(): void {
		if (this.#closing) throw new AuthzError("UNAVAILABLE");
	}

	#write<T>(work: (scope: WorkScope) => T): T {
		return writeDatabase.call(this.#parts.database, work) as T;
	}

	#owner(sql: SqlTransaction, peer: NativeDevicePeer, capability: "read" | "draft"): string {
		const grant = requirePeer.call(this.#parts.authorizer, sql, peer, capability);
		if (grant.userId !== grant.ownerUserId) throw new AuthzError("PRINCIPAL_REFUSED");
		return grant.ownerUserId;
	}

	/** Undefined for an id that isn't one of the owner's drafts. */
	#examine(
		scope: WorkScope,
		peer: NativeDevicePeer,
		{ draftId, expectedRev }: DraftAsk,
	): Asked | DraftAskAnswer | "INVALID_REQUEST" | undefined {
		const { accounts, database, revisions, runs } = this.#parts;
		const sql = sqlFor.call(database, scope);
		const ownerId = this.#owner(sql, peer, "draft");
		const binding = draftBinding(sql, draftId, revisions);
		if (binding === undefined) return undefined;
		// Authenticated first, so that an altered row is never taken for another owner's.
		const { draft, lockId } = currentRevision.call(revisions, sql, binding);
		const record = accountFor.call(accounts, sql, ownerId, binding.accountId);
		if (record === undefined) return undefined;
		if (draft.state !== "open") return "INVALID_REQUEST";
		if (draft.rev !== expectedRev) return answer("conflict");
		if (lockId !== null) return answer("locked");
		if (record.account.status !== "active")
			return answer("refused", { refusal: "ACCOUNT_INACTIVE" });
		recoverRuns.call(runs, scope);
		const busy = sql.get<{ id: string }>(
			"SELECT id FROM main.draft_runs WHERE draft_id=? AND state='RUNNING'",
			[draftId],
		);
		if (busy !== undefined) {
			const run = readRun.call(runs, scope, ownerId, busy.id);
			return answer("busy", { run: run === undefined ? null : view(run) });
		}
		// Nothing proves yet that the hub holds a chat thread whole, so a prompt would be refused.
		if (binding.channel !== "email" || binding.conversationId === null) return answer("incomplete");
		const conversation =
			sql.get<object>(HAS_MAIL) &&
			sql.get<{ threadId: string }>(THREAD, [
				binding.conversationId,
				binding.accountId,
				record.generation,
				ownerId,
			]);
		return conversation === undefined
			? answer("incomplete")
			: { binding, ownerId, threadId: conversation.threadId };
	}

	/** The account's provider, unless its choice has another revision than this one. */
	#chosen(accountId: string, revision: number | null): DraftProviderChoice | DraftAskAnswer {
		const chosen = this.#parts.chosenProvider(accountId);
		if ("refused" in chosen) return answer("refused", { refusal: refusalOf(chosen.refused) });
		return revision === null || revision === chosen.revision
			? chosen
			: answer("refused", { refusal: "CHOICE_CHANGED" });
	}

	#drafting(provider: DraftProvider): NativeDrafting {
		const known = this.#draftings.get(provider);
		if (known) return known;
		const { database, prompts, replies, revisions, routing, runs } = this.#parts;
		const created = new NativeDrafting(
			database,
			prompts,
			runs,
			revisions,
			replies,
			routing,
			provider,
			this.#clock,
		);
		this.#draftings.set(provider, created);
		return created;
	}

	/**
	 * Starts a run and answers before the model does. While the hub fetches the account's mail, page
	 * by page, or the provider lets go of a stopped run, the ask waits for its turn. `assertCurrent`
	 * throws once nobody waits for the answer any more: no run starts for a request that was already
	 * given up.
	 */
	async ask(
		peer: NativeDevicePeer,
		ask: DraftAsk,
		origin: ProviderCallOrigin,
		assertCurrent: () => void = () => {},
	): Promise<DraftAskAnswer | "INVALID_REQUEST" | undefined> {
		const until = performance.now() + DRAFT_ASK_WAIT_MS;
		for (;;) {
			const tried = await this.#ask(peer, ask, origin, assertCurrent, until);
			if (tried !== "AGAIN") return tried;
		}
	}

	async #ask(
		peer: NativeDevicePeer,
		ask: DraftAsk,
		origin: ProviderCallOrigin,
		assertCurrent: () => void,
		until: number,
	): Promise<DraftAskAnswer | "INVALID_REQUEST" | "AGAIN" | undefined> {
		this.#open();
		const examined = this.#write((scope) => this.#examine(scope, peer, ask));
		if (examined === undefined || examined === "INVALID_REQUEST" || "outcome" in examined)
			return examined;
		const { accountId } = examined.binding;
		const chosen = this.#chosen(accountId, ask.routingRevision);
		if ("outcome" in chosen) return chosen;
		let provider: DraftProvider | DraftProviderRefusal;
		try {
			provider = await this.#parts.providers.provider(accountId, chosen.instanceId);
		} catch (error) {
			provider = refusalOf(codeOf(error));
		}
		this.#open();
		// While it opened, the owner can have chosen anew: another provider, or this one elsewhere.
		const now = this.#chosen(accountId, chosen.revision);
		if ("outcome" in now) return now;
		if (typeof provider === "string") return answer("refused", { refusal: provider });
		assertCurrent();
		// A provider that only the owner may call is never asked for anything else, and neither is one
		// with an unknown profile.
		assertProviderCallOrigin(provider.target.profileId as AiProfile, "ai_draft_generate", origin);
		const drafting = this.#drafting(provider);
		const held = holdNativeDevicePeer(this.#parts.registry, peer);
		const controller = new AbortController();
		let started: StartedDraft;
		try {
			started = drafting.start(
				held.peer,
				{
					binding: examined.binding,
					expectedRev: ask.expectedRev,
					threadId: examined.threadId,
					model: provider.model,
					owner: { instruction: ask.instruction, styleNotes: "", signature: "" },
				},
				controller.signal,
				origin,
			);
		} catch (error) {
			held.release();
			const refused = this.#notStarted(peer, ask, error);
			const { lettingGo } = drafting;
			const passes =
				typeof refused === "object" &&
				(refused.outcome === "syncing" ||
					(refused.outcome === "busy" && refused.run === null && lettingGo !== undefined));
			const left = until - performance.now();
			if (!passes || left <= 0) return refused;
			await this.#turn(accountId, lettingGo, left);
			return "AGAIN";
		}
		this.#follow(started, { drafting, controller }, held);
		const run = this.#write((scope) =>
			readRun.call(this.#parts.runs, scope, examined.ownerId, started.runId),
		);
		if (run === undefined) throw new AuthzError("UNAVAILABLE");
		return answer("started", { run: view(run) });
	}

	/**
	 * Waits until a job of the account ends or its provider has let go, for this long at most and no
	 * longer than the service.
	 */
	async #turn(accountId: string, lettingGo: Promise<void> | undefined, ms: number): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const unwatch = watchJobs.call(this.#parts.runs, accountId, resolve);
		const timer = setTimeout(resolve, ms);
		this.#waits.add(resolve);
		void lettingGo?.then(resolve);
		await promise;
		this.#waits.delete(resolve);
		clearTimeout(timer);
		unwatch();
	}

	#follow({ runId, result }: StartedDraft, run: Omit<Active, "ended">, held: HeldDevicePeer): void {
		const over = (): void => {
			held.release();
			this.#active.delete(runId);
		};
		this.#active.set(runId, { ...run, ended: result.then(over, over) });
	}

	/** Says what has changed since the draft was examined, when the refusal itself doesn't. */
	#notStarted(
		peer: NativeDevicePeer,
		ask: DraftAsk,
		error: unknown,
	): DraftAskAnswer | "INVALID_REQUEST" | undefined {
		const now = this.#write((scope) => this.#examine(scope, peer, ask));
		if (now === undefined || now === "INVALID_REQUEST" || "outcome" in now) return now;
		const code = error instanceof DraftingError ? error.code : undefined;
		if (code === "DRAFT_BUSY") return answer("busy");
		if (code === "ACCOUNT_BUSY") return answer("syncing");
		if (code === "THREAD_INCOMPLETE") return answer("incomplete");
		if (code === "THREAD_UNREADABLE") return answer("unreadable");
		if (code === "DRAFT_FULL") return answer("refused", { refusal: "DRAFT_FULL" });
		throw new AuthzError("UNAVAILABLE");
	}

	#read(
		peer: NativeDevicePeer,
		runId: string,
		capability: "read" | "draft",
	): DraftRunView | undefined {
		return this.#write((scope) => {
			const { database, runs } = this.#parts;
			const ownerId = this.#owner(sqlFor.call(database, scope), peer, capability);
			const run = readRun.call(runs, scope, ownerId, runId);
			// Without its process a run is over, though nothing has written that down yet.
			if (run?.state !== "RUNNING" || recoverRuns.call(runs, scope) === 0) return run && view(run);
			const ended = readRun.call(runs, scope, ownerId, runId);
			return ended && view(ended);
		});
	}

	/** Undefined for an id that isn't one of the owner's runs. */
	read(peer: NativeDevicePeer, runId: string): DraftRunView | undefined {
		this.#open();
		return this.#read(peer, runId, "read");
	}

	/** Any of the owner's devices that may draft can stop a run. The answer is how the run ended. */
	async stop(peer: NativeDevicePeer, runId: string): Promise<DraftRunView | undefined> {
		this.#open();
		const run = this.#read(peer, runId, "draft");
		const active = this.#active.get(runId);
		if (run?.state !== "RUNNING" || active === undefined) return run;
		active.controller.abort();
		await active.ended;
		this.#open();
		return this.#read(peer, runId, "draft");
	}

	/** Ends every run as interrupted, then closes the providers. What fails here ends with the hub. */
	close(): Promise<void> {
		this.#closing ??= Promise.resolve().then(async () => {
			await Promise.allSettled(
				[...this.#active.values()].flatMap(({ drafting, ended }) => [drafting.close(), ended]),
			);
			await Promise.allSettled([this.#parts.providers.close()]);
		});
		for (const end of this.#waits) end();
		return this.#closing;
	}
}
