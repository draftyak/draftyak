import { types } from "node:util";
import { Ulid } from "@draftyak/protocol/scalars";
import {
	type SendTicket,
	type TicketedRequest,
	type TicketMismatch,
	ticketMismatch,
} from "@draftyak/protocol/send-ticket";
import type { AuditChain } from "../audit/chain.ts";
import { type CredentialBinding, CredentialVault } from "../credentials/vault.ts";
import { type Clock, systemClock } from "../kernel/clock.ts";
import type { MasterKey } from "../kernel/master-key.ts";
import type { HubStore, SqlReader, SqlTransaction } from "../store/store.ts";
import type { SlackSendResult } from "./classifiers/slack.ts";
import type { NativeGmailSendReceiptData } from "./gmail-receipt.ts";
import type { NativeSlackSendReceiptData } from "./slack-receipt.ts";
import { decodeSlackSendAnswer, type NativeSlackSendAnswer } from "./slack-send-data.ts";
import {
	attemptView,
	copyBody,
	copyHeaders,
	credentialOwner,
	dataRecord,
	type RenderedSend,
	type SendAttempt,
	SendTicketError,
	SendTicketStorage,
	type StoredAttempt,
	unavailable,
} from "./ticket-storage.ts";

declare const redemptionBrand: unique symbol;
declare const dispatchBrand: unique symbol;
export interface SendRedemption {
	readonly [redemptionBrand]: true;
}
export interface SendDispatch {
	readonly [dispatchBrand]: true;
}
export interface NativeDispatchRequest extends RenderedSend {
	readonly dispatch: SendDispatch;
	readonly ticket: SendTicket;
	readonly credential: {
		readonly reference: string;
		readonly generation: number;
		readonly binding: CredentialBinding;
	};
}
export class SendTicketRefusal extends SendTicketError {
	readonly reason: TicketMismatch | "SEND_STATE_CHANGED";
	constructor(reason: TicketMismatch | "SEND_STATE_CHANGED") {
		super();
		this.reason = reason;
	}
}
interface Lease {
	readonly id: string;
	readonly expiresMono: number;
	readonly issuedAt: number;
	readonly issuedMono: number;
	readonly exp: number;
	readonly credential: {
		readonly reference: string;
		readonly generation: number;
		readonly binding: CredentialBinding;
	};
	readonly within: ((tx: SqlTransaction) => void) | undefined;
}
interface Coordinator {
	readonly redemptions: WeakMap<SendRedemption, Lease>;
	readonly dispatches: WeakMap<SendDispatch, Lease>;
	readonly writes: WeakSet<SendDispatch>;
	damaged: boolean;
}
const coordinators = new WeakMap<HubStore, Coordinator>();
const stateFromStorage = SendTicketStorage.prototype.find;
const receiptApply = Reflect.apply;
const receiptStorage = Object.freeze({
	read: SendTicketStorage.prototype.read,
	write: SendTicketStorage.prototype.write,
	find: SendTicketStorage.prototype.find,
	payload: SendTicketStorage.prototype.payload,
	receipt: SendTicketStorage.prototype.gmailReceipt,
	complete: SendTicketStorage.prototype.completeGmailSendInTransaction,
	slackReceipt: SendTicketStorage.prototype.slackReceipt,
	completeSlack: SendTicketStorage.prototype.completeSlackSendInTransaction,
	transition: SendTicketStorage.prototype.transition,
	now: SendTicketStorage.prototype.now,
});
export interface NativeGmailSendCompletion {
	readonly attempt: SendAttempt;
	readonly receipt?: NativeGmailSendReceiptData;
}
export interface CompletedNativeGmailSend extends NativeGmailSendCompletion {
	readonly receipt: NativeGmailSendReceiptData;
}
/**
 * The ended attempt and what Slack's answer proved. An attempt that a rate limit stopped is FAILED,
 * since nothing was sent; when to try again is only reported.
 */
export interface NativeSlackSendCompletion {
	readonly attempt: SendAttempt;
	readonly result: SlackSendResult;
}
export interface StoredNativeSlackSend {
	readonly attempt: SendAttempt;
	readonly receipt?: NativeSlackSendReceiptData;
}
function presented(input: unknown): { id?: string; ticket?: unknown; request?: TicketedRequest } {
	// Obtain only a plain own data id before inspecting hostile fields, so a found ticket is
	// durably burned even when another field cannot be captured. No caller getter is invoked.
	if (
		!input ||
		typeof input !== "object" ||
		types.isProxy(input) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(input))
	)
		return {};
	const descriptor = Object.getOwnPropertyDescriptor(input, "ticket");
	if (!descriptor || !("value" in descriptor)) return {};
	const raw = descriptor.value;
	if (
		!raw ||
		typeof raw !== "object" ||
		types.isProxy(raw) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(raw))
	)
		return {};
	const idDescriptor = Object.getOwnPropertyDescriptor(raw, "id"),
		id = idDescriptor && "value" in idDescriptor ? idDescriptor.value : undefined;
	if (!Ulid.safeParse(id).success) return {};
	try {
		const ticket = dataRecord(raw, [
			"id",
			"outboxId",
			"instanceId",
			"method",
			"url",
			"headersSha256",
			"contentType",
			"bodySha256",
			"exp",
		]);
		for (const [name, limit] of [
			["id", 26],
			["outboxId", 26],
			["instanceId", 26],
			["method", 5],
			["url", 8192],
			["headersSha256", 64],
			["contentType", 256],
			["bodySha256", 64],
		] as const) {
			if (typeof ticket[name] !== "string" || ticket[name].length > limit) return { id };
		}
		if (!Number.isSafeInteger(ticket.exp)) return { id };
		const data = dataRecord(input, [
			"ticket",
			"instanceId",
			"method",
			"url",
			"contentType",
			"headers",
			"body",
		]);
		if (
			[data.instanceId, data.method, data.url, data.contentType].some(
				(value) => typeof value !== "string",
			)
		)
			return { id };
		return {
			id,
			request: {
				ticket,
				instanceId: data.instanceId as string,
				method: data.method as string,
				url: data.url as string,
				contentType: data.contentType as string,
				headers: copyHeaders(data.headers),
				body: copyBody(data.body),
			},
		};
	} catch {
		return { id };
	}
}

/**
 * Native ticket consumption and durable IO fencing. It cannot issue tickets or authorize a
 * caller. Native device/approval, revision and account services must supply that authority.
 */
export class SendTicketLedger {
	readonly #storage: SendTicketStorage;
	readonly #coordinator: Coordinator;
	readonly #vault: CredentialVault;
	constructor(
		store: HubStore,
		audit: AuditChain,
		vault: CredentialVault,
		masterKey: MasterKey,
		clock: Clock = systemClock,
	) {
		this.#storage = new SendTicketStorage(store, audit, vault, masterKey, clock);
		this.#vault = vault;
		let shared = coordinators.get(store);
		if (!shared) {
			const opening: Coordinator = {
				...{ redemptions: new WeakMap(), dispatches: new WeakMap(), writes: new WeakSet() },
				damaged: false,
			};
			// A recovered ticket never becomes a fresh lease. A possibly effective attempt remains
			// UNKNOWN until provider-specific reconciliation; this core has no automatic retry path.
			try {
				this.#storage.write((tx) => {
					let after = "";
					for (;;) {
						const rows = tx.all<{ id: string }>(
							"SELECT id FROM main.native_send_attempts WHERE id>? AND state IN ('ISSUED','REDEEMED','SENDING') ORDER BY id LIMIT 128",
							[after],
						);
						for (const { id } of rows) {
							after = id;
							const row = this.#intact(tx, id);
							if (!row) {
								opening.damaged = true;
								continue;
							}
							this.#storage.transition(
								tx,
								row,
								row.state === "SENDING" ? "UNKNOWN" : "NEEDS_REAPPROVAL",
							);
						}
						if (rows.length < 128) break;
					}
				});
			} catch {
				this.#storage.destroy();
				throw unavailable();
			}
			coordinators.set(store, opening);
			shared = opening;
		}
		this.#coordinator = shared;
	}
	/**
	 * Whether an earlier run left an attempt open whose record is damaged. Every use of the record
	 * checks it and refuses, so that it is never sent.
	 */
	get damaged(): boolean {
		return this.#coordinator.damaged;
	}
	/** Undefined for a damaged record. A failing database is something else, and is thrown. */
	#intact(tx: SqlTransaction, id: string): StoredAttempt | undefined {
		try {
			return this.#storage.find(tx, "id", id);
		} catch (error) {
			if (error instanceof SendTicketError) return undefined;
			throw error;
		}
	}
	/** Native composition pin; copied references/generations do not identify this vault instance. */
	assertVault(vault: CredentialVault): void {
		try {
			if (vault !== this.#vault) throw unavailable();
		} catch {
			throw unavailable();
		}
	}
	#lease(row: StoredAttempt, within: Lease["within"]): Lease {
		const payload = this.#storage.payload(row),
			now = this.#storage.now();
		if (now < payload.issuedAt || now > payload.ticket.exp) throw unavailable();
		return {
			id: row.id,
			expiresMono: payload.issuedMonotonic + payload.ticket.exp - payload.issuedAt,
			issuedAt: payload.issuedAt,
			issuedMono: payload.issuedMonotonic,
			exp: payload.ticket.exp,
			credential: {
				reference: payload.credentialReference,
				generation: payload.credentialGeneration,
				binding: credentialOwner(payload),
			},
			within,
		};
	}
	#current(tx: SqlTransaction, row: StoredAttempt, lease?: Lease): void {
		const payload = this.#storage.payload(row),
			now = this.#storage.now(),
			mono = this.#storage.monotonic();
		if (
			now < payload.issuedAt ||
			now > payload.ticket.exp ||
			mono < payload.issuedMonotonic ||
			mono > payload.issuedMonotonic + payload.ticket.exp - payload.issuedAt ||
			(payload.notBefore !== null && now < payload.notBefore) ||
			(lease &&
				(now < lease.issuedAt || now > lease.exp || this.#storage.monotonic() > lease.expiresMono))
		)
			throw unavailable();
		this.#storage.assertCredential(tx, payload);
	}
	/** `within` joins the write that stores what the request did. No refusal reaches it. */
	redeem(input: TicketedRequest, within?: (tx: SqlTransaction) => void): SendRedemption {
		const captured = presented(input);
		let reason: TicketMismatch | "SEND_STATE_CHANGED" | undefined,
			accepted: StoredAttempt | undefined;
		try {
			this.#storage.write((tx) => {
				const row = captured.id
					? stateFromStorage.call(this.#storage, tx, "ticket_id", captured.id)
					: undefined;
				if (row?.state !== "ISSUED") {
					reason = "TICKET_UNKNOWN";
					return;
				}
				const payload = this.#storage.payload(row);
				reason = captured.request
					? ticketMismatch(payload.ticket, captured.request, this.#storage.now())
					: "TICKET_INVALID";
				if (!reason) {
					try {
						this.#current(tx, row);
					} catch {
						reason = "SEND_STATE_CHANGED";
					}
				}
				// Refusal must commit the burn; throwing inside this transaction would resurrect it.
				accepted = this.#storage.transition(
					tx,
					row,
					reason ? (reason === "TICKET_EXPIRED" ? "EXPIRED" : "NEEDS_REAPPROVAL") : "REDEEMED",
				);
			});
			if (reason) throw new SendTicketRefusal(reason);
			if (!accepted) throw unavailable();
			const lease = this.#lease(accepted, within),
				handle = Object.freeze(Object.create(null)) as SendRedemption;
			this.#coordinator.redemptions.set(handle, lease);
			return handle;
		} catch (error) {
			if (error instanceof SendTicketRefusal) throw error;
			throw unavailable();
		}
	}
	/** Commit the possibly-effective fence before returning any request for native IO. */
	beginDispatch(redemption: SendRedemption): NativeDispatchRequest {
		const lease = this.#coordinator.redemptions.get(redemption);
		this.#coordinator.redemptions.delete(redemption);
		if (!lease) throw unavailable();
		let accepted: StoredAttempt | undefined,
			refused = false;
		try {
			this.#storage.write((tx) => {
				const row = this.#storage.find(tx, "id", lease.id);
				if (row?.state !== "REDEEMED") throw unavailable();
				try {
					this.#current(tx, row, lease);
				} catch {
					refused = true;
				}
				accepted = this.#storage.transition(tx, row, refused ? "NEEDS_REAPPROVAL" : "SENDING");
			});
			if (refused || !accepted) throw unavailable();
			const payload = this.#storage.payload(accepted),
				handle = Object.freeze(Object.create(null)) as SendDispatch;
			this.#coordinator.dispatches.set(handle, lease);
			return Object.freeze({
				dispatch: handle,
				ticket: Object.freeze(payload.ticket),
				method: payload.ticket.method,
				url: payload.ticket.url,
				contentType: payload.ticket.contentType,
				headers: payload.headers,
				body: copyBody(accepted.body),
				credential: Object.freeze({
					reference: payload.credentialReference,
					generation: payload.credentialGeneration,
					binding: Object.freeze(credentialOwner(payload)),
				}),
			});
		} catch {
			throw unavailable();
		}
	}
	/** Acquire one current write right immediately before actual native request end. */
	prepareDispatchWrite(dispatch: SendDispatch): NativeDispatchRequest {
		const lease = this.#coordinator.dispatches.get(dispatch);
		if (!lease || this.#coordinator.writes.has(dispatch)) throw unavailable();
		// A failed preparation consumes the in-process write right too. Recovery never reopens it.
		this.#coordinator.writes.add(dispatch);
		try {
			const row = this.#storage.write((tx) => {
				const current = this.#storage.find(tx, "id", lease.id);
				if (current?.state !== "SENDING") throw unavailable();
				this.#current(tx, current, lease);
				return current;
			});
			const payload = this.#storage.payload(row);
			return Object.freeze({
				dispatch,
				ticket: Object.freeze(payload.ticket),
				method: payload.ticket.method,
				url: payload.ticket.url,
				contentType: payload.ticket.contentType,
				headers: payload.headers,
				body: copyBody(row.body),
				credential: Object.freeze({
					reference: payload.credentialReference,
					generation: payload.credentialGeneration,
					binding: Object.freeze(credentialOwner(payload)),
				}),
			});
		} catch {
			throw unavailable();
		}
	}
	/** Final small native check after rendering/header work and immediately before request end. */
	assertDispatchWriteCurrent(dispatch: SendDispatch): void {
		try {
			const lease = this.#coordinator.dispatches.get(dispatch);
			if (!lease || !this.#coordinator.writes.has(dispatch)) throw unavailable();
			if (
				CredentialVault.prototype.describe.call(
					this.#vault,
					lease.credential.reference,
					lease.credential.binding,
				).generation !== lease.credential.generation
			)
				throw unavailable();
			const now = this.#storage.now(),
				mono = this.#storage.monotonic();
			if (
				now < lease.issuedAt ||
				now > lease.exp ||
				mono < lease.issuedMono ||
				mono > lease.expiresMono
			)
				throw unavailable();
		} catch {
			throw unavailable();
		}
	}
	/** What a request did stays recorded even if the step that joins its write refuses. */
	#store<T>(lease: Lease, work: (tx: SqlTransaction) => T): T {
		const { within } = lease;
		if (within) {
			let stored: T | undefined;
			try {
				receiptApply(receiptStorage.write, this.#storage, [
					(tx: SqlTransaction) => {
						stored = work(tx);
						return within(tx);
					},
				]);
				return stored as T;
			} catch {
				/* That write rolled back as a whole; the outcome is stored on its own. */
			}
		}
		return receiptApply(receiptStorage.write, this.#storage, [work]);
	}
	/**
	 * Called only by the native executor holding the IO handle, after its real observation. A sent
	 * message needs its receipt, so SENT comes only from the provider's own completion.
	 */
	recordOutcome(dispatch: SendDispatch, outcome: "FAILED" | "EXPIRED" | "UNKNOWN"): SendAttempt {
		const lease = this.#coordinator.dispatches.get(dispatch);
		this.#coordinator.dispatches.delete(dispatch);
		if (!lease || !["FAILED", "EXPIRED", "UNKNOWN"].includes(outcome)) throw unavailable();
		try {
			return this.#store(lease, (tx) => {
				const row = this.#storage.find(tx, "id", lease.id);
				if (row?.state !== "SENDING") throw unavailable();
				// Outcome recording remains possible after expiry/revocation: losing authority cannot
				// erase the observation of IO which already happened. It never creates another ticket.
				return attemptView(this.#storage.transition(tx, row, outcome));
			});
		} catch {
			throw unavailable();
		}
	}
	/** The attempt that a lease is sending, still bound to the lease's own account and credential. */
	#sending(tx: SqlTransaction, lease: Lease) {
		const row = receiptApply(receiptStorage.find, this.#storage, [tx, "id", lease.id]);
		if (row?.state !== "SENDING") throw unavailable();
		const payload = receiptApply(receiptStorage.payload, this.#storage, [row]);
		if (
			payload.accountId !== lease.credential.binding.ownerId ||
			payload.credentialKind !== lease.credential.binding.kind ||
			payload.credentialReference !== lease.credential.reference ||
			payload.credentialGeneration !== lease.credential.generation
		)
			throw unavailable();
		return { row, payload };
	}
	/** Internal native completion; the genuine IO lease selects the account and durable attempt. */
	completeGmailSend(
		dispatch: SendDispatch,
		receipt: NativeGmailSendReceiptData,
	): CompletedNativeGmailSend {
		const lease = this.#coordinator.dispatches.get(dispatch);
		this.#coordinator.dispatches.delete(dispatch);
		if (
			!lease ||
			lease.credential.binding.kind !== "gmail-oauth" ||
			!this.#coordinator.writes.has(dispatch)
		)
			throw unavailable();
		try {
			return this.#store(lease, (tx) => {
				const { row } = this.#sending(tx, lease);
				const actual = receiptApply(receiptStorage.complete, this.#storage, [tx, row, receipt]);
				const saved = receiptApply(receiptStorage.receipt, this.#storage, [tx, actual]);
				if (!saved) throw unavailable();
				return Object.freeze({ attempt: attemptView(actual), receipt: saved });
			});
		} catch {
			throw unavailable();
		}
	}
	/** Internal native completion; the stored request and window, not the caller, judge the answer. */
	completeSlackSend(
		dispatch: SendDispatch,
		answer: NativeSlackSendAnswer,
	): NativeSlackSendCompletion {
		const lease = this.#coordinator.dispatches.get(dispatch);
		this.#coordinator.dispatches.delete(dispatch);
		if (lease?.credential.binding.kind !== "slack-token" || !this.#coordinator.writes.has(dispatch))
			throw unavailable();
		try {
			return this.#store(lease, (tx) => {
				const { row, payload } = this.#sending(tx, lease),
					now = receiptApply(receiptStorage.now, this.#storage, []),
					result = decodeSlackSendAnswer(row.body, answer, now, payload.deliverBy);
				const actual =
					result.state === "SENT"
						? receiptApply(receiptStorage.completeSlack, this.#storage, [
								tx,
								row,
								{ channelId: result.channelId, ts: result.ts },
							])
						: receiptApply(receiptStorage.transition, this.#storage, [
								tx,
								row,
								result.state === "UNKNOWN" ? "UNKNOWN" : "FAILED",
							]);
				return Object.freeze({ attempt: attemptView(actual), result });
			});
		} catch {
			throw unavailable();
		}
	}
	getAttempt(outboxId: string): SendAttempt | undefined {
		try {
			return this.#storage.read((tx) => {
				const row = this.#storage.find(tx, "outbox_id", outboxId);
				return row ? attemptView(row) : undefined;
			});
		} catch {
			throw unavailable();
		}
	}
	/** Stored outcome after the original completion is gone; a missing receipt never means unsent. */
	getGmailSend(outboxId: string): NativeGmailSendCompletion | undefined {
		try {
			return receiptApply(receiptStorage.read, this.#storage, [
				(tx: SqlReader) => {
					const row = receiptApply(receiptStorage.find, this.#storage, [tx, "outbox_id", outboxId]);
					if (!row) return undefined;
					const receipt = receiptApply(receiptStorage.receipt, this.#storage, [tx, row]);
					return Object.freeze({ attempt: attemptView(row), ...(receipt ? { receipt } : {}) });
				},
			]);
		} catch {
			throw unavailable();
		}
	}
	/** Stored outcome after the original completion is gone; a missing receipt never means unsent. */
	getSlackSend(outboxId: string): StoredNativeSlackSend | undefined {
		try {
			return receiptApply(receiptStorage.read, this.#storage, [
				(tx: SqlReader) => {
					const row = receiptApply(receiptStorage.find, this.#storage, [tx, "outbox_id", outboxId]);
					if (!row) return undefined;
					const receipt = receiptApply(receiptStorage.slackReceipt, this.#storage, [tx, row]);
					return Object.freeze({ attempt: attemptView(row), ...(receipt ? { receipt } : {}) });
				},
			]);
		} catch {
			throw unavailable();
		}
	}
	destroy(): void {
		this.#storage.destroy();
	}
}
