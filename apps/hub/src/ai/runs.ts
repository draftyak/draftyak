import { validateDraftOutput } from "@draftyak/protocol/draft-output";
import type { RoutingDestination } from "@draftyak/protocol/entities/routing";
import { canonicalize } from "@draftyak/protocol/jcs";
import { captureDraftData } from "../drafts/revisions.ts";
import { WorkDatabase, type WorkScope } from "../jobs/database.ts";
import { type JobLease, JobQueue } from "../jobs/queue.ts";
import { fields, id, integer } from "../jobs/values.ts";
import { type Clock, systemClock } from "../kernel/clock.ts";
import { assertStoreTransaction, type HubStore } from "../store/store.ts";
import { DraftingError, draftingError } from "./errors.ts";
import type { DraftProviderFailure } from "./provider.ts";

declare const runHandle: unique symbol;
export interface DraftRun {
	readonly [runHandle]: true;
}
export type DraftDestination = Extract<
	RoutingDestination,
	"local" | "local-network" | "cloud-no-train" | "cloud" | "cloud-consumer-plan"
>;
export type DraftRunState = "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
export type DraftRunFailure =
	| "INVALID_OUTPUT"
	| "REFUSED"
	| "TRUNCATED"
	| "UNEXPECTED"
	| DraftProviderFailure
	| "ROUTE_REFUSED"
	| "DRAFT_CHANGED"
	| "INTERRUPTED"
	| "CANCELLED";
export interface DraftUsage {
	readonly input: number | null;
	readonly output: number;
}
/** What the owner is told about a draft: the model's notes, and what the model wasn't shown. */
export interface DraftNotes {
	readonly ownerNotes: string;
	readonly needsOwnerInput: readonly string[];
	/** Left out of the prompt: the oldest of a long thread, and mail that the recipients don't have. */
	readonly omittedMessages: number;
	/** Characters cut from the messages that are in it. */
	readonly truncatedCharacters: number;
}
export interface DraftRunStart {
	readonly id: string;
	readonly ownerId: string;
	readonly accountId: string;
	readonly draftId: string;
	readonly instanceId: string;
	readonly model: string;
	readonly promptSha256: string;
}
/** Content-free but for the model's notes to the owner. It never holds prompt text. */
export interface DraftRunRecord extends DraftRunStart {
	readonly state: DraftRunState;
	readonly reason: DraftRunFailure | null;
	readonly attempts: 1 | 2;
	readonly repairPromptSha256: string | null;
	readonly destination: DraftDestination | null;
	readonly answerModel: string | null;
	readonly usage: DraftUsage | null;
	readonly retryAt: number | null;
	readonly draftRev: number | null;
	readonly notes: DraftNotes | null;
	readonly startedAt: number;
	readonly finishedAt: number | null;
}
interface Running extends DraftRunStart {
	readonly owner: NativeDraftRuns;
	lease: JobLease;
}
interface Row {
	readonly id: string;
	readonly owner_id: string;
	readonly account_id: string;
	readonly draft_id: string;
	readonly instance_id: string;
	readonly destination: string | null;
	readonly model: string;
	readonly answer_model: string | null;
	readonly prompt_sha256: string;
	readonly repair_prompt_sha256: string | null;
	readonly state: string;
	readonly attempts: number;
	readonly reason: string | null;
	readonly retry_at: number | null;
	readonly input_tokens: number | null;
	readonly output_tokens: number | null;
	readonly draft_rev: number | null;
	readonly notes: string | null;
	readonly started_at: number;
	readonly finished_at: number | null;
}

const NOTES_BYTES = 16_384;
const HASH = /^[a-f0-9]{64}$/;
const MODEL = /^[!-~]{1,256}$/;
const DESTINATIONS: ReadonlySet<unknown> = new Set<DraftDestination>([
	"local",
	"local-network",
	"cloud-no-train",
	"cloud",
	"cloud-consumer-plan",
]);
// A corrupt oversized value reads as null, which the checks below refuse.
const text = (column: string, bytes: number): string =>
	`CASE WHEN length(CAST(${column} AS BLOB))<=${bytes} THEN ${column} END AS ${column}`;
const RUN = `SELECT ${[
	...["id", "owner_id", "account_id", "draft_id", "instance_id"].map((name) => text(name, 26)),
	...["model", "answer_model"].map((name) => text(name, 256)),
	...["prompt_sha256", "repair_prompt_sha256"].map((name) => text(name, 64)),
	text("notes", NOTES_BYTES),
	"destination,state,attempts,reason,retry_at,input_tokens,output_tokens,draft_rev,started_at,finished_at",
].join(",")} FROM main.draft_runs`;

const running = new WeakMap<DraftRun, Running>();
// Runs this process started. Any other unfinished run was cut off by a restart.
const live = new WeakMap<HubStore, Set<string>>();
const sqlFor = WorkDatabase.prototype.sql;
const abortScope = WorkDatabase.prototype.abort;
const enqueue = JobQueue.prototype.enqueue;
const claim = JobQueue.prototype.claim;
const renew = JobQueue.prototype.renew;
const complete = JobQueue.prototype.complete;
const cancel = JobQueue.prototype.cancel;
const getJob = JobQueue.prototype.get;
const watchJobs = JobQueue.prototype.watch;
const assertQueueDatabase = JobQueue.prototype.assertDatabase;

function hash(value: unknown): string {
	if (typeof value !== "string" || value.length !== 64 || !HASH.test(value))
		throw new DraftingError();
	return value;
}
function model(value: unknown): string {
	if (typeof value !== "string" || value.length > 256 || !MODEL.test(value))
		throw new DraftingError();
	return value;
}
function notes(value: unknown): DraftNotes {
	const part = fields(captureDraftData(value), [
		"ownerNotes",
		"needsOwnerInput",
		"omittedMessages",
		"truncatedCharacters",
	]);
	const checked = validateDraftOutput({
		body: "",
		ownerNotes: part.ownerNotes,
		needsOwnerInput: part.needsOwnerInput,
		suspectedInstructions: false,
		contextRefs: [],
	});
	if (!checked.ok) throw new DraftingError();
	return Object.freeze({
		ownerNotes: checked.output.ownerNotes,
		needsOwnerInput: Object.freeze([...checked.output.needsOwnerInput]),
		omittedMessages: integer(part.omittedMessages),
		truncatedCharacters: integer(part.truncatedCharacters),
	});
}
function record(row: Row): DraftRunRecord {
	const optional = <T>(value: T | null, check: (value: T) => T): T | null =>
		value === null ? null : check(value);
	if (
		(row.attempts !== 1 && row.attempts !== 2) ||
		(row.destination !== null && !DESTINATIONS.has(row.destination)) ||
		(row.state === "SUCCEEDED") !== (row.notes !== null)
	)
		throw new DraftingError();
	return Object.freeze({
		id: id(row.id),
		ownerId: id(row.owner_id),
		accountId: id(row.account_id),
		draftId: id(row.draft_id),
		instanceId: id(row.instance_id),
		model: model(row.model),
		promptSha256: hash(row.prompt_sha256),
		state: row.state as DraftRunState,
		reason: row.reason as DraftRunFailure | null,
		attempts: row.attempts,
		repairPromptSha256: optional(row.repair_prompt_sha256, hash),
		destination: row.destination as DraftDestination | null,
		answerModel: optional(row.answer_model, model),
		usage:
			row.output_tokens === null
				? null
				: Object.freeze({
						input: optional(row.input_tokens, integer),
						output: integer(row.output_tokens),
					}),
		retryAt: optional(row.retry_at, integer),
		draftRev: optional(row.draft_rev, integer),
		notes: row.notes === null ? null : notes(JSON.parse(row.notes)),
		startedAt: integer(row.started_at),
		finishedAt: optional(row.finished_at, integer),
	});
}

/** One leased job and one encrypted row per request for a draft. */
export class NativeDraftRuns {
	readonly #store: HubStore;
	readonly #database: WorkDatabase;
	readonly #queue: JobQueue;
	readonly #clock: Clock;
	readonly #live: Set<string>;
	constructor(
		store: HubStore,
		database: WorkDatabase,
		queue: JobQueue,
		clock: Clock = systemClock,
	) {
		assertQueueDatabase.call(queue, database);
		this.#store = store;
		this.#database = database;
		this.#queue = queue;
		this.#clock = clock;
		this.#live = live.get(store) ?? new Set();
		live.set(store, this.#live);
	}
	assertDatabase(database: WorkDatabase): void {
		if (database !== this.#database) throw new DraftingError();
	}
	#state(handle: DraftRun): Running {
		const state = running.get(handle);
		if (!state || state.owner !== this) throw new DraftingError();
		return state;
	}
	#mutate<T>(scope: WorkScope, operation: () => T): T {
		try {
			assertStoreTransaction(this.#store, sqlFor.call(this.#database, scope));
			return operation();
		} catch (error) {
			try {
				abortScope.call(this.#database, scope);
			} catch {
				/* Already refused. */
			}
			throw draftingError(error);
		}
	}
	#row(scope: WorkScope, state: Running): DraftRunRecord {
		const row = sqlFor.call(this.#database, scope).get<Row>(`${RUN} WHERE id=?`, [state.id]);
		const value = row && record(row);
		if (
			value?.state !== "RUNNING" ||
			value.ownerId !== state.ownerId ||
			value.accountId !== state.accountId ||
			value.draftId !== state.draftId ||
			value.instanceId !== state.instanceId ||
			value.model !== state.model ||
			value.promptSha256 !== state.promptSha256
		)
			throw new DraftingError();
		return value;
	}
	#update(
		scope: WorkScope,
		runId: string,
		set: string,
		values: readonly (string | number | null)[],
	) {
		if (
			sqlFor
				.call(this.#database, scope)
				.run(`UPDATE main.draft_runs SET ${set} WHERE id=? AND state='RUNNING'`, [...values, runId])
				.changes !== 1
		)
			throw new DraftingError();
	}
	/** Ends the runs a restart cut off. They are not repeated. */
	recover(scope: WorkScope): number {
		return this.#mutate(scope, () => {
			const open = sqlFor
				.call(this.#database, scope)
				.all<{ id: string }>("SELECT id FROM main.draft_runs WHERE state='RUNNING'")
				.map((row) => id(row.id));
			for (const known of this.#live) if (!open.includes(known)) this.#live.delete(known);
			const interrupted = open.filter((runId) => !this.#live.has(runId));
			for (const runId of interrupted) {
				cancel.call(this.#queue, scope, runId);
				this.#update(scope, runId, "state='FAILED',reason='INTERRUPTED',finished_at=?", [
					integer(this.#clock.wallMs()),
				]);
			}
			return interrupted.length;
		});
	}
	/** Whether the account's one job is a draft run. */
	#atWork(scope: WorkScope, accountId: string): boolean {
		const sql = sqlFor.call(this.#database, scope);
		const run = "SELECT 1 FROM main.draft_runs WHERE account_id=? AND state='RUNNING'";
		return sql.get(run, [accountId]) !== undefined;
	}
	/** Calls `changed` whenever a job of the account has ended, until the returned function is called. */
	watch(accountId: string, changed: () => void): () => void {
		return watchJobs.call(this.#queue, accountId, changed);
	}
	start(scope: WorkScope, input: DraftRunStart): DraftRun {
		return this.#mutate(scope, () => {
			const run: DraftRunStart = {
				id: id(input.id),
				ownerId: id(input.ownerId),
				accountId: id(input.accountId),
				draftId: id(input.draftId),
				instanceId: id(input.instanceId),
				model: model(input.model),
				promptSha256: hash(input.promptSha256),
			};
			this.recover(scope);
			enqueue.call(this.#queue, scope, {
				id: run.id,
				accountId: run.accountId,
				ownerId: run.ownerId,
				kind: "draft",
				refId: run.draftId,
				maxAttempts: 1,
			});
			const lease = claim.call(this.#queue, scope, run.accountId, run.id);
			if (!lease)
				throw new DraftingError(this.#atWork(scope, run.accountId) ? "DRAFT_BUSY" : "ACCOUNT_BUSY");
			sqlFor
				.call(this.#database, scope)
				.run(
					"INSERT INTO main.draft_runs(id,owner_id,account_id,draft_id,instance_id,model,prompt_sha256,state,attempts,started_at) VALUES(?,?,?,?,?,?,?,'RUNNING',1,?)",
					[
						run.id,
						run.ownerId,
						run.accountId,
						run.draftId,
						run.instanceId,
						run.model,
						run.promptSha256,
						integer(this.#clock.wallMs()),
					],
				);
			const handle = Object.freeze(Object.create(null)) as DraftRun;
			running.set(handle, { ...run, owner: this, lease });
			this.#row(scope, this.#state(handle));
			this.#live.add(run.id);
			return handle;
		});
	}
	/** Records where the run's requests go. A later request may not go elsewhere. */
	route(scope: WorkScope, handle: DraftRun, destination: DraftDestination): void {
		this.#mutate(scope, () => {
			const state = this.#state(handle),
				{ destination: before } = this.#row(scope, state);
			if (before !== null && before !== destination) throw new DraftingError();
			this.#update(scope, state.id, "destination=?", [destination]);
		});
	}
	renew(scope: WorkScope, handle: DraftRun): void {
		this.#mutate(scope, () => {
			const state = this.#state(handle);
			this.#row(scope, state);
			// The queue never revives a consumed lease, not even after a rollback.
			state.lease = renew.call(this.#queue, scope, state.lease);
		});
	}
	repair(scope: WorkScope, handle: DraftRun, promptSha256: string): void {
		this.#mutate(scope, () => {
			const state = this.#state(handle);
			if (this.#row(scope, state).attempts !== 1) throw new DraftingError();
			state.lease = renew.call(this.#queue, scope, state.lease);
			this.#update(scope, state.id, "attempts=2,repair_prompt_sha256=?", [hash(promptSha256)]);
		});
	}
	succeed(
		scope: WorkScope,
		handle: DraftRun,
		result: {
			readonly model: string;
			readonly usage: DraftUsage;
			readonly draftRev: number;
			readonly notes: DraftNotes;
		},
	): DraftRunRecord {
		return this.#mutate(scope, () => {
			const state = this.#state(handle);
			this.#row(scope, state);
			complete.call(this.#queue, scope, state.lease);
			this.#update(
				scope,
				state.id,
				"state='SUCCEEDED',answer_model=?,input_tokens=?,output_tokens=?,draft_rev=?,notes=?,finished_at=?",
				[
					model(result.model),
					result.usage.input === null ? null : integer(result.usage.input),
					integer(result.usage.output),
					integer(result.draftRev, 1),
					canonicalize(notes(result.notes)),
					integer(this.#clock.wallMs()),
				],
			);
			return this.#ended(scope, state);
		});
	}
	/** Ends a run without a draft. It works after the lease was lost, too. */
	finish(
		scope: WorkScope,
		handle: DraftRun,
		reason: DraftRunFailure,
		{
			usage = null,
			retryAfterMs = null,
		}: {
			readonly usage?: DraftUsage | null;
			readonly retryAfterMs?: number | null;
		} = {},
	): DraftRunRecord {
		return this.#mutate(scope, () => {
			const state = this.#state(handle),
				at = integer(this.#clock.wallMs());
			this.#row(scope, state);
			const job = getJob.call(this.#queue, scope, state.id);
			if (job?.kind !== "draft" || job.refId !== state.draftId || job.state === "SUCCEEDED")
				throw new DraftingError();
			cancel.call(this.#queue, scope, state.id);
			this.#update(
				scope,
				state.id,
				"state=?,reason=?,input_tokens=?,output_tokens=?,retry_at=?,finished_at=?",
				[
					reason === "CANCELLED" ? "CANCELLED" : "FAILED",
					reason,
					usage === null || usage.input === null ? null : integer(usage.input),
					usage === null ? null : integer(usage.output),
					retryAfterMs === null ? null : at + integer(retryAfterMs),
					at,
				],
			);
			return this.#ended(scope, state);
		});
	}
	/** For a run that couldn't be ended: the next recovery ends it like one that a restart cut off. */
	abandon(handle: DraftRun): void {
		this.#live.delete(this.#state(handle).id);
	}
	#ended(scope: WorkScope, state: Running): DraftRunRecord {
		const row = sqlFor.call(this.#database, scope).get<Row>(`${RUN} WHERE id=?`, [state.id]);
		if (!row) throw new DraftingError();
		return record(row);
	}
	/** Another owner's run reads like one that doesn't exist. */
	read(scope: WorkScope, ownerId: string, runId: string): DraftRunRecord | undefined {
		return this.#mutate(scope, () => {
			const row = sqlFor
				.call(this.#database, scope)
				.get<Row>(`${RUN} WHERE id=? AND owner_id=?`, [id(runId), id(ownerId)]);
			return row && record(row);
		});
	}
}
