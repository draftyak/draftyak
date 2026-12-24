import { createHmac, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import { canonicalize } from "@draftyak/protocol/jcs";
import { Ulid, UtcMs } from "@draftyak/protocol/scalars";
import type { SendTicket, TicketedRequest } from "@draftyak/protocol/send-ticket";
import type { AuditChain } from "../../audit/chain.ts";
import type { CredentialVault } from "../../credentials/vault.ts";
import type { Clock } from "../../kernel/clock.ts";
import { MasterKey } from "../../kernel/master-key.ts";
import {
	type SendAttemptState,
	SendTicketStorage,
	type StoredAttempt,
} from "../../outbox/ticket-storage.ts";
import {
	assertStoreTransaction,
	type HubStore,
	type SqlReader,
	type SqlTransaction,
} from "../../store/store.ts";
import {
	GmailSendError,
	type GmailSendEvidence,
	type PreparedGmailSend,
	takePreparedGmailSend,
} from "./send-evidence.ts";

export const GMAIL_SEND_MIGRATIONS: string = fileURLToPath(
	new URL("./sent-evidence-migrations/", import.meta.url),
);
export const MAX_GMAIL_LABELS = 128;
const PROVIDER_ID = /^[!-~]{1,256}$/;
const MESSAGE_ID = /^[ -~]{1,998}$/;
const MAX_COUNTED_SENDS = 10_000;
/** A reading this old may miss what happened since. */
const READING_MS = 5 * 60_000;
const DOMAIN = "draftyak/gmail-send/v1\n";
const NEVER_SENT: ReadonlySet<SendAttemptState> = new Set([
	"FAILED",
	"EXPIRED",
	"NEEDS_REAPPROVAL",
]);

/** Where Gmail filed a sent message, read back from Gmail itself. */
export interface GmailSentReference {
	readonly providerId: string;
	readonly threadId: string;
	readonly labelIds: readonly string[];
	/** The Message-ID in the mailbox; Gmail may have replaced the one the hub chose. */
	readonly messageId: string;
	readonly internalDate: number;
}
export type GmailSentSource = "read_back" | "reconcile";
type Outcome = "open" | "sent" | "not_sent" | "unproven";
/** The approved facts one claim binds to its ticket. */
export interface GmailSendClaim {
	readonly outboxId: string;
	readonly accountId: string;
	readonly instanceId: string;
	readonly credentialReference: string;
	readonly credentialGeneration: number;
	readonly epoch: number;
	readonly contentHash: string;
	readonly flagsHash: string;
	readonly notBefore: number | null;
	readonly deliverBy: number;
}
export interface GmailSend {
	readonly attemptId: string;
	readonly outboxId: string;
	readonly accountId: string;
	readonly state: SendAttemptState;
	readonly claimedAt: number;
	/** When the attempt reached its current state. */
	readonly changedAt: number;
	readonly notBefore: number | null;
	readonly deliverBy: number;
	readonly evidence: GmailSendEvidence;
	/** The id in Gmail's answer. It proves nothing until it is read back. */
	readonly candidate: string | null;
	readonly sent: GmailSentReference | null;
}
declare const uncertainBrand: unique symbol;
/** One reading of an uncertain attempt. It settles that exact reading or nothing. */
export interface UncertainGmailSend {
	readonly [uncertainBrand]: true;
}
/** Runs inside the settling transaction, so an item can end together with its attempt. */
export type GmailSettlement = (tx: SqlTransaction, send: GmailSend) => void;

interface Payload {
	readonly v: 1;
	readonly evidence: GmailSendEvidence;
	readonly candidate: string | null;
	readonly sent: GmailSentReference | null;
	readonly source: GmailSentSource | null;
}
interface Row {
	readonly attempt_id: string;
	readonly outbox_id: string;
	readonly account_id: string;
	readonly claimed_at: number;
	readonly updated_at: number;
	readonly outcome: Outcome;
	readonly provider_id: string | null;
	readonly payload: string;
	readonly mac: string;
}
interface Held {
	readonly attemptId: string;
	readonly expiresMono: number;
	readonly attemptMac: string;
	readonly rowMac: string;
}

const SELECT =
	"SELECT attempt_id,outbox_id,account_id,claimed_at,updated_at,outcome,provider_id,payload,mac FROM main.native_gmail_sends";
const derive = MasterKey.prototype.derive;
const unavailable = (): GmailSendError => new GmailSendError();
const isUlid = (value: unknown): value is string =>
	typeof value === "string" && Ulid.safeParse(value).success;

export function captureGmailSentReference(input: GmailSentReference): GmailSentReference {
	const { providerId, threadId, labelIds, messageId, internalDate } = input;
	if (
		typeof providerId !== "string" ||
		!PROVIDER_ID.test(providerId) ||
		typeof threadId !== "string" ||
		!PROVIDER_ID.test(threadId) ||
		!Array.isArray(labelIds) ||
		types.isProxy(labelIds) ||
		labelIds.length > MAX_GMAIL_LABELS ||
		typeof messageId !== "string" ||
		!MESSAGE_ID.test(messageId) ||
		!UtcMs.safeParse(internalDate).success
	)
		throw unavailable();
	const labels = labelIds.map((label: unknown) => {
		if (typeof label !== "string" || label.length > 128 || !PROVIDER_ID.test(label))
			throw unavailable();
		return label;
	});
	return Object.freeze({
		providerId,
		threadId,
		labelIds: Object.freeze(labels),
		messageId,
		internalDate,
	});
}

/** The hub's own record of every Gmail send: what was sent, and what Gmail later proved. */
export class GmailSends {
	readonly #store: HubStore;
	readonly #storage: SendTicketStorage;
	readonly #key: Buffer;
	readonly #uncertain = new WeakMap<UncertainGmailSend, Held>();
	#destroyed = false;

	constructor(
		store: HubStore,
		audit: AuditChain,
		vault: CredentialVault,
		masterKey: MasterKey,
		clock: Clock,
	) {
		const storage = new SendTicketStorage(store, audit, vault, masterKey, clock);
		try {
			storage.read((tx) => tx.get("SELECT attempt_id FROM main.native_gmail_sends LIMIT 1"));
			this.#key = derive.call(masterKey, "handles");
		} catch {
			storage.destroy();
			throw unavailable();
		}
		this.#store = store;
		this.#storage = storage;
	}

	#guard<T>(work: () => T): T {
		if (this.#destroyed) throw unavailable();
		try {
			return work();
		} catch {
			throw unavailable();
		}
	}
	#mac(row: Omit<Row, "mac">): string {
		return createHmac("sha256", this.#key).update(DOMAIN).update(canonicalize(row)).digest("hex");
	}
	#row(tx: SqlReader, column: "attempt_id" | "provider_id", values: string[]): Row | undefined {
		const row = tx.get<Row>(
			column === "attempt_id"
				? `${SELECT} WHERE attempt_id=?`
				: `${SELECT} WHERE account_id=? AND provider_id=?`,
			values,
		);
		if (!row) return undefined;
		const { mac, ...rest } = row;
		if (!timingSafeEqual(Buffer.from(mac, "hex"), Buffer.from(this.#mac(rest), "hex")))
			throw unavailable();
		return row;
	}
	#payload(row: Row): Payload {
		const payload = JSON.parse(row.payload) as Payload;
		if (
			payload.v !== 1 ||
			payload.evidence.outboxId !== row.outbox_id ||
			payload.evidence.accountId !== row.account_id ||
			(payload.sent?.providerId ?? null) !== row.provider_id
		)
			throw unavailable();
		return payload;
	}
	#send(tx: SqlReader, row: Row): { send: GmailSend; attempt: StoredAttempt } {
		const attempt = this.#storage.find(tx, "id", row.attempt_id);
		if (!attempt) throw unavailable();
		const bound = this.#storage.payload(attempt),
			{ evidence, candidate, sent } = this.#payload(row);
		if (
			attempt.outbox_id !== row.outbox_id ||
			bound.accountId !== row.account_id ||
			bound.credentialKind !== "gmail-oauth" ||
			bound.contentHash !== evidence.contentHash ||
			bound.epoch !== evidence.epoch ||
			bound.ticket.bodySha256 !== evidence.bodySha256 ||
			(row.outcome === "sent") !== (attempt.state === "SENT") ||
			(row.outcome === "unproven" && attempt.state !== "NEEDS_REAPPROVAL")
		)
			throw unavailable();
		return {
			attempt,
			send: Object.freeze({
				attemptId: row.attempt_id,
				outboxId: row.outbox_id,
				accountId: row.account_id,
				state: attempt.state,
				claimedAt: row.claimed_at,
				changedAt: attempt.updated_at,
				notBefore: bound.notBefore,
				deliverBy: bound.deliverBy,
				evidence: Object.freeze(evidence),
				candidate,
				sent: sent === null ? null : captureGmailSentReference(sent),
			}),
		};
	}
	#save(tx: SqlTransaction, prior: Row, change: Partial<Payload>, outcome: Outcome): void {
		const payload = { ...this.#payload(prior), ...change },
			updatedAt = Math.max(prior.updated_at, this.#storage.now()),
			next = {
				attempt_id: prior.attempt_id,
				outbox_id: prior.outbox_id,
				account_id: prior.account_id,
				claimed_at: prior.claimed_at,
				updated_at: updatedAt,
				outcome,
				provider_id: payload.sent?.providerId ?? null,
				payload: canonicalize(payload),
			};
		if (
			prior.outcome !== "open" ||
			tx.run(
				"UPDATE main.native_gmail_sends SET updated_at=?,outcome=?,provider_id=?,payload=?,mac=? WHERE attempt_id=? AND mac=?",
				[
					next.updated_at,
					next.outcome,
					next.provider_id,
					next.payload,
					this.#mac(next),
					prior.attempt_id,
					prior.mac,
				],
			).changes !== 1
		)
			throw unavailable();
	}

	/**
	 * Stores the exact request, its Date, Message-ID and boundaries and the ticket that may send it,
	 * all in the claim's own transaction. The caller has consumed the approval in the same one.
	 */
	issueInTransaction(
		tx: SqlTransaction,
		claim: GmailSendClaim,
		prepared: PreparedGmailSend,
	): SendTicket {
		return this.#guard(() => {
			assertStoreTransaction(this.#store, tx);
			const { rendered, evidence } = takePreparedGmailSend(prepared);
			if (
				claim.outboxId !== evidence.outboxId ||
				claim.accountId !== evidence.accountId ||
				claim.contentHash !== evidence.contentHash ||
				claim.epoch !== evidence.epoch
			)
				throw unavailable();
			const ticket = this.#storage.insertInTransaction(tx, {
				outboxId: claim.outboxId,
				accountId: claim.accountId,
				instanceId: claim.instanceId,
				credentialReference: claim.credentialReference,
				credentialGeneration: claim.credentialGeneration,
				credentialKind: "gmail-oauth",
				epoch: claim.epoch,
				contentHash: claim.contentHash,
				flagsHash: claim.flagsHash,
				notBefore: claim.notBefore,
				deliverBy: claim.deliverBy,
				method: rendered.method,
				url: rendered.url,
				contentType: rendered.contentType,
				headers: rendered.headers,
				body: rendered.body,
				approvedHeadersSha256: rendered.render.headersSha256,
				approvedBodySha256: evidence.bodySha256,
			});
			const attempt = this.#storage.find(tx, "ticket_id", ticket.id);
			if (attempt?.state !== "ISSUED") throw unavailable();
			const row = {
				attempt_id: attempt.id,
				outbox_id: claim.outboxId,
				account_id: claim.accountId,
				claimed_at: attempt.updated_at,
				updated_at: attempt.updated_at,
				outcome: "open" as const,
				provider_id: null,
				payload: canonicalize({ v: 1, evidence, candidate: null, sent: null, source: null }),
			};
			tx.run(
				"INSERT INTO main.native_gmail_sends(attempt_id,outbox_id,account_id,claimed_at,updated_at,outcome,provider_id,payload,mac) VALUES(?,?,?,?,?,?,?,?,?)",
				[
					row.attempt_id,
					row.outbox_id,
					row.account_id,
					row.claimed_at,
					row.updated_at,
					row.outcome,
					row.provider_id,
					row.payload,
					this.#mac(row),
				],
			);
			return ticket;
		});
	}

	read(attemptId: string): GmailSend | undefined {
		return this.#guard(() =>
			this.#storage.read((tx) => {
				if (!isUlid(attemptId)) throw unavailable();
				const row = this.#row(tx, "attempt_id", [attemptId]);
				return row && this.#send(tx, row).send;
			}),
		);
	}
	/** The hub's own evidence that a message in the mailbox is one it sent. */
	verified(accountId: string, providerId: string): GmailSend | undefined {
		return this.#guard(() =>
			this.#storage.read((tx) => {
				if (!isUlid(accountId) || !PROVIDER_ID.test(providerId)) throw unavailable();
				const row = this.#row(tx, "provider_id", [accountId, providerId]);
				return row && this.#send(tx, row).send;
			}),
		);
	}
	/** Whether Gmail answered another send of the account with this id, proven since or not. */
	answersAnother({ accountId, attemptId }: GmailSend, providerId: string): boolean {
		return this.#guard(() =>
			this.#storage.read((tx) => {
				const other = tx.get<{ attempt_id: string }>(
					"SELECT attempt_id FROM main.native_gmail_sends WHERE account_id=? AND attempt_id<>? AND json_extract(payload,'$.candidate')=? LIMIT 1",
					[accountId, attemptId, providerId],
				);
				return other !== undefined && this.#row(tx, "attempt_id", [other.attempt_id]) !== undefined;
			}),
		);
	}
	/** The stored request exactly as rendered, for the ledger to admit once. */
	request(attemptId: string): TicketedRequest {
		return this.#guard(() =>
			this.#storage.read((tx) => {
				const row = isUlid(attemptId) ? this.#row(tx, "attempt_id", [attemptId]) : undefined;
				if (!row) throw unavailable();
				const { attempt } = this.#send(tx, row),
					{ ticket, headers } = this.#storage.payload(attempt);
				if (attempt.state !== "ISSUED") throw unavailable();
				return {
					ticket,
					instanceId: ticket.instanceId,
					method: ticket.method,
					url: ticket.url,
					contentType: ticket.contentType,
					headers,
					body: attempt.body,
				};
			}),
		);
	}
	/** Closes an attempt that never reached Gmail. False means that it may have. */
	withdraw(attemptId: string): boolean {
		return this.#guard(() =>
			this.#storage.write((tx) => {
				const row = isUlid(attemptId) ? this.#row(tx, "attempt_id", [attemptId]) : undefined;
				if (!row) throw unavailable();
				const { attempt } = this.#send(tx, row);
				if (attempt.state === "ISSUED" || attempt.state === "REDEEMED")
					this.#storage.transition(tx, attempt, "NEEDS_REAPPROVAL");
				else if (!NEVER_SENT.has(attempt.state)) return false;
				if (row.outcome === "open") this.#save(tx, row, {}, "not_sent");
				return true;
			}),
		);
	}
	/** Keeps the id Gmail answered with, so a stop before the read-back loses nothing. */
	noteCandidate(attemptId: string, providerId: string): void {
		this.#guard(() =>
			this.#storage.write((tx) => {
				const row = isUlid(attemptId) ? this.#row(tx, "attempt_id", [attemptId]) : undefined;
				if (!row || !PROVIDER_ID.test(providerId)) throw unavailable();
				const { send } = this.#send(tx, row);
				if (send.state !== "UNKNOWN" || send.candidate !== null) throw unavailable();
				this.#save(tx, row, { candidate: providerId }, "open");
			}),
		);
	}

	/**
	 * Uncertain sends, oldest first. An attempt that ended without sending is closed on the way, so
	 * it no longer counts as sent mail.
	 */
	uncertain(limit: number, after = ""): readonly { attemptId: string; accountId: string }[] {
		return this.#guard(() => {
			if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) throw unavailable();
			return this.#storage.write((tx) => {
				const found: { attemptId: string; accountId: string }[] = [];
				let last = after;
				while (found.length < limit) {
					const ids = tx.all<{ attempt_id: string }>(
						"SELECT attempt_id FROM main.native_gmail_sends WHERE outcome='open' AND attempt_id>? ORDER BY attempt_id LIMIT 64",
						[last],
					);
					for (const { attempt_id: attemptId } of ids) {
						last = attemptId;
						const row = this.#row(tx, "attempt_id", [attemptId]);
						if (!row) throw unavailable();
						const { state, accountId } = this.#send(tx, row).send;
						if (NEVER_SENT.has(state)) this.#save(tx, row, {}, "not_sent");
						else if (state === "UNKNOWN" && found.length < limit)
							found.push(Object.freeze({ attemptId, accountId }));
					}
					if (ids.length < 64) break;
				}
				return Object.freeze(found);
			});
		});
	}
	openUncertain(
		attemptId: string,
	): { readonly handle: UncertainGmailSend; readonly send: GmailSend } | undefined {
		return this.#guard(() =>
			this.#storage.read((tx) => {
				const row = isUlid(attemptId) ? this.#row(tx, "attempt_id", [attemptId]) : undefined;
				if (!row) return undefined;
				const { send, attempt } = this.#send(tx, row);
				if (send.state !== "UNKNOWN" || row.outcome !== "open") return undefined;
				const handle = Object.freeze(Object.create(null)) as UncertainGmailSend;
				this.#uncertain.set(handle, {
					attemptId,
					expiresMono: this.#storage.monotonic() + READING_MS,
					attemptMac: attempt.mac,
					rowMac: row.mac,
				});
				return Object.freeze({ handle, send });
			}),
		);
	}
	#settle(
		handle: UncertainGmailSend,
		change: Partial<Payload>,
		outcome: "sent" | "unproven",
		within: GmailSettlement | undefined,
	): GmailSend {
		const held = this.#uncertain.get(handle);
		this.#uncertain.delete(handle);
		if (!held) throw unavailable();
		return this.#guard(() =>
			this.#storage.write((tx) => {
				const row = this.#row(tx, "attempt_id", [held.attemptId]);
				if (!row || row.mac !== held.rowMac || this.#storage.monotonic() > held.expiresMono)
					throw unavailable();
				const { attempt } = this.#send(tx, row);
				if (attempt.mac !== held.attemptMac) throw unavailable();
				this.#storage.settleUncertain(
					tx,
					attempt,
					outcome === "sent" ? "SENT" : "NEEDS_REAPPROVAL",
				);
				this.#save(tx, row, change, outcome);
				const settled = this.#row(tx, "attempt_id", [held.attemptId]);
				if (!settled) throw unavailable();
				const { send } = this.#send(tx, settled);
				within?.(tx, send);
				return send;
			}),
		);
	}
	/** Gmail's own copy proves the send. A message already proving another send is refused. */
	settleSent(
		handle: UncertainGmailSend,
		reference: GmailSentReference,
		source: GmailSentSource,
		within?: GmailSettlement,
	): GmailSend {
		const sent = this.#guard(() => captureGmailSentReference(reference));
		return this.#settle(handle, { sent, source }, "sent", within);
	}
	/** Nothing proved the send, so the owner decides again. The item itself is never resent. */
	settleUnproven(handle: UncertainGmailSend, within?: GmailSettlement): GmailSend {
		return this.#settle(handle, {}, "unproven", within);
	}

	/** Claim times of this account's sends after `since`, without those that provably never left. */
	claimedSince(accountId: string, since: number): readonly number[] {
		return this.#guard(() =>
			this.#storage.read((tx) => {
				if (!isUlid(accountId) || !UtcMs.safeParse(since).success) throw unavailable();
				return tx
					.all<{ claimed_at: number }>(
						"SELECT claimed_at FROM main.native_gmail_sends WHERE account_id=? AND claimed_at>? AND outcome<>'not_sent' ORDER BY claimed_at LIMIT ?",
						[accountId, since, MAX_COUNTED_SENDS],
					)
					.map((row) => row.claimed_at);
			}),
		);
	}
	/** The latest time this account's newest started sends changed; an unused claim sent nothing. */
	lastActivity(accountId: string): number | undefined {
		return this.#guard(() =>
			this.#storage.read((tx) => {
				if (!isUlid(accountId)) throw unavailable();
				const rows = tx.all<{ at: number }>(
					"SELECT max(s.updated_at,a.updated_at) AS at FROM main.native_gmail_sends s JOIN main.native_send_attempts a ON a.id=s.attempt_id WHERE s.account_id=? AND a.state<>'ISSUED' ORDER BY s.claimed_at DESC LIMIT 8",
					[accountId],
				);
				return rows.length === 0 ? undefined : Math.max(...rows.map((row) => row.at));
			}),
		);
	}
	destroy(): void {
		if (this.#destroyed) return;
		this.#destroyed = true;
		this.#key.fill(0);
		this.#storage.destroy();
	}
}
