import { addAbortListener } from "node:events";
import { HOST_MAX_ACTIVE_REQUESTS } from "@draftyak/protocol/host-channel";
import { fields, id } from "../jobs/values.ts";
import { systemClock, type TimerClock, timeoutSignal, withDeadline } from "../kernel/clock.ts";
import { HUB_DRAIN_MS, type HubLifecycle } from "../lifecycle/state.ts";
import {
	assertStoreTransaction,
	type HubStore,
	type SqlReader,
	type SqlTransaction,
} from "../store/store.ts";
import {
	abandonNativeSendClassification,
	completeNativeGmailSendClassification,
	consumeNativeSendObservation,
	type NativeHttpSendTransport,
} from "./http-send.ts";
import type { ClaimPort, ClaimRequest, ClaimResult } from "./scheduler-ports.ts";
import {
	CLAIM_TIMEOUT_MS,
	isMonoMs,
	MIN_RETRY_MS,
	PACING_MS,
	type PlanRow,
} from "./scheduler-rules.ts";
import {
	attemptView,
	type SendAttempt,
	type SendAttemptState,
	type SendTicketStorage,
} from "./ticket-storage.ts";
import type { SendTicketLedger } from "./tickets.ts";

/**
 * Half the transport's own limit: it uses up the ticket of a request beyond that, and counts a
 * request until its cleanup has ended.
 */
const MAX_RUNNING = HOST_MAX_ACTIVE_REQUESTS / 2;
/** How long a stop lets a request run on. The rest of HUB_DRAIN_MS is for storing how it ended. */
const DRAIN_GRACE_MS = 8_000;
const PAGE_SIZE = 100;
const LEFT_SENDING = `SELECT
 CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))=26 THEN id END AS id
 FROM main.outbox WHERE state='SENDING' AND id COLLATE BINARY>?
 ORDER BY id COLLATE BINARY LIMIT ${PAGE_SIZE}`;
/** Where an attempt ends that nobody works on any more. */
const CLOSED: Partial<Record<SendAttemptState, SendAttemptState>> = {
	ISSUED: "NEEDS_REAPPROVAL",
	REDEEMED: "NEEDS_REAPPROVAL",
	SENDING: "UNKNOWN",
};
const BUSY: Extract<ClaimResult, { readonly kind: "busy" }> = Object.freeze({
	kind: "busy",
	retryInMs: MIN_RETRY_MS,
});

export type SendExecutorErrorCode =
	| "SEND_EXECUTOR_INPUT"
	| "SEND_EXECUTOR_CHANNEL"
	| "SEND_EXECUTOR_CLOCK"
	| "SEND_EXECUTOR_CLAIM"
	| "SEND_EXECUTOR_STORE"
	| "SEND_EXECUTOR_STOPPED"
	| "SEND_EXECUTOR_BUSY";
/** Fixed and content-free: no cause, address or message detail is carried. */
export class SendExecutorError extends Error {
	readonly code: SendExecutorErrorCode;
	constructor(code: SendExecutorErrorCode) {
		super(code);
		this.name = "SendExecutorError";
		this.code = code;
	}
}

export interface SendSettlementPort {
	/**
	 * Moves the attempt's outbox item out of SENDING to where the attempt ended, in the write that
	 * ended it. It runs synchronously and only through `tx`. If it throws, the attempt ends without
	 * its item, and the item is offered again after the send and at the next start.
	 */
	settle(attemptId: string, tx: SqlTransaction): void;
}
export interface SendOrder {
	/** How often this item was tried before; nothing retries yet. */
	readonly retryAttempt: number;
	/** Joins the write that stores what the request did. */
	readonly within: (tx: SqlTransaction) => void;
}
export interface ChannelSender {
	/**
	 * Sends one issued attempt's stored request at most once. The stored attempt says what happened,
	 * not the answer.
	 */
	send(attemptId: string, order: SendOrder, signal: AbortSignal): Promise<unknown>;
}
/** A due item, as the scheduler planned and checked it. */
export interface DueSend extends Pick<PlanRow, "kind" | "pacingKey"> {
	readonly claim: ClaimRequest;
}
export type SendExecution =
	/** The attempt as stored. `settled` is false while its item could not follow it. */
	| { readonly kind: "ended"; readonly attempt: SendAttempt; readonly settled: boolean }
	/** Nothing was claimed. */
	| Exclude<ClaimResult, { readonly kind: "claimed" }>;
export interface SendExecutor {
	/**
	 * Claims one item and sends it. The signal ends the wait and the claim, never a request. Throws
	 * the lifecycle's own error while the hub gives no claim permit.
	 */
	execute(due: DueSend, signal: AbortSignal): Promise<SendExecution>;
	/** When the next send with this pacing key may start, for the scheduler's plan. */
	pacingReleaseMono(key: string): number;
	/**
	 * Starts nothing any more and resolves once every running send has ended. Rejects if one still
	 * runs after HUB_DRAIN_MS; unless it ends by itself, the next start ends it.
	 */
	drain(): Promise<void>;
}
export interface SendExecutorOptions {
	readonly store: HubStore;
	readonly lifecycle: Pick<HubLifecycle, "beginClaim">;
	/** Of the same store. */
	readonly attempts: SendTicketStorage;
	readonly claims: ClaimPort;
	readonly settlement: SendSettlementPort;
	/** An item of a channel without a sender is refused before its claim. */
	readonly senders: Readonly<Partial<Record<PlanRow["kind"], ChannelSender>>>;
	readonly clock?: TimerClock;
}

/** What every executor of one store has to share. */
interface Shared {
	readonly since: number;
	/** The outbox ids in hand. */
	readonly items: Set<string>;
	/** The end of each account's last item. */
	readonly accounts: Map<string, Promise<void>>;
	readonly releases: Map<string, number>;
	running: number;
}
interface Call {
	readonly outboxId: string;
	readonly stop: AbortController;
	readonly cut: AbortController;
}
const perStore = new WeakMap<HubStore, Shared>();

function capture(raw: DueSend): DueSend {
	try {
		const { claim, kind, pacingKey } = fields(raw, ["claim", "kind", "pacingKey"]);
		if (
			(kind !== "email" && kind !== "chat") ||
			typeof pacingKey !== "string" ||
			pacingKey.length < 1 ||
			pacingKey.length > 256
		)
			throw new SendExecutorError("SEND_EXECUTOR_INPUT");
		const request = fields(claim, [
			"outboxId",
			"accountId",
			"from",
			"window",
			"second",
			"checked",
			"newestInbound",
		]);
		return Object.freeze({
			kind,
			pacingKey,
			claim: Object.freeze({
				...request,
				outboxId: id(request.outboxId),
				accountId: id(request.accountId),
				window: fields(request.window, ["notBefore", "deliverBy"]),
				checked: fields(request.checked, ["early", "late"]),
			}) as unknown as ClaimRequest,
		});
	} catch {
		throw new SendExecutorError("SEND_EXECUTOR_INPUT");
	}
}
const isSending = (db: SqlReader, outboxId: string): boolean =>
	db.get("SELECT 1 FROM main.outbox WHERE id=? AND state='SENDING'", [outboxId]) !== undefined;

/**
 * Sends each claimed item at most once and stores how it ended. Items of one account go one after
 * the other with the pace of scheduler-rules.ts, and accounts go side by side. The ledger's row is
 * the only evidence of what was claimed and how it ended: an attempt that may have reached the
 * provider ends UNKNOWN and one that did not is closed, so neither is ever sent again. Creating
 * it first ends the items that an earlier run left in SENDING, and refuses if one can't end.
 */
export function createSendExecutor(options: SendExecutorOptions): SendExecutor {
	const { store, lifecycle, attempts, claims, settlement } = options,
		senders = { ...options.senders },
		clock = options.clock ?? systemClock,
		calls = new Map<Call, Promise<void>>();
	let closed = false;

	const since = clock.monotonicMs();
	if (!isMonoMs(since)) throw new SendExecutorError("SEND_EXECUTOR_CLOCK");
	const shared: Shared = perStore.get(store) ?? {
		since,
		items: new Set(),
		accounts: new Map(),
		releases: new Map(),
		running: 0,
	};
	perStore.set(store, shared);

	// The sends of an earlier run aren't known here, so the first one waits the longest pace.
	const pacingReleaseMono = (key: string): number =>
		shared.releases.get(key) ?? shared.since + PACING_MS.email;
	function rest({ pacingKey, kind }: DueSend): void {
		const now = clock.monotonicMs();
		for (const [key, at] of shared.releases) if (at <= now) shared.releases.delete(key);
		shared.releases.set(pacingKey, now + PACING_MS[kind]);
	}
	async function pace(key: string, signal: AbortSignal): Promise<void> {
		for (;;) {
			if (signal.aborted) throw new SendExecutorError("SEND_EXECUTOR_STOPPED");
			const wait = Math.ceil(pacingReleaseMono(key) - clock.monotonicMs());
			if (!Number.isFinite(wait)) throw new SendExecutorError("SEND_EXECUTOR_CLOCK");
			if (wait <= 0) return;
			try {
				await clock.after(wait, signal);
			} catch {
				if (!signal.aborted) throw new SendExecutorError("SEND_EXECUTOR_CLOCK");
			}
		}
	}

	/** Lets the item follow its attempt. Its result goes to the store, which refuses a promise. */
	function follow(outboxId: string, attemptId: string, tx: SqlTransaction): unknown {
		if (!isSending(tx, outboxId)) return;
		const result: unknown = settlement.settle(attemptId, tx);
		if (isSending(tx, outboxId)) throw new SendExecutorError("SEND_EXECUTOR_STORE");
		return result;
	}
	function close(tx: SqlTransaction, outboxId: string): SendAttempt | undefined {
		const row = attempts.find(tx, "outbox_id", outboxId),
			state = row && CLOSED[row.state];
		return row && attemptView(state ? attempts.transition(tx, row, state) : row);
	}
	/** Ends whatever is still open, together with the item if the item can follow. */
	function conclude(outboxId: string): (SendExecution & { readonly kind: "ended" }) | undefined {
		let attempt: SendAttempt | undefined,
			settled = true;
		try {
			attempts.write((tx) => {
				attempt = close(tx, outboxId);
				if (attempt) return follow(outboxId, attempt.id, tx);
			});
		} catch {
			settled = false;
			try {
				attempt = attempts.write((tx) => close(tx, outboxId));
			} catch {
				throw new SendExecutorError("SEND_EXECUTOR_STORE");
			}
		}
		return attempt && Object.freeze({ kind: "ended", attempt, settled });
	}
	function alignItems(): void {
		let after = "";
		for (;;) {
			const left = attempts.read((db) =>
				db.all<{ id: unknown }>(LEFT_SENDING, [after]).map((row) => id(row.id)),
			);
			for (const outboxId of left) {
				if (!shared.items.has(outboxId) && !conclude(outboxId)?.settled)
					throw new SendExecutorError("SEND_EXECUTOR_STORE");
				after = outboxId;
			}
			if (left.length < PAGE_SIZE) return;
		}
	}

	async function claim(
		request: ClaimRequest,
		signal: AbortSignal,
	): Promise<ClaimResult | undefined> {
		try {
			const limit = timeoutSignal(clock, CLAIM_TIMEOUT_MS, signal);
			try {
				// Awaited beyond its limit: a claim that commits late must not go unnoticed.
				return await claims.claim(request, limit.signal);
			} finally {
				limit.cancel();
			}
		} catch {
			return undefined;
		}
	}
	/** Whether the ledger holds exactly this attempt for the item, not yet used. */
	function isClaimed(request: ClaimRequest, attempt: SendAttempt): boolean {
		try {
			return attempts.read((db) => {
				const row = attempts.find(db, "outbox_id", request.outboxId);
				return (
					row?.state === "ISSUED" &&
					row.id === attempt.id &&
					row.ticket_id === attempt.ticketId &&
					attempts.payload(row).accountId === request.accountId &&
					isSending(db, request.outboxId)
				);
			});
		} catch {
			return false;
		}
	}
	async function run(due: DueSend, sender: ChannelSender, call: Call): Promise<SendExecution> {
		const { outboxId } = call;
		await pace(due.pacingKey, call.stop.signal);
		if (shared.running >= MAX_RUNNING) return BUSY;
		const permit = lifecycle.beginClaim();
		shared.running++;
		try {
			const result = await claim(due.claim, call.stop.signal);
			if (result && result.kind !== "claimed") {
				permit.release();
				return result;
			}
			if (result && !call.stop.signal.aborted && isClaimed(due.claim, result.attempt)) {
				const attemptId = result.attempt.id;
				try {
					await sender.send(
						attemptId,
						{ retryAttempt: 0, within: (tx) => follow(outboxId, attemptId, tx) },
						call.cut.signal,
					);
				} catch {
					// The stored attempt says how far the request came.
				}
				rest(due);
			}
			const end = conclude(outboxId);
			// Held until here, and for good if the end could not be stored.
			permit.release();
			if (!end) throw new SendExecutorError("SEND_EXECUTOR_CLAIM");
			return end;
		} finally {
			shared.running--;
		}
	}

	async function execute(raw: DueSend, signal: AbortSignal): Promise<SendExecution> {
		const due = capture(raw),
			{ outboxId, accountId } = due.claim,
			sender = senders[due.kind];
		if (closed || signal.aborted) throw new SendExecutorError("SEND_EXECUTOR_STOPPED");
		if (!sender) throw new SendExecutorError("SEND_EXECUTOR_CHANNEL");
		if (shared.items.has(outboxId)) return BUSY;
		const call: Call = { outboxId, stop: new AbortController(), cut: new AbortController() },
			caller = addAbortListener(signal, () => call.stop.abort());
		shared.items.add(outboxId);
		const work = (shared.accounts.get(accountId) ?? Promise.resolve()).then(() =>
				run(due, sender, call),
			),
			ended = work.then(
				() => undefined,
				() => undefined,
			);
		shared.accounts.set(accountId, ended);
		calls.set(call, ended);
		try {
			return await work;
		} finally {
			caller[Symbol.dispose]();
			calls.delete(call);
			shared.items.delete(outboxId);
			if (shared.accounts.get(accountId) === ended) shared.accounts.delete(accountId);
		}
	}

	/** Whether a sender may have started its request. Without a ledger write none can. */
	function isStarted(outboxId: string): boolean {
		try {
			return attempts.read((db) => attempts.find(db, "outbox_id", outboxId)?.state !== "ISSUED");
		} catch {
			return true;
		}
	}
	const endedWithin = async (ms: number): Promise<boolean> =>
		calls.size === 0 || (await withDeadline(clock, ms, () => Promise.all(calls.values()))).ok;
	async function drain(): Promise<void> {
		closed = true;
		for (const { stop, cut, outboxId } of calls.keys()) {
			stop.abort();
			if (!isStarted(outboxId)) cut.abort();
		}
		if (await endedWithin(DRAIN_GRACE_MS)) return;
		for (const { cut } of calls.keys()) cut.abort();
		if (!(await endedWithin(HUB_DRAIN_MS - DRAIN_GRACE_MS)))
			throw new SendExecutorError("SEND_EXECUTOR_BUSY");
	}

	try {
		attempts.write((tx) => assertStoreTransaction(store, tx));
		alignItems();
	} catch {
		throw new SendExecutorError("SEND_EXECUTOR_STORE");
	}
	return Object.freeze({ execute, pacingReleaseMono, drain });
}

/** Sends through the hub's own transport, for a channel that brings no sender of its own. */
export function createNativeSender(options: {
	readonly ledger: SendTicketLedger;
	/** Of the ledger's store. */
	readonly attempts: SendTicketStorage;
	/** Its owner closes it after the executor has drained. */
	readonly transport: NativeHttpSendTransport;
}): ChannelSender {
	const { ledger, attempts, transport } = options;
	return Object.freeze({
		async send(attemptId: string, order: SendOrder, signal: AbortSignal): Promise<void> {
			const { kind, request } = attempts.read((db) => {
				const row = attempts.find(db, "id", attemptId);
				if (row?.state !== "ISSUED") throw new SendExecutorError("SEND_EXECUTOR_CLAIM");
				const { ticket, headers, credentialKind } = attempts.payload(row);
				return {
					kind: credentialKind,
					request: {
						ticket,
						instanceId: ticket.instanceId,
						method: ticket.method,
						url: ticket.url,
						contentType: ticket.contentType,
						headers,
						body: row.body,
					},
				};
			});
			const seen = consumeNativeSendObservation(
				await transport.send(ledger.redeem(request, order.within), signal),
			);
			if (seen.kind === "transport") return;
			if (kind === "gmail-oauth") await completeNativeGmailSendClassification(seen.pending);
			// Nothing here can prove what another provider's answer means.
			else abandonNativeSendClassification(seen.pending);
		},
	});
}
