import { addAbortListener, once } from "node:events";
import { HOST_MAX_ACTIVE_REQUESTS } from "@draftyak/protocol/host-channel";
import type { TicketedRequest } from "@draftyak/protocol/send-ticket";
import { fields, id } from "../jobs/values.ts";
import { systemClock, type TimerClock, timeoutSignal, withDeadline } from "../kernel/clock.ts";
import { type ClaimPermit, HUB_DRAIN_MS, type HubLifecycle } from "../lifecycle/state.ts";
import {
	assertStoreTransaction,
	type HubStore,
	type SqlReader,
	type SqlTransaction,
} from "../store/store.ts";
import {
	completeNativeGmailSendClassification,
	completeNativeSlackSendClassification,
	consumeNativeSendObservation,
	type NativeHttpSendTransport,
} from "./http-send.ts";
import type { ClaimPort, ClaimRequest, ClaimResult } from "./scheduler-ports.ts";
import {
	CLAIM_TIMEOUT_MS,
	HOLD_RETRY_MS,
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
	type StoredSendBinding,
} from "./ticket-storage.ts";
import type { SendTicketLedger } from "./tickets.ts";

/**
 * Half the transport's own limit: it uses up the ticket of a request beyond that, and counts a
 * request until its cleanup has ended.
 */
const MAX_RUNNING = HOST_MAX_ACTIVE_REQUESTS / 2;
/**
 * How long a stop lets a request run on, and how long at least while the ledger is slow. The rest
 * of HUB_DRAIN_MS is for storing how it ended.
 */
const DRAIN_GRACE_MS = 8_000;
const MIN_DRAIN_GRACE_MS = 5_000;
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
/** Nothing was claimed. */
export type Unclaimed = Exclude<ClaimResult, { readonly kind: "claimed" }>;
const BUSY: Unclaimed = Object.freeze({ kind: "busy", retryInMs: MIN_RETRY_MS });
const HELD: Unclaimed = Object.freeze({ kind: "busy", retryInMs: HOLD_RETRY_MS });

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
	 * ended it, or in the next one if the ledger refused its ticket. It runs synchronously and only
	 * through `tx`. If it throws, the attempt ends without its item, and the item is offered again
	 * after the send, before later claims and at the next start.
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
export interface SendCredentialPort {
	/**
	 * Refreshes the account's credential if it ends before a send could be over, since neither a claim
	 * nor a send does that. Answers undefined to let the claim go ahead, and otherwise what the claim
	 * would answer. Nothing starts once the signal has come. A refresh that runs is waited for, because
	 * one that is cut off costs the account its sign-in.
	 */
	refresh(
		account: Pick<PlanRow, "accountId" | "kind">,
		signal: AbortSignal,
	): Promise<Unclaimed | undefined>;
}
/** A due item, as the scheduler planned and checked it. */
export interface DueSend extends Pick<PlanRow, "kind" | "pacingKey"> {
	readonly claim: ClaimRequest;
}
export type SendExecution =
	/** The attempt as stored. `settled` is false while its item could not follow it. */
	{ readonly kind: "ended"; readonly attempt: SendAttempt; readonly settled: boolean } | Unclaimed;
type EndedSend = Extract<SendExecution, { readonly kind: "ended" }>;
export interface SendExecutor {
	/**
	 * Claims one item and sends it. The signal ends the wait and the claim, never a refresh or a
	 * request. Throws the lifecycle's own error while the hub gives no claim permit, and
	 * SEND_EXECUTOR_STORE if the end can't be stored now; the executor goes on trying by itself.
	 */
	execute(due: DueSend, signal: AbortSignal): Promise<SendExecution>;
	/** When the next send with this pacing key may start, for the scheduler's plan. */
	pacingReleaseMono(key: string): number;
	/**
	 * Starts nothing any more and resolves once every send has ended and its end is stored. Rejects
	 * if that takes longer than HUB_DRAIN_MS; the next start ends what is still open then.
	 */
	drain(): Promise<void>;
}
export interface SendExecutorOptions {
	readonly store: HubStore;
	readonly lifecycle: Pick<HubLifecycle, "beginClaim">;
	/** Of the same store. */
	readonly attempts: SendTicketStorage;
	readonly credentials: SendCredentialPort;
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
	/** Settles once all of the account's items so far have ended. */
	readonly accounts: Map<string, Promise<void>>;
	readonly releases: Map<string, number>;
	/**
	 * The outbox ids of sends that are over but whose end isn't stored yet, each with its claim's
	 * permit. Without a permit the attempt's end is stored and only the item has yet to follow.
	 */
	readonly late: Map<string, ClaimPermit | undefined>;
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
 * provider ends UNKNOWN and one that did not is closed, so neither is ever sent again. A claim
 * keeps its permit until that is stored. Storing it is tried again before the next claim, every
 * 15 seconds and during a stop. Creating the executor first ends what an earlier run left in
 * SENDING, and refuses if the end of an attempt can't be stored. An item that can't follow its
 * attempt yet doesn't hold up the others.
 */
export function createSendExecutor(options: SendExecutorOptions): SendExecutor {
	const { store, lifecycle, attempts, credentials, claims, settlement } = options,
		senders = { ...options.senders },
		clock = options.clock ?? systemClock,
		calls = new Map<Call, Promise<void>>(),
		closing = new AbortController();
	let retrying = false;

	/** NaN while the clock gives no usable time. */
	function mono(): number {
		try {
			const now = clock.monotonicMs();
			return isMonoMs(now) ? now : Number.NaN;
		} catch {
			return Number.NaN;
		}
	}
	const since = mono();
	if (Number.isNaN(since)) throw new SendExecutorError("SEND_EXECUTOR_CLOCK");
	const shared: Shared = perStore.get(store) ?? {
		since,
		items: new Set(),
		accounts: new Map(),
		releases: new Map(),
		late: new Map(),
		running: 0,
	};
	perStore.set(store, shared);

	// The sends of an earlier run aren't known here, so the first one waits the longest pace.
	const pacingReleaseMono = (key: string): number =>
		shared.releases.get(key) ?? shared.since + PACING_MS.email;
	/** The pause runs from now, or from when the item's turn came if the clock has failed since. */
	function rest({ pacingKey, kind }: DueSend, turn: number): void {
		const read = mono(),
			now = Number.isNaN(read) ? turn : read;
		for (const [key, at] of shared.releases) if (at <= now) shared.releases.delete(key);
		shared.releases.set(pacingKey, now + PACING_MS[kind]);
	}
	/** Resolves with the time once the key may send again. */
	async function pace(key: string, signal: AbortSignal): Promise<number> {
		for (;;) {
			if (signal.aborted) throw new SendExecutorError("SEND_EXECUTOR_STOPPED");
			const now = mono(),
				wait = Math.ceil(pacingReleaseMono(key) - now);
			if (Number.isNaN(wait)) throw new SendExecutorError("SEND_EXECUTOR_CLOCK");
			if (wait <= 0) return now;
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
	/**
	 * The attempt if it and its item have both ended. Unlike a write, this look doesn't check the
	 * whole audit log.
	 */
	function storedEnd(outboxId: string): SendAttempt | undefined {
		try {
			return store.read((db) => {
				const row = attempts.find(db, "outbox_id", outboxId);
				return row && !CLOSED[row.state] && !isSending(db, outboxId) ? attemptView(row) : undefined;
			});
		} catch {
			return undefined;
		}
	}
	/** Ends whatever is still open, together with the item if the item can follow. */
	function conclude(outboxId: string): EndedSend | undefined {
		let attempt = storedEnd(outboxId),
			settled = true;
		if (!attempt) {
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
		}
		return attempt && Object.freeze({ kind: "ended", attempt, settled });
	}
	/** Ends a send and gives its permit back, or leaves it among the late ones. */
	function finish(outboxId: string, permit: ClaimPermit | undefined): EndedSend | undefined {
		shared.late.delete(outboxId);
		shared.late.set(outboxId, permit);
		const end = conclude(outboxId);
		permit?.release();
		if (end?.settled === false) shared.late.set(outboxId, undefined);
		else shared.late.delete(outboxId);
		return end;
	}
	/** Tries the late ones again up to the first that still fails, which goes to the back. */
	function finishLate(): void {
		try {
			for (const [outboxId, permit] of [...shared.late])
				if (finish(outboxId, permit)?.settled === false) return;
		} catch {
			// It keeps its permit.
		}
	}
	/** Whether one of them still holds its permit. Without any, nothing may be written. */
	const isOwing = (): boolean => [...shared.late.values()].some((permit) => permit !== undefined);
	/** Tries again without another send as well, so that an idle hub gets its permits back. */
	async function keepTrying(): Promise<void> {
		if (retrying) return;
		retrying = true;
		try {
			while (isOwing()) {
				await clock.after(HOLD_RETRY_MS, closing.signal);
				finishLate();
			}
		} catch {
			// The hub stops, or the clock can't wait. In that case the next send begins this again.
		}
		retrying = false;
	}
	function alignItems(): void {
		let after = "";
		for (;;) {
			const left = attempts.read((db) =>
				db.all<{ id: unknown }>(LEFT_SENDING, [after]).map((row) => id(row.id)),
			);
			for (const outboxId of left) {
				if (!shared.items.has(outboxId)) finish(outboxId, shared.late.get(outboxId));
				after = outboxId;
			}
			if (left.length < PAGE_SIZE) return;
		}
	}

	/** What keeps the account from sending after its credential had the chance of a refresh. */
	async function refresh(
		{ kind, claim: { accountId } }: DueSend,
		signal: AbortSignal,
	): Promise<Unclaimed | undefined> {
		try {
			const held = await credentials.refresh(Object.freeze({ accountId, kind }), signal);
			if (held === undefined || held.kind === "busy" || held.kind === "refused") return held;
		} catch {
			// Nobody knows what became of the credential.
		}
		return HELD;
	}
	async function claim(
		request: ClaimRequest,
		signal: AbortSignal,
	): Promise<ClaimResult | undefined> {
		if (signal.aborted) return BUSY;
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
		const { outboxId } = call,
			turn = await pace(due.pacingKey, call.stop.signal);
		if (shared.running >= MAX_RUNNING) return BUSY;
		const permit = lifecycle.beginClaim();
		shared.running++;
		try {
			finishLate();
			const stop = call.stop.signal,
				result = (await refresh(due, stop)) ?? (await claim(due.claim, stop));
			if (result?.kind === "refused" || result?.kind === "busy") {
				permit.release();
				return result;
			}
			if (result?.kind === "claimed" && !stop.aborted && isClaimed(due.claim, result.attempt)) {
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
				rest(due, turn);
			}
			const end = finish(outboxId, permit);
			if (!end) throw new SendExecutorError("SEND_EXECUTOR_CLAIM");
			return end;
		} finally {
			shared.running--;
			void keepTrying();
		}
	}

	async function execute(raw: DueSend, signal: AbortSignal): Promise<SendExecution> {
		const due = capture(raw),
			{ outboxId, accountId } = due.claim,
			sender = senders[due.kind];
		if (closing.signal.aborted || signal.aborted)
			throw new SendExecutorError("SEND_EXECUTOR_STOPPED");
		if (!sender) throw new SendExecutorError("SEND_EXECUTOR_CHANNEL");
		if (shared.items.has(outboxId) || shared.late.get(outboxId)) return BUSY;
		const call: Call = { outboxId, stop: new AbortController(), cut: new AbortController() },
			caller = addAbortListener(signal, () => call.stop.abort()),
			before = shared.accounts.get(accountId),
			work = Promise.race([before, once(call.stop.signal, "abort")]).then(() =>
				run(due, sender, call),
			),
			ended = work.then(
				() => undefined,
				() => undefined,
			),
			// An item that gives up its turn doesn't let the next one past those before it.
			all: Promise<void> = Promise.all([before, ended]).then(() => {
				if (shared.accounts.get(accountId) === all) shared.accounts.delete(accountId);
			});
		shared.items.add(outboxId);
		shared.accounts.set(accountId, all);
		calls.set(call, ended);
		try {
			return await work;
		} finally {
			caller[Symbol.dispose]();
			calls.delete(call);
			shared.items.delete(outboxId);
		}
	}

	/** The sends whose ticket is unused. Without a ledger write none of them can start its request. */
	function unstarted(): Call[] {
		try {
			return attempts.read((db) =>
				[...calls.keys()].filter(
					({ outboxId }) => attempts.find(db, "outbox_id", outboxId)?.state === "ISSUED",
				),
			);
		} catch {
			return [];
		}
	}
	const isDone = (): boolean => calls.size === 0 && !isOwing();
	async function waitUntil(until: number): Promise<void> {
		try {
			await withDeadline(clock, Math.max(0, Math.ceil(until - mono())), async (signal) => {
				if (isOwing()) finishLate();
				await Promise.all(calls.values());
				while (isOwing()) {
					await clock.after(MIN_RETRY_MS, signal);
					finishLate();
				}
			});
		} catch {
			// A clock that can't wait ends the wait, as the limit does.
		}
	}
	async function drain(): Promise<void> {
		const from = mono();
		closing.abort();
		if (isDone()) return;
		for (const { stop } of calls.keys()) stop.abort();
		for (const { cut } of unstarted()) cut.abort();
		// Storing an end checks the whole audit log, as this look did. Each one gets twice its time.
		const storing = 2 * shared.running * (mono() - from),
			grace = Math.max(MIN_DRAIN_GRACE_MS, Math.min(DRAIN_GRACE_MS, HUB_DRAIN_MS - storing));
		await waitUntil(from + grace);
		for (const { cut } of calls.keys()) cut.abort();
		await waitUntil(from + HUB_DRAIN_MS);
		if (!isDone())
			throw new SendExecutorError(calls.size > 0 ? "SEND_EXECUTOR_BUSY" : "SEND_EXECUTOR_STORE");
	}

	try {
		attempts.write((tx) => assertStoreTransaction(store, tx));
		alignItems();
	} catch {
		throw new SendExecutorError("SEND_EXECUTOR_STORE");
	}
	return Object.freeze({ execute, pacingReleaseMono, drain });
}

/** The stored request of an attempt whose ticket is unused, as the ledger takes it. */
export function readIssuedRequest(
	attempts: SendTicketStorage,
	attemptId: string,
): {
	readonly accountId: string;
	readonly credentialKind: StoredSendBinding["credentialKind"];
	readonly request: TicketedRequest;
} {
	return attempts.read((db) => {
		const row = attempts.find(db, "id", attemptId);
		if (row?.state !== "ISSUED") throw new SendExecutorError("SEND_EXECUTOR_CLAIM");
		const { ticket, headers, accountId, credentialKind } = attempts.payload(row),
			{ instanceId, method, url, contentType } = ticket;
		return {
			accountId,
			credentialKind,
			request: { ticket, instanceId, method, url, contentType, headers, body: row.body },
		};
	});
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
			const { credentialKind, request } = readIssuedRequest(attempts, attemptId);
			const seen = consumeNativeSendObservation(
				await transport.send(ledger.redeem(request, order.within), signal),
			);
			if (seen.kind === "transport") return;
			if (credentialKind === "gmail-oauth")
				await completeNativeGmailSendClassification(seen.pending);
			else completeNativeSlackSendClassification(seen.pending);
		},
	});
}
