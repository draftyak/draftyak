import { createHmac, timingSafeEqual } from "node:crypto";
import { HOST_REQUEST_TIMEOUT_MS } from "@draftyak/protocol/host-channel";
import { canonicalize } from "@draftyak/protocol/jcs";
import { Sha256Hex } from "@draftyak/protocol/scalars";
import type { MasterKey } from "../../kernel/master-key.ts";
import type { SendIssue } from "../../outbox/claim.ts";
import type { NativeGmailSendReceiptData } from "../../outbox/gmail-receipt.ts";
import type { OwnSends } from "../../outbox/own-sends.ts";
import type { NativeOutboxProposals } from "../../outbox/propose.ts";
import { settleNativeOutboxAttempt } from "../../outbox/settle.ts";
import type { SendTicketStorage, StoredAttempt } from "../../outbox/ticket-storage.ts";
import type { HubStore, SqlReader, SqlTransaction } from "../../store/store.ts";
import {
	GmailSendError,
	type GmailSendEvidence,
	gmailSendEvidence,
	isSameGmailMail,
} from "./send-evidence.ts";

/** Why a look at the sent mail didn't prove a send. */
export type GmailUnproven = "not_found" | "copies" | "partial" | "unreadable";
/** One send that Gmail may have taken. */
export interface UncertainGmailSend {
	readonly attemptId: string;
	readonly accountId: string;
	/** After this time the request can't have been under way any more. */
	readonly endedBy: number;
	readonly evidence: GmailSendEvidence;
	/** The id in Gmail's answer. It proves nothing until it is read back. */
	readonly namedId: string | null;
}
export interface CountedGmailSend {
	readonly attemptId: string;
	readonly claimedAt: number;
	readonly namedId: string | null;
}
interface Row {
	readonly attempt_id: string;
	readonly outbox_id: string;
	readonly account_id: string;
	readonly claimed_at: number;
	readonly named_id: string | null;
	readonly ended: "proven" | GmailUnproven | null;
	readonly evidence: string;
	readonly mac: string;
}

const DOMAIN = "draftyak/gmail-send/v1\n";
const MAX_COUNTED_SENDS = 10_000;
const MAX_OPEN = 64;
const SELECT =
	"SELECT attempt_id,outbox_id,account_id,claimed_at,named_id,ended,evidence,mac FROM main.native_gmail_sends WHERE attempt_id=?";
/** Driven from the outbox, so that neither the requests nor the finished sends are read. */
const OPEN = `SELECT s.attempt_id AS attemptId,s.account_id AS accountId
 FROM main.outbox o CROSS JOIN main.native_gmail_sends s ON s.outbox_id=o.id
 WHERE o.state='UNKNOWN' AND s.ended IS NULL ORDER BY s.attempt_id LIMIT ${MAX_OPEN}`;
const COUNTED = `SELECT s.attempt_id AS attemptId,s.claimed_at AS claimedAt,s.named_id AS namedId
 FROM main.native_gmail_sends s JOIN main.outbox o ON o.id=s.outbox_id
 WHERE s.account_id=? AND s.claimed_at>?
 AND (o.state IN ('SENDING','UNKNOWN','SENT') OR s.ended IN ('copies','partial','unreadable'))
 ORDER BY s.claimed_at DESC LIMIT ${MAX_COUNTED_SENDS}`;
/** Sends of about the same time that may have a copy in the mailbox which nobody has named. */
const NEAR_MS = 240_000;
const UNNAMED = `SELECT s.attempt_id AS id
 FROM main.native_gmail_sends s JOIN main.outbox o ON o.id=s.outbox_id
 WHERE s.account_id=? AND s.attempt_id<>? AND s.claimed_at BETWEEN ? AND ? AND s.named_id IS NULL
 AND (o.state IN ('SENDING','UNKNOWN') OR s.ended IS NOT NULL)`;
const unavailable = (): GmailSendError => new GmailSendError();

/**
 * What the hub keeps of its Gmail sends beside their tickets and receipts: how to recognise each one
 * among the sent mail, the id Gmail named, and how the look at the sent mail ended.
 */
export class GmailSends {
	readonly #store: HubStore;
	readonly #attempts: SendTicketStorage;
	readonly #outbox: NativeOutboxProposals;
	readonly #ownSends: Pick<OwnSends, "record">;
	readonly #key: Buffer;
	#open = true;

	constructor(options: {
		readonly store: HubStore;
		readonly attempts: SendTicketStorage;
		readonly outbox: NativeOutboxProposals;
		readonly ownSends: Pick<OwnSends, "record">;
		readonly masterKey: MasterKey;
	}) {
		this.#store = options.store;
		this.#attempts = options.attempts;
		this.#outbox = options.outbox;
		this.#ownSends = options.ownSends;
		this.#key = options.masterKey.derive("handles");
	}
	#mac({ mac: _, ...row }: Omit<Row, "mac"> & { readonly mac?: string }): string {
		if (!this.#open) throw unavailable();
		return createHmac("sha256", this.#key).update(DOMAIN).update(canonicalize(row)).digest("hex");
	}
	#row(tx: SqlReader, attemptId: string): Row {
		const row = tx.get<Row>(SELECT, [attemptId]);
		if (
			!row ||
			!Sha256Hex.safeParse(row.mac).success ||
			!timingSafeEqual(Buffer.from(row.mac, "hex"), Buffer.from(this.#mac(row), "hex"))
		)
			throw unavailable();
		return row;
	}
	#change(tx: SqlTransaction, prior: Row, change: Partial<Row>): void {
		const next = { ...prior, ...change };
		if (
			tx.run(
				"UPDATE main.native_gmail_sends SET named_id=?,ended=?,mac=? WHERE attempt_id=? AND mac=?",
				[next.named_id, next.ended, this.#mac(next), prior.attempt_id, prior.mac],
			).changes !== 1
		)
			throw unavailable();
	}
	/** The row and its attempt, if the attempt still waits for a proof. */
	#uncertain(tx: SqlReader, attemptId: string): { row: Row; attempt: StoredAttempt } | undefined {
		const row = this.#row(tx, attemptId),
			attempt = this.#attempts.find(tx, "id", attemptId);
		if (
			attempt?.outbox_id !== row.outbox_id ||
			this.#attempts.payload(attempt).accountId !== row.account_id
		)
			throw unavailable();
		return attempt.state === "UNKNOWN" && row.ended === null ? { row, attempt } : undefined;
	}

	/** Stores the ticket together with what a look at the sent mail needs, all in the claim's write. */
	issue(tx: SqlTransaction, { ticket, snapshot, stamp }: SendIssue): void {
		if (snapshot.kind !== "email") throw unavailable();
		const { id } = this.#attempts.insertInTransaction(tx, ticket),
			attempt = this.#attempts.find(tx, "ticket_id", id);
		if (!attempt) throw unavailable();
		const row = {
			attempt_id: attempt.id,
			outbox_id: attempt.outbox_id,
			account_id: ticket.accountId,
			claimed_at: attempt.updated_at,
			named_id: null,
			ended: null,
			evidence: canonicalize(gmailSendEvidence(snapshot, stamp)),
		};
		tx.run(
			"INSERT INTO main.native_gmail_sends(attempt_id,outbox_id,account_id,claimed_at,named_id,ended,evidence,mac) VALUES(?,?,?,?,?,?,?,?)",
			[...Object.values(row), this.#mac(row)],
		);
	}
	/** Refuses a send that no look at the sent mail could recognise afterwards. */
	check(attemptId: string): void {
		this.#store.read((db) => void this.#row(db, attemptId));
	}
	/** Keeps the id in Gmail's answer, before anything else is done with that answer. */
	name(attemptId: string, namedId: string): void {
		this.#store.write((tx) => {
			const row = this.#row(tx, attemptId);
			if (row.named_id !== null || row.ended !== null) throw unavailable();
			this.#change(tx, row, { named_id: namedId });
		});
	}
	/** The sends without a proof, as candidates only: nothing here is authenticated. */
	open(): readonly { readonly attemptId: string; readonly accountId: string }[] {
		return this.#store.read((db) => db.all<{ attemptId: string; accountId: string }>(OPEN));
	}
	read(attemptId: string): UncertainGmailSend | undefined {
		return this.#attempts.read((tx) => {
			const found = this.#uncertain(tx, attemptId);
			if (!found) return undefined;
			const { row, attempt } = found,
				{ exp } = this.#attempts.payload(attempt).ticket;
			return Object.freeze({
				attemptId,
				accountId: row.account_id,
				// A restart ends the attempt long after its request.
				endedBy: Math.min(attempt.updated_at, exp + HOST_REQUEST_TIMEOUT_MS),
				evidence: Object.freeze(JSON.parse(row.evidence) as GmailSendEvidence),
				namedId: row.named_id,
			});
		});
	}
	/** Whether Gmail named this message for another send, or it proved another one. */
	isTaken({ accountId, attemptId }: UncertainGmailSend, providerId: string): boolean {
		return this.#store.read((db) => {
			const other = db.get<{ id: string }>(
				"SELECT attempt_id AS id FROM main.native_gmail_sends WHERE account_id=? AND named_id=? AND attempt_id<>?",
				[accountId, providerId, attemptId],
			);
			return other !== undefined && this.#row(db, other.id).named_id === providerId;
		});
	}
	/** Whether an equal copy could just as well be that of another send. */
	hasTwin({ accountId, attemptId, evidence, endedBy }: UncertainGmailSend): boolean {
		return this.#store.read((db) =>
			db
				.all<{ id: string }>(UNNAMED, [
					accountId,
					attemptId,
					evidence.dateMs - NEAR_MS,
					endedBy + NEAR_MS,
				])
				.some(({ id }) => isSameGmailMail(evidence, JSON.parse(this.#row(db, id).evidence))),
		);
	}
	/**
	 * Ends an uncertain send, its item and its draft in one write: as sent with the receipt that a
	 * read-back stores, or without a proof, so that the owner is asked again. It is never sent again.
	 */
	end(attemptId: string, result: NativeGmailSendReceiptData | GmailUnproven): void {
		this.#attempts.write((tx) => {
			const found = this.#uncertain(tx, attemptId);
			if (!found) throw unavailable();
			const { row, attempt } = found;
			if (typeof result === "string") {
				this.#attempts.transition(tx, attempt, "NEEDS_REAPPROVAL");
				this.#change(tx, row, { ended: result });
			} else {
				this.#attempts.completeGmailSendInTransaction(tx, attempt, result);
				this.#change(tx, row, { ended: "proven", named_id: result.message.providerId });
			}
			if (!settleNativeOutboxAttempt(this.#outbox, tx, attemptId).changed) throw unavailable();
			this.#ownSends.record(tx, attemptId);
		});
	}
	/** The account's claims since a time, without those that provably never became sent mail. */
	since(accountId: string, since: number): readonly CountedGmailSend[] {
		return this.#store.read((db) => db.all<CountedGmailSend>(COUNTED, [accountId, since]));
	}
	destroy(): void {
		this.#open = false;
		this.#key.fill(0);
	}
}
