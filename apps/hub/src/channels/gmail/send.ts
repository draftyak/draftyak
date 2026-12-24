import { MAX_WAIT_MS, systemClock, type TimerClock } from "../../kernel/clock.ts";
import {
	abandonNativeSendClassification,
	consumeNativeSendObservation,
	type NativeHttpSendTransport,
	type NativeSendObservationData,
	rejectNativeSendClassification,
} from "../../outbox/http-send.ts";
import type { AccountModes } from "../../outbox/scheduler-ports.ts";
import type { SendRedemption, SendTicketLedger } from "../../outbox/tickets.ts";
import { GMAIL_SEND_UNITS, type GmailPacing, type GmailUnitBudget } from "./quota.ts";
import { readBackGmailSend } from "./readback.ts";
import type { GmailReader } from "./readback-http.ts";
import { GmailSendError } from "./send-evidence.ts";
import { classifyGmailSend, type GmailSendAnswer, type GmailSendResult } from "./send-outcome.ts";
import type {
	GmailSend,
	GmailSends,
	GmailSentReference,
	GmailSettlement,
} from "./sent-evidence.ts";

export type GmailSendReport =
	/** Gmail took the message and shows it as sent. That promises no delivery. */
	| { readonly state: "SENT"; readonly reference: GmailSentReference }
	| Exclude<GmailSendResult, { readonly state: "ACCEPTED" }>;
export interface GmailSendOrder {
	/** How often this item was tried before; it only lengthens the wait after a refusal. */
	readonly retryAttempt: number;
	/** Runs in the transaction that records the sent message. */
	readonly within?: GmailSettlement;
}
export interface GmailSender {
	/** Sends one issued attempt's stored request at most once. */
	send(attemptId: string, order: GmailSendOrder, signal: AbortSignal): Promise<GmailSendReport>;
	close(): void;
	/** Refuses new sends and resolves once the running ones have ended. */
	drain(): Promise<void>;
}

const UNCERTAIN: GmailSendReport = Object.freeze({ state: "UNKNOWN", reason: "ambiguous" });
const NOT_WRITTEN: GmailSendAnswer = Object.freeze({ kind: "transport", written: "none" });

/**
 * The hub's own Gmail send path. It takes nothing but an attempt id: the request, its ticket and
 * its window all come from the claim's stored row, and only Gmail's mailbox can prove the send.
 */
export function createGmailSender(options: {
	readonly ledger: SendTicketLedger;
	readonly transport: NativeHttpSendTransport;
	readonly sends: GmailSends;
	readonly reader: GmailReader;
	readonly modes: AccountModes;
	readonly budget: GmailUnitBudget;
	readonly pacing: GmailPacing;
	readonly clock?: TimerClock;
	readonly jitterMs?: () => number;
}): GmailSender {
	const { ledger, transport, sends, reader, modes, budget, pacing } = options,
		clock = options.clock ?? systemClock,
		jitterMs = options.jitterMs ?? (() => Math.floor(Math.random() * 1_000)),
		stop = new AbortController(),
		queues = new Map<string, Promise<void>>();

	async function pace(accountId: string, signal: AbortSignal): Promise<void> {
		for (;;) {
			signal.throwIfAborted();
			let wait = pacing.waitMs(accountId);
			if (wait === 0) {
				const units = budget.take(accountId, GMAIL_SEND_UNITS, "send");
				if (units.ok) return;
				wait = units.retryInMs;
			}
			await clock.after(Math.min(MAX_WAIT_MS, wait), signal);
		}
	}

	async function run(
		{ attemptId, accountId, deliverBy }: GmailSend,
		order: GmailSendOrder,
		signal: AbortSignal,
	): Promise<GmailSendReport> {
		const next = (answer: GmailSendAnswer): GmailSendResult =>
			classifyGmailSend(answer, {
				now: clock.wallMs(),
				deliverBy,
				retryAttempt: order.retryAttempt,
				jitterMs: jitterMs(),
			});
		// Another try is possible only when this one provably never left the hub.
		const neverSent = (): GmailSendReport =>
			sends.withdraw(attemptId) ? (next(NOT_WRITTEN) as GmailSendReport) : UNCERTAIN;
		const requireIssued = (): void => {
			if (sends.read(attemptId)?.state !== "ISSUED") throw new GmailSendError();
		};
		requireIssued();
		try {
			await pace(accountId, signal);
		} catch {
			return neverSent();
		}
		requireIssued();
		if (modes.mode(accountId) !== "full") {
			sends.withdraw(attemptId);
			throw new GmailSendError();
		}
		let redemption: SendRedemption;
		try {
			redemption = ledger.redeem(sends.request(attemptId));
		} catch {
			return neverSent();
		}
		let seen: NativeSendObservationData;
		pacing.touch(accountId);
		try {
			seen = consumeNativeSendObservation(await transport.send(redemption, signal));
		} catch {
			return neverSent();
		} finally {
			pacing.touch(accountId);
		}
		if (seen.kind === "transport") return seen.written === "none" ? neverSent() : UNCERTAIN;
		const result = next(seen);
		if (result.state !== "ACCEPTED" && result.state !== "UNKNOWN") {
			rejectNativeSendClassification(seen.pending);
			return sends.withdraw(attemptId) ? result : UNCERTAIN;
		}
		// Uncertain first, so a stop at any later point leads to a check and never to a resend.
		abandonNativeSendClassification(seen.pending);
		if (result.state === "UNKNOWN") return result;
		try {
			sends.noteCandidate(attemptId, result.providerId);
			const read = await readBackGmailSend({ reader, sends }, attemptId, signal, order.within);
			if (read.state === "SENT") return Object.freeze({ state: "SENT", reference: read.reference });
		} catch {
			// Gmail has the message; what the hub couldn't record is looked up again later.
		}
		return UNCERTAIN;
	}

	const drain = async (): Promise<void> => {
		stop.abort();
		await Promise.all([...queues.values()]);
	};
	return Object.freeze({
		async send(
			attemptId: string,
			order: GmailSendOrder,
			signal: AbortSignal,
		): Promise<GmailSendReport> {
			const send = sends.read(attemptId);
			if (stop.signal.aborted || send?.state !== "ISSUED") throw new GmailSendError();
			const { accountId } = send,
				work = (queues.get(accountId) ?? Promise.resolve()).then(() =>
					run(send, order, AbortSignal.any([signal, stop.signal])),
				),
				ended = work.then(
					() => undefined,
					() => undefined,
				);
			queues.set(accountId, ended);
			try {
				return await work;
			} catch {
				throw new GmailSendError();
			} finally {
				if (queues.get(accountId) === ended) queues.delete(accountId);
			}
		},
		close: () => stop.abort(),
		drain,
	});
}
