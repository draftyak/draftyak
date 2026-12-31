import type { MessageRef, SyncRequest } from "@draftyak/protocol/channel-v1";
import { PluginErrorCode } from "@draftyak/protocol/errors";
import type { NativeAccounts } from "../../accounts/records.ts";
import type { DeviceRegistry } from "../../identity/devices.ts";
import { WorkDatabase, type WorkScope } from "../../jobs/database.ts";
import { JOB_MAX_RETRY_MS, type JobQueue } from "../../jobs/queue.ts";
import { fields, integer } from "../../jobs/values.ts";
import { type TimerClock, withDeadline } from "../../kernel/clock.ts";
import type { JsonMemberWriter } from "../../plugins/broker/blob/projection.ts";
import type { SqlTransaction } from "../../store/store.ts";
import type { MetadataAccountRef, NativeMetadataStore } from "../../sync/apply.ts";
import { NativeSyncCursors } from "../../sync/cursors.ts";
import { NativeSyncEngine } from "../../sync/engine.ts";
import { NativeSyncPages } from "../../sync/pages.ts";
import { GMAIL_MAX_CALL_UNITS, GmailReadBudget } from "./sync-budget.ts";

export interface GmailChannelError {
	readonly code: PluginErrorCode;
	readonly retryAfterMs?: number;
}

/** `units` is what the call's provider reads cost, when the host counted them. */
export type GmailChannelReply =
	| { readonly kind: "result"; readonly value: unknown; readonly units?: number }
	| { readonly kind: "error"; readonly error: GmailChannelError; readonly units?: number };

export interface GmailChannelCall {
	readonly account: MetadataAccountRef;
	/** The account's one running sync job, for which the provider reads are made. */
	readonly jobId: string;
	readonly signal: AbortSignal;
}

export interface GmailBodyCall extends GmailChannelCall {
	readonly message: Extract<MessageRef, { kind: "email" }>;
	/** Opens the only place this call may save the raw message to, as its response arrives. */
	readonly openRaw: () => JsonMemberWriter;
}

/**
 * The account's installed channel plugin. The plugin alone reads Gmail's responses; the hub sees
 * only the tool's own result, which stays untrusted.
 */
export interface GmailChannelPort {
	sync(call: GmailChannelCall & { readonly request: SyncRequest }): Promise<GmailChannelReply>;
	/** The result names the reference that the call's `openRaw` writer committed. */
	body(call: GmailBodyCall): Promise<GmailChannelReply>;
}

export interface GmailSyncServices {
	readonly database: WorkDatabase;
	readonly accounts: NativeAccounts;
	readonly jobs: JobQueue;
	readonly metadata: NativeMetadataStore;
	readonly cursors: NativeSyncCursors;
	readonly engine: NativeSyncEngine;
	readonly pages: NativeSyncPages;
	readonly clock: TimerClock;
	readonly budget: GmailReadBudget;
	readonly channel: GmailChannelPort;
}

export interface GmailSyncServicesOptions {
	readonly database: WorkDatabase;
	readonly accounts: NativeAccounts;
	readonly devices: DeviceRegistry;
	readonly jobs: JobQueue;
	readonly metadata: NativeMetadataStore;
	readonly clock: TimerClock;
	readonly channel: GmailChannelPort;
	/** The hub's own journal of scans, when others use it too; a new one is made when left out. */
	readonly scans?: Pick<GmailSyncServices, "cursors" | "engine" | "pages">;
	/** Shared with every other reader of these accounts; a new one is made when it is left out. */
	readonly budget?: GmailReadBudget;
}

export function gmailSyncServices(options: GmailSyncServicesOptions): GmailSyncServices {
	const { database, accounts, devices, jobs, metadata, clock, channel, scans } = options;
	const cursors =
		scans?.cursors ?? new NativeSyncCursors(database, metadata, devices, jobs, accounts, clock);
	return Object.freeze({
		database,
		accounts,
		jobs,
		metadata,
		cursors,
		engine:
			scans?.engine ?? new NativeSyncEngine(database, accounts, jobs, cursors, clock, metadata),
		pages: scans?.pages ?? new NativeSyncPages(database, metadata, cursors, jobs),
		clock,
		budget: options.budget ?? new GmailReadBudget(clock),
		channel,
	});
}

const write = WorkDatabase.prototype.write;
const sqlFor = WorkDatabase.prototype.sql;

/** One short native write. An error anywhere in it rolls all of it back. */
export function transact<T>(
	database: WorkDatabase,
	work: (scope: WorkScope, sql: SqlTransaction) => T,
): T {
	return write.call(database, (scope) => work(scope, sqlFor.call(database, scope))) as T;
}

export function sameGmailAccount(
	left: MetadataAccountRef,
	right: MetadataAccountRef | undefined,
): boolean {
	return (
		right !== undefined &&
		left.accountId === right.accountId &&
		left.generation === right.generation &&
		left.pluginInstanceId === right.pluginInstanceId &&
		left.ownerEpoch === right.ownerEpoch &&
		left.mode === right.mode
	);
}

export type GmailCallOutcome =
	| GmailChannelReply
	/** The job, the account or the scan is no longer the one the call was made for. */
	| { readonly kind: "stale" }
	| { readonly kind: "cancelled" };

export interface GmailCallOptions {
	readonly clock: TimerClock;
	/** How long the call may take, or with `totalMs` how long it may go without progress. */
	readonly deadlineMs: number;
	/** The end of a call that keeps making progress. */
	readonly totalMs?: number;
	readonly signal: AbortSignal;
	/** Extends the job's lease, and throws once the call's result could no longer be stored. */
	readonly renew: () => void;
	readonly call: (signal: AbortSignal, progressed: () => void) => Promise<GmailChannelReply>;
}

const RENEW_MS = 10_000;
const DRAIN_MS = 5_000;
const TRANSIENT: GmailCallOutcome = Object.freeze({
	kind: "error",
	error: Object.freeze({ code: "TRANSIENT" }),
});
const STALE: GmailCallOutcome = Object.freeze({ kind: "stale" });
const CANCELLED: GmailCallOutcome = Object.freeze({ kind: "cancelled" });

/** Copies a reply without running anything in it; an unusable one is an ordinary failed call. */
function outcome(raw: unknown): GmailCallOutcome {
	try {
		const reply = fields(raw, ["kind"], ["value", "error", "units"]);
		const units =
			reply.units === undefined ? {} : { units: integer(reply.units, 0, GMAIL_MAX_CALL_UNITS) };
		if (reply.kind === "result" && Object.hasOwn(reply, "value"))
			return Object.freeze({ kind: "result", value: reply.value, ...units });
		if (reply.kind !== "error") return TRANSIENT;
		const error = fields(reply.error, ["code"], ["retryAfterMs", "detail"]);
		const code = PluginErrorCode.parse(error.code);
		const retryAfterMs =
			error.retryAfterMs === undefined
				? {}
				: { retryAfterMs: Math.min(integer(error.retryAfterMs), JOB_MAX_RETRY_MS) };
		return Object.freeze({
			kind: "error",
			error: Object.freeze({ code, ...retryAfterMs }),
			...units,
		});
	} catch {
		return TRANSIENT;
	}
}

/**
 * Makes one plugin call while its job's lease stays alive. Once the call is cancelled, out of
 * date or late, its result is dropped and only its end is still waited for.
 */
export async function runGmailCall(options: GmailCallOptions): Promise<GmailCallOutcome> {
	const { clock, deadlineMs, totalMs = deadlineMs, signal, renew, call } = options;
	if (signal.aborted) return CANCELLED;
	const controller = new AbortController();
	const started = clock.monotonicMs();
	let movedAt = started;
	const progressed = (): void => {
		movedAt = clock.monotonicMs();
	};
	const reply = Promise.resolve()
		.then(() => call(controller.signal, progressed))
		.then(outcome, () => TRANSIENT);
	const end = async (result: GmailCallOutcome): Promise<GmailCallOutcome> => {
		controller.abort();
		await withDeadline(clock, DRAIN_MS, () => reply);
		return result;
	};
	for (;;) {
		const until = Math.min(started + totalMs, movedAt + deadlineMs);
		const left = Math.ceil(until - clock.monotonicMs());
		if (left <= 0) return end(TRANSIENT);
		const step = await withDeadline(clock, Math.min(RENEW_MS, left), () => reply, signal);
		if (signal.aborted) return end(CANCELLED);
		if (step.ok) return step.value;
		if (step.reason === "failed") return end(TRANSIENT);
		try {
			renew();
		} catch {
			return end(STALE);
		}
	}
}
