import { MAX_WAIT_MS, type TimerClock } from "../../kernel/clock.ts";
import { type ChannelSender, readIssuedRequest, type SendOrder } from "../../outbox/executor.ts";
import { decodeGmailSendCandidate } from "../../outbox/gmail-send-data.ts";
import {
	abandonNativeSendClassification,
	completeNativeGmailSendClassification,
	consumeNativeSendObservation,
	type NativeHttpSendTransport,
	type NativeSendObservationData,
	rejectNativeSendClassification,
} from "../../outbox/http-send.ts";
import type { SendTicketStorage } from "../../outbox/ticket-storage.ts";
import type { SendTicketLedger } from "../../outbox/tickets.ts";
import { GMAIL_UNITS, type GmailUnits } from "./quota.ts";
import { classifyGmailSend } from "./send-outcome.ts";
import type { GmailSends } from "./sent-evidence.ts";

/** The request and the read-back that follows it. */
const SEND_UNITS = GMAIL_UNITS.send + GMAIL_UNITS.message;

/**
 * Sends one claimed message, at most once. The hub's own transport and ledger do the sending and
 * store the end; this only says what Gmail's answer proves.
 */
export function createGmailSender(options: {
	readonly ledger: SendTicketLedger;
	readonly attempts: SendTicketStorage;
	readonly transport: NativeHttpSendTransport;
	readonly sends: Pick<GmailSends, "check" | "name">;
	readonly units: GmailUnits;
	/** Whether the account may send this attempt right now. */
	readonly isAllowed: (accountId: string, attemptId: string) => boolean;
	readonly clock: TimerClock;
}): ChannelSender {
	const { ledger, attempts, transport, sends, units, isAllowed, clock } = options;

	async function conclude(
		attemptId: string,
		seen: Extract<NativeSendObservationData, { readonly kind: "response" }>,
	): Promise<void> {
		const { status, body, pending } = seen,
			verdict = classifyGmailSend(status, body);
		if (verdict === "refused" || verdict === "limited") {
			rejectNativeSendClassification(pending, verdict === "limited" ? "EXPIRED" : "FAILED");
			return;
		}
		const namedId = verdict === "accepted" ? decodeGmailSendCandidate(status, body) : undefined;
		if (namedId === undefined) return abandonNativeSendClassification(pending);
		try {
			// Stored first, so that a stop or a failed read-back leaves the id to look up.
			sends.name(attemptId, namedId);
		} catch {
			// Also when Gmail names a message that already belongs to another send.
			return abandonNativeSendClassification(pending);
		}
		await completeNativeGmailSendClassification(pending);
	}
	return Object.freeze({
		async send(attemptId: string, order: SendOrder, signal: AbortSignal): Promise<void> {
			const { accountId, request } = readIssuedRequest(attempts, attemptId),
				allowed = (): boolean => isAllowed(accountId, attemptId);
			while (units.reserve(accountId, "claim", SEND_UNITS) === undefined) {
				const wait = Math.max(1, units.waitMs(accountId, "claim", SEND_UNITS));
				await clock.after(Math.min(MAX_WAIT_MS, wait), signal);
			}
			// The executor ends an unused ticket, and the owner is asked again.
			if (!allowed()) return;
			sends.check(attemptId);
			const redemption = ledger.redeem(request, order.within),
				seen = consumeNativeSendObservation(await transport.send(redemption, signal, allowed));
			if (seen.kind === "response") await conclude(attemptId, seen);
		},
	});
}
