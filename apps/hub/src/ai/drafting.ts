import { createHash } from "node:crypto";
import type { DraftOutcome, DraftRequest } from "@draftyak/protocol/ai-provider-v1";
import type { Flag } from "@draftyak/protocol/flags";
import {
	HOST_DRAFT_IDLE_TIMEOUT_MS,
	HOST_DRAFT_TOTAL_TIMEOUT_MS,
} from "@draftyak/protocol/host-channel";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { computeDraftFlags, DraftFlagsError } from "../drafts/draft-flags.ts";
import { normalizeDraftBody } from "../drafts/normalize.ts";
import type { NativeReplySourceStore } from "../drafts/reply-source.ts";
import {
	captureDraftData,
	NativeDraftRevisions,
	type NativeRevision,
	takesRevision,
} from "../drafts/revisions.ts";
import { EventLog } from "../events/log.ts";
import { WorkDatabase, type WorkScope } from "../jobs/database.ts";
import { type Clock, systemClock } from "../kernel/clock.ts";
import { newId } from "../kernel/ids.ts";
import type { EndpointClassification } from "../policy/classification.ts";
import { captureProviderConsentTarget, type ProviderConsentTarget } from "../policy/consent.ts";
import { NativeProviderRouting } from "../policy/routing.ts";
import type { SqlTransaction } from "../store/store.ts";
import { DraftingError, draftingError } from "./errors.ts";
import {
	type ChatDraftPromptSelection,
	type DraftPromptCapture,
	type DraftPromptData,
	type DraftPromptSelection,
	draftRepairRequest,
	NativeDraftPrompts,
} from "./prompt.ts";
import {
	type DraftProvider,
	type DraftProviderCall,
	DraftProviderError,
	readDraftResult,
} from "./provider.ts";
import type { ProviderCallOrigin } from "./providers/on-demand.ts";
import {
	type DraftNotes,
	type DraftRun,
	type DraftRunFailure,
	type DraftUsage,
	NativeDraftRuns,
} from "./runs.ts";

/** A provider that shows no progress for this long is stopped. */
export const DRAFT_IDLE_MS: number = HOST_DRAFT_IDLE_TIMEOUT_MS;
/** No request runs longer than this, whatever progress it shows. */
export const DRAFT_TOTAL_MS: number = HOST_DRAFT_TOTAL_TIMEOUT_MS;
const HEARTBEAT_MS = 8_000;

const writeDatabase = WorkDatabase.prototype.write;
const sqlFor = WorkDatabase.prototype.sql;
const appendEvent = EventLog.prototype.append;
const currentRevision = NativeDraftRevisions.prototype.currentInTransaction;
const appendBody = NativeDraftRevisions.prototype.appendModelBodyInTransaction;
const authorizeRoute = NativeProviderRouting.prototype.authorize;
const revalidateRoute = NativeProviderRouting.prototype.revalidate;
const assertPromptDatabase = NativeDraftPrompts.prototype.assertDatabase;
const capturePrompt = NativeDraftPrompts.prototype.capture;
const captureChatPrompt = NativeDraftPrompts.prototype.captureChat;
const promptData = NativeDraftPrompts.prototype.data;
const assertPromptCurrent = NativeDraftPrompts.prototype.assertCurrent;
const assertRunDatabase = NativeDraftRuns.prototype.assertDatabase;
const startRun = NativeDraftRuns.prototype.start;
const routeRun = NativeDraftRuns.prototype.route;
const renewRun = NativeDraftRuns.prototype.renew;
const repairRun = NativeDraftRuns.prototype.repair;
const succeedRun = NativeDraftRuns.prototype.succeed;
const finishRun = NativeDraftRuns.prototype.finish;
const abandonRun = NativeDraftRuns.prototype.abandon;

type Accepted = Extract<DraftOutcome, { kind: "draft" }>;
const FAILURES: Readonly<Record<Exclude<DraftOutcome["kind"], "draft">, DraftRunFailure>> =
	Object.freeze({
		invalid: "INVALID_OUTPUT",
		refusal: "REFUSED",
		truncated: "TRUNCATED",
		unexpected: "UNEXPECTED",
	});

export interface DraftingResult extends DraftNotes {
	readonly runId: string;
	readonly revision: NativeRevision;
}
export interface StartedDraft {
	readonly runId: string;
	/** Rejects with a DraftingError. The run then holds the reason. */
	readonly result: Promise<DraftingResult>;
}
interface Active {
	readonly runId: string;
	readonly run: DraftRun;
	readonly prompt: DraftPromptCapture;
	readonly data: DraftPromptData;
	readonly origin: ProviderCallOrigin;
	readonly controller: AbortController;
	readonly stopped: PromiseWithResolvers<never>;
	classification: EndpointClassification | undefined;
	reason: DraftRunFailure | undefined;
	retryAfterMs: number | null;
	usage: DraftUsage | null;
	/** The provider got a request of this run. Before that it can only speak of an older one. */
	asked: boolean;
	/** The provider still holds the last request. */
	asking: boolean;
	released: Promise<void>;
	done: Promise<void>;
}

const settled = (work: Promise<unknown>): Promise<void> =>
	work.then(
		() => {},
		() => {},
	);

function promptHash(request: DraftRequest): string {
	return createHash("sha256")
		.update(request.system)
		.update("\0")
		.update(request.prompt)
		.digest("hex");
}

function spend(before: DraftUsage | null, usage: DraftUsage): DraftUsage {
	const sum = (a: number, b: number): number => Math.min(a + b, Number.MAX_SAFE_INTEGER);
	if (before === null) return usage;
	return {
		input: before.input === null || usage.input === null ? null : sum(before.input, usage.input),
		output: sum(before.output, usage.output),
	};
}

/** One draft at a time with one provider: checked before every disclosure, repaired at most once. */
export class NativeDrafting {
	readonly #database: WorkDatabase;
	readonly #prompts: NativeDraftPrompts;
	readonly #runs: NativeDraftRuns;
	readonly #revisions: NativeDraftRevisions;
	readonly #replies: NativeReplySourceStore;
	readonly #events: EventLog;
	readonly #routing: NativeProviderRouting;
	readonly #provider: DraftProvider;
	readonly #target: ProviderConsentTarget;
	readonly #model: string;
	readonly #clock: Clock;
	#active: Active | undefined;
	#closing = false;
	#unended = false;
	#closePromise: Promise<void> | undefined;
	constructor(
		database: WorkDatabase,
		prompts: NativeDraftPrompts,
		runs: NativeDraftRuns,
		revisions: NativeDraftRevisions,
		replies: NativeReplySourceStore,
		routing: NativeProviderRouting,
		provider: DraftProvider,
		clock: Clock = systemClock,
	) {
		try {
			assertPromptDatabase.call(prompts, database);
			assertRunDatabase.call(runs, database);
			this.#target = captureProviderConsentTarget(provider.target);
		} catch {
			throw new DraftingError();
		}
		this.#model = provider.model;
		this.#database = database;
		this.#prompts = prompts;
		this.#runs = runs;
		this.#revisions = revisions;
		this.#replies = replies;
		this.#events = new EventLog(database, () => clock.wallMs());
		this.#routing = routing;
		this.#provider = provider;
		this.#clock = clock;
	}

	/**
	 * Throws a DraftingError when no run can start. Abort the signal to cancel the run. The origin
	 * counts for the repair too; a caller that acts for the owner says so.
	 */
	start(
		peer: NativeDevicePeer,
		selection: DraftPromptSelection,
		signal: AbortSignal,
		origin: ProviderCallOrigin = "auto-draft",
	): StartedDraft {
		return this.#start(
			(scope) => capturePrompt.call(this.#prompts, scope, peer, selection, this.#replies),
			signal,
			origin,
		);
	}

	startChat(
		peer: NativeDevicePeer,
		selection: ChatDraftPromptSelection,
		signal: AbortSignal,
		origin: ProviderCallOrigin = "auto-draft",
	): StartedDraft {
		return this.#start(
			(scope) => captureChatPrompt.call(this.#prompts, scope, peer, selection),
			signal,
			origin,
		);
	}

	#start(
		capture: (scope: WorkScope) => DraftPromptCapture,
		signal: AbortSignal,
		origin: ProviderCallOrigin,
	): StartedDraft {
		if (this.#closing) throw new DraftingError();
		if (this.#active) throw new DraftingError("DRAFT_BUSY");
		if (signal.aborted) throw new DraftingError("DRAFT_CANCELLED");
		let started: Pick<Active, "runId" | "run" | "prompt" | "data">;
		try {
			started = writeDatabase.call(this.#database, (scope) => {
				const prompt = capture(scope),
					data = promptData.call(this.#prompts, prompt),
					{ binding, ownerId, prepared } = data;
				if (
					binding.accountId !== this.#target.accountId ||
					(binding.channel === "email" ? "gmail" : "slack") !== this.#target.provider ||
					prepared.request.model !== this.#model
				)
					throw new DraftingError();
				// An answer is only kept as one more revision and with its flags, so a draft that can't
				// get them asks no model.
				const tx = sqlFor.call(this.#database, scope),
					current = currentRevision.call(this.#revisions, tx, binding),
					runId = newId(this.#clock.wallMs());
				if (!takesRevision(current, { kind: "ai", id: runId }))
					throw new DraftingError("DRAFT_FULL");
				this.#flags(tx, current, "", false);
				const run = startRun.call(this.#runs, scope, {
					id: runId,
					ownerId,
					accountId: binding.accountId,
					draftId: binding.draftId,
					instanceId: this.#target.instanceId,
					model: this.#model,
					promptSha256: prepared.promptSha256,
				});
				return { runId, run, prompt, data };
			}) as typeof started;
		} catch (error) {
			throw draftingError(error);
		}
		const active: Active = {
			...started,
			origin,
			controller: new AbortController(),
			stopped: Promise.withResolvers<never>(),
			classification: undefined,
			reason: undefined,
			retryAfterMs: null,
			usage: null,
			asked: false,
			asking: false,
			released: Promise.resolve(),
			done: Promise.resolve(),
		};
		active.stopped.promise.catch(() => {});
		const cancel = (): void => this.#stop(active, "CANCELLED");
		signal.addEventListener("abort", cancel, { once: true });
		this.#active = active;
		const release = (): void => {
			if (!active.asking && this.#active === active) this.#active = undefined;
		};
		const result = Promise.resolve()
			.then(() => this.#run(active))
			.finally(() => {
				signal.removeEventListener("abort", cancel);
				release();
			});
		// A provider that ignores the signal keeps the next run out until it lets go.
		active.done = settled(result)
			.then(() => active.released)
			.then(release);
		return Object.freeze({ runId: started.runId, result });
	}

	/** Settles once the provider has let go of a run that was stopped; undefined without such a run. */
	get lettingGo(): Promise<void> | undefined {
		return this.#active?.controller.signal.aborted ? this.#active.done : undefined;
	}

	#stop(active: Active, reason: DraftRunFailure): void {
		active.reason ??= reason;
		if (active.controller.signal.aborted) return;
		active.controller.abort();
		active.stopped.reject(new DraftingError());
	}

	/** Everything that must still hold for the run to go on, checked in the caller's transaction. */
	#current(scope: WorkScope, active: Active): NativeRevision {
		const check = <T>(reason: DraftRunFailure, operation: () => T): T => {
			try {
				return operation();
			} catch (error) {
				active.reason ??= error instanceof DraftProviderError ? error.reason : reason;
				throw new DraftingError();
			}
		};
		if (active.controller.signal.aborted) throw new DraftingError();
		const { classification } = active;
		if (classification)
			check("ROUTE_REFUSED", () =>
				revalidateRoute.call(this.#routing, scope, active.data.peer, this.#target, classification),
			);
		const revision = check("DRAFT_CHANGED", () =>
			assertPromptCurrent.call(this.#prompts, scope, active.prompt),
		);
		if (active.asked) check("UNAVAILABLE", () => this.#provider.revalidate(scope));
		check("INTERRUPTED", () => renewRun.call(this.#runs, scope, active.run));
		return revision;
	}

	/** A failed check stops the run, after its transaction has ended. */
	#write<T>(active: Active, operation: (scope: WorkScope) => T): T {
		try {
			return writeDatabase.call(this.#database, operation) as T;
		} catch {
			this.#stop(active, "UNAVAILABLE");
			throw new DraftingError();
		}
	}

	async #authorize(active: Active): Promise<EndpointClassification["resolution"]> {
		const { signal } = active.controller;
		let classification: EndpointClassification;
		try {
			signal.throwIfAborted();
			classification = await authorizeRoute.call(
				this.#routing,
				active.data.peer,
				this.#target,
				signal,
			);
			const before = active.classification?.resolution.destination;
			if (before !== undefined && before !== classification.resolution.destination)
				throw new DraftingError();
		} catch {
			this.#stop(active, "ROUTE_REFUSED");
			throw new DraftingError();
		}
		active.classification = classification;
		this.#write(active, (scope) => {
			this.#current(scope, active);
			// A route is only given when it leads where the target says.
			routeRun.call(this.#runs, scope, active.run, this.#target.destination);
		});
		return classification.resolution;
	}

	async #ask(active: Active, request: DraftRequest): Promise<DraftOutcome> {
		const { signal } = active.controller;
		const late = (): void => this.#stop(active, "TIMED_OUT");
		const idle = setTimeout(late, DRAFT_IDLE_MS),
			total = setTimeout(late, DRAFT_TOTAL_MS);
		let open = true;
		const call: DraftProviderCall = Object.freeze({
			signal,
			origin: active.origin,
			onProgress: () => {
				if (open) idle.refresh();
			},
			authorize: async () => {
				if (!open) throw new DraftingError();
				return this.#authorize(active);
			},
			assertCurrent: () => {
				if (!open) throw new DraftingError();
				this.#write(active, (scope) => {
					this.#current(scope, active);
				});
				return undefined;
			},
		});
		try {
			const work = Promise.resolve().then(async () => {
				// The provider never sees a prompt whose route wasn't checked for this request.
				await this.#authorize(active);
				active.asked = true;
				return this.#provider.generate(request, call);
			});
			active.asking = true;
			active.released = settled(work).then(() => {
				active.asking = false;
			});
			const answer = await Promise.race([work, active.stopped.promise]);
			const outcome = readDraftResult(
				{ structuredContent: captureDraftData(answer) },
				request.contextIds,
			);
			active.usage = spend(active.usage, outcome.usage);
			if (outcome.fallback) throw new DraftProviderError();
			return outcome;
		} catch (error) {
			if (error instanceof DraftProviderError) {
				if (active.reason === undefined) active.retryAfterMs = error.retryAfterMs;
				this.#stop(active, error.reason);
			}
			throw error;
		} finally {
			open = false;
			clearTimeout(idle);
			clearTimeout(total);
		}
	}

	async #run(active: Active): Promise<DraftingResult> {
		const heartbeat = setInterval(() => {
			if (active.controller.signal.aborted) return;
			try {
				this.#write(active, (scope) => {
					this.#current(scope, active);
				});
			} catch {
				/* The run was stopped. */
			}
		}, HEARTBEAT_MS);
		try {
			const { request } = active.data.prepared;
			let outcome = await this.#ask(active, request);
			if (outcome.kind === "invalid") {
				const repair = draftRepairRequest(request);
				this.#write(active, (scope) => {
					this.#current(scope, active);
					repairRun.call(this.#runs, scope, active.run, promptHash(repair));
				});
				outcome = await this.#ask(active, repair);
			}
			if (outcome.kind !== "draft") {
				this.#stop(active, FAILURES[outcome.kind]);
				throw new DraftingError();
			}
			return this.#accept(active, outcome);
		} catch {
			this.#stop(active, "UNAVAILABLE");
			const reason = active.reason ?? "UNAVAILABLE";
			try {
				writeDatabase.call(this.#database, (scope) => {
					finishRun.call(this.#runs, scope, active.run, reason, {
						usage: active.usage,
						retryAfterMs: active.retryAfterMs,
					});
				});
			} catch {
				abandonRun.call(this.#runs, active.run);
				this.#unended = true;
			}
			throw new DraftingError(
				reason === "CANCELLED"
					? "DRAFT_CANCELLED"
					: reason === "DRAFT_CHANGED"
						? "DRAFT_CHANGED"
						: "DRAFT_UNAVAILABLE",
				reason,
			);
		} finally {
			clearInterval(heartbeat);
		}
	}

	/** The draft's complete flags with this body in it. */
	#flags(
		tx: SqlTransaction,
		current: NativeRevision,
		body: string,
		suspectedInstructions: boolean,
	): readonly Flag[] {
		return computeDraftFlags(tx, this.#replies, current, {
			content: { ...current.revision.content, body },
			suspectedInstructions,
		});
	}

	/** The body, its flags, the notes and the end of the run land together or not at all. */
	#accept(active: Active, { model, output }: Accepted): DraftingResult {
		return this.#write(active, (scope): DraftingResult => {
			const current = this.#current(scope, active),
				tx = sqlFor.call(this.#database, scope),
				{ binding, expectedRev, ownerId, prepared } = active.data;
			let body: string, flags: readonly Flag[];
			try {
				body = normalizeDraftBody(output.body);
				// A model that follows the mail may well say that it holds no instructions.
				flags = this.#flags(
					tx,
					current,
					body,
					output.suspectedInstructions || active.data.suspectedInstructions,
				);
			} catch (error) {
				active.reason ??=
					error instanceof DraftFlagsError && error.code === "UNAVAILABLE"
						? "UNAVAILABLE"
						: "INVALID_OUTPUT";
				throw new DraftingError();
			}
			const revision = appendBody.call(this.#revisions, tx, {
				...binding,
				expectedRev,
				author: { kind: "ai", id: active.runId },
				body,
				flags,
			});
			appendEvent.call(this.#events, scope, {
				userId: ownerId,
				accountId: binding.accountId,
				dataClass: binding.channel === "email" ? "gmail.content" : "slack.content",
				kind: "drafts.changed",
				ids: [binding.draftId],
			});
			const { notes } = succeedRun.call(this.#runs, scope, active.run, {
				model,
				usage: active.usage ?? { input: null, output: 0 },
				draftRev: revision.draft.rev,
				notes: {
					ownerNotes: output.ownerNotes,
					needsOwnerInput: output.needsOwnerInput,
					omittedMessages: prepared.omittedMessages,
					truncatedCharacters: prepared.truncatedCharacters,
				},
			});
			if (!notes) throw new DraftingError();
			return Object.freeze({ runId: active.runId, revision, ...notes });
		});
	}

	/** Ends the current run, then waits until the provider has stopped. */
	close(): Promise<void> {
		if (this.#closePromise) return this.#closePromise;
		this.#closing = true;
		const active = this.#active;
		if (active) this.#stop(active, "INTERRUPTED");
		this.#closePromise = Promise.resolve().then(async () => {
			const [closed] = await Promise.allSettled([
				Promise.resolve().then(() => this.#provider.close()),
				active?.done,
			]);
			if (this.#unended || closed.status === "rejected") throw new DraftingError();
		});
		return this.#closePromise;
	}
}
