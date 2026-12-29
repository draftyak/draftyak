import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type HeaderList, headersSha256, sha256Hex } from "@draftyak/protocol/hash";
import { AuditChain } from "../../src/audit/chain.ts";
import { CredentialVault } from "../../src/credentials/vault.ts";
import type { Clock, TimerClock } from "../../src/kernel/clock.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import {
	type ChannelSender,
	createNativeSender,
	createSendExecutor,
	type DueSend,
	type SendExecutor,
	type SendOrder,
	type SendSettlementPort,
} from "../../src/outbox/executor.ts";
import { createNativeCredentialRefresh } from "../../src/outbox/executor-credentials.ts";
import {
	createNativeHttpSendTransport,
	type NativeHttpSendTransport,
} from "../../src/outbox/http-send.ts";
import type { ClaimPort, ClaimRequest, ClaimResult } from "../../src/outbox/scheduler-ports.ts";
import {
	attemptView,
	type SendAttemptState,
	SendTicketStorage,
	type StoredSendBinding,
} from "../../src/outbox/ticket-storage.ts";
import { SendTicketLedger } from "../../src/outbox/tickets.ts";
import type { NetworkTestHooks } from "../../src/plugins/broker/network/test-context.ts";
import { HubStore, type SqlTransaction } from "../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import { migrations, nativeBinding } from "../store/helpers.ts";

requireLoopbackNetworkGuard();
const source = path.resolve(import.meta.dirname, "../../src");
/** Where every chat item goes. Slack's answer has to name it again. */
export const SLACK_CHANNEL = "C0DYTEST01";

/** A hub database with the real tickets and a stand-in for the outbox items. */
export interface TestHub {
	readonly clock: Clock;
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly vault: CredentialVault;
	readonly attempts: SendTicketStorage;
	/** The store's ledger; the first one ends what an earlier run left open. */
	readonly openLedger: () => SendTicketLedger;
	readonly close: () => void;
}
export async function openHub(options: {
	readonly folder: string;
	readonly masterKey: Uint8Array;
	readonly clock: Clock;
	readonly create?: boolean;
}): Promise<TestHub> {
	const { folder, clock, create = false } = options,
		items = path.join(folder, "items"),
		key = new MasterKey(Buffer.from(options.masterKey)),
		auditKey = key.derive("audit"),
		audit = new AuditChain(auditKey);
	auditKey.fill(0);
	if (create) {
		mkdirSync(items);
		writeFileSync(
			path.join(items, "0001_items.sql"),
			"CREATE TABLE outbox(id TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT;",
		);
	}
	const folders = {
			audit: path.join(migrations, "audit"),
			credentials: path.join(source, "credentials/migrations"),
			tickets: path.join(source, "outbox/migrations"),
			items,
		},
		store = new HubStore({
			filename: path.join(folder, "hub.db"),
			nativeBinding,
			masterKey: key,
			create,
			migrations: folders,
		});
	if (create) for (const name of Object.keys(folders)) await store.migrate(name);
	const vault = new CredentialVault(store, audit, key),
		attempts = new SendTicketStorage(store, audit, vault, key, clock),
		ledgers: SendTicketLedger[] = [];
	return {
		clock,
		store,
		audit,
		vault,
		attempts,
		openLedger: () => {
			const ledger = new SendTicketLedger(store, audit, vault, key, clock);
			ledgers.push(ledger);
			return ledger;
		},
		close: () => {
			for (const ledger of ledgers) ledger.destroy();
			attempts.destroy();
			store.close();
			audit.destroy();
			key.destroy();
		},
	};
}

export interface TestAccount {
	readonly id: string;
	readonly kind: DueSend["kind"];
	readonly credential: string;
}
export function addAccount(hub: TestHub, kind: DueSend["kind"]): TestAccount {
	const accountId = newId(),
		accessToken = `DYTEST-${randomBytes(24).toString("hex")}`,
		credential = hub.store.write((tx) =>
			kind === "email"
				? hub.vault.createInTransaction(
						tx,
						{ ownerKind: "account", ownerId: accountId, kind: "gmail-oauth" },
						{
							kind: "gmail-oauth",
							accessToken,
							refreshToken: `DYTEST-${randomBytes(24).toString("hex")}`,
							expiresAt: Date.now() + 3_600_000,
						},
					)
				: hub.vault.createInTransaction(
						tx,
						{ ownerKind: "account", ownerId: accountId, kind: "slack-token" },
						{ kind: "slack-token", accessToken, expiresAt: null },
					),
		);
	return { id: accountId, kind, credential };
}
/** An approved item, due now and for the next two minutes. */
export function addItem(hub: TestHub, account: TestAccount, channel = "C1"): DueSend {
	const outboxId = newId(),
		now = hub.clock.wallMs();
	hub.store.write((tx) => tx.run("INSERT INTO outbox(id,state) VALUES(?,'APPROVED')", [outboxId]));
	return {
		kind: account.kind,
		pacingKey: account.kind === "email" ? account.id : `${account.id}/${channel}`,
		claim: {
			outboxId,
			accountId: account.id,
			from: "APPROVED",
			window: { notBefore: now, deliverBy: now + 120_000 },
			second: null,
			checked: { early: now, late: now },
			newestInbound: null,
		},
	};
}
export function itemState(hub: TestHub, due: DueSend): string | undefined {
	return hub.store.read(
		(db) =>
			db.get<{ state: string }>("SELECT state FROM outbox WHERE id=?", [due.claim.outboxId])?.state,
	);
}
export function attemptState(hub: TestHub, due: DueSend): SendAttemptState | undefined {
	return hub.attempts.read((db) => hub.attempts.find(db, "outbox_id", due.claim.outboxId)?.state);
}

/** Moves an approved item to SENDING and gives it its one ticket, in one write. */
export class TestClaims implements ClaimPort {
	readonly requests: ClaimRequest[] = [];
	/** Around the claim's own write. */
	before: (request: ClaimRequest, signal: AbortSignal) => Promise<void> = async () => {};
	after: (result: ClaimResult) => Promise<ClaimResult> = async (result) => result;
	readonly #hub: TestHub;
	readonly #accounts: readonly TestAccount[];

	constructor(hub: TestHub, accounts: readonly TestAccount[]) {
		this.#hub = hub;
		this.#accounts = accounts;
	}
	async claim(request: ClaimRequest, signal: AbortSignal): Promise<ClaimResult> {
		this.requests.push(request);
		await this.before(request, signal);
		return this.after(this.#hub.store.write((tx) => this.#claim(tx, request)));
	}
	#claim(tx: SqlTransaction, { outboxId, accountId, window }: ClaimRequest): ClaimResult {
		const { attempts } = this.#hub,
			account = this.#accounts.find((known) => known.id === accountId);
		if (!account) throw new Error("DYTEST-account");
		if (attempts.find(tx, "outbox_id", outboxId)) return { kind: "refused", reason: "fenced" };
		if (
			tx.run("UPDATE outbox SET state='SENDING' WHERE id=? AND state='APPROVED'", [outboxId])
				.changes !== 1
		)
			return { kind: "refused", reason: "state" };
		const email = account.kind === "email",
			contentType = email
				? `multipart/related; boundary="DYTEST-${randomBytes(12).toString("hex")}"`
				: "application/json",
			headers: HeaderList = [["content-type", contentType]],
			text = `DYTEST-${randomBytes(24).toString("hex")}`,
			body = Buffer.from(email ? text : JSON.stringify({ channel: SLACK_CHANNEL, text })),
			binding: StoredSendBinding = {
				accountId,
				credentialReference: account.credential,
				credentialGeneration: 1,
				credentialKind: email ? "gmail-oauth" : "slack-token",
				epoch: 3,
				contentHash: sha256Hex("DYTEST content"),
				flagsHash: sha256Hex("DYTEST flags"),
				...window,
			},
			ticket = attempts.insertInTransaction(tx, {
				...binding,
				outboxId,
				instanceId: newId(),
				method: "POST",
				url: email
					? "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart"
					: "https://slack.com/api/chat.postMessage",
				contentType,
				headers,
				body,
				approvedHeadersSha256: headersSha256(headers),
				approvedBodySha256: sha256Hex(body),
			}),
			row = attempts.find(tx, "ticket_id", ticket.id);
		if (!row) throw new Error("DYTEST-attempt");
		return { kind: "claimed", attempt: attemptView(row) };
	}
}

/** Gives the item the state of its attempt. */
export class TestSettlement implements SendSettlementPort {
	readonly calls: { readonly attemptId: string; readonly state: SendAttemptState }[] = [];
	/** Runs after the item has moved, still inside the write. */
	last: (tx: SqlTransaction) => unknown = () => undefined;
	readonly #hub: TestHub;

	constructor(hub: TestHub) {
		this.#hub = hub;
	}
	settle(attemptId: string, tx: SqlTransaction): undefined {
		const row = this.#hub.attempts.find(tx, "id", attemptId);
		if (!row) throw new Error("DYTEST-attempt");
		this.calls.push({ attemptId, state: row.state });
		tx.run("UPDATE outbox SET state=? WHERE id=? AND state='SENDING'", [row.state, row.outbox_id]);
		return this.last(tx) as undefined;
	}
}

/** One run of the hub with its own ledger and transport behind the executor. */
export function startNative(
	hub: TestHub,
	claims: ClaimPort,
	clock: TimerClock,
): {
	readonly executor: SendExecutor;
	readonly settlement: TestSettlement;
	readonly transport: NativeHttpSendTransport;
} {
	const ledger = hub.openLedger(),
		transport = createNativeHttpSendTransport({
			ledger,
			vault: hub.vault,
			networkPolicy: { deniedAddresses: [], deniedPorts: [] },
			clock,
		}),
		native = createNativeSender({ ledger, attempts: hub.attempts, transport }),
		settlement = new TestSettlement(hub),
		executor = createSendExecutor({
			store: hub.store,
			lifecycle: { beginClaim: () => ({ release: () => undefined }) },
			attempts: hub.attempts,
			credentials: createNativeCredentialRefresh({
				store: hub.store,
				vault: hub.vault,
				exchanges: {},
			}),
			claims,
			settlement,
			senders: { email: native, chat: native },
			clock,
		});
	return { executor, settlement, transport };
}
/** Leads every provider's name to a TLS server on this machine. */
export const loopbackTo = (ca: string, port: number): NetworkTestHooks => ({
	ca,
	resolve: async () => [{ address: "8.8.8.8", family: 4 }],
	dial: () => ({ address: "127.0.0.1", family: 4, port }),
});

export interface TestSend {
	readonly attemptId: string;
	readonly order: SendOrder;
	readonly signal: AbortSignal;
	readonly startedMono: number;
	/** Uses the ticket, as every sender does right before its request, and returns how to end it. */
	start(): (outcome: "SENT" | "FAILED" | "UNKNOWN") => void;
}
/** Goes through the real ledger, with a scripted provider behind it. */
export class TestSender implements ChannelSender {
	readonly sends: TestSend[] = [];
	act: (send: TestSend) => Promise<unknown> = async (send) => send.start()("SENT");
	readonly #hub: TestHub;
	readonly #ledger: SendTicketLedger;

	constructor(hub: TestHub, ledger: SendTicketLedger) {
		this.#hub = hub;
		this.#ledger = ledger;
	}
	async send(attemptId: string, order: SendOrder, signal: AbortSignal): Promise<unknown> {
		const send: TestSend = {
			attemptId,
			order,
			signal,
			startedMono: this.#hub.clock.monotonicMs(),
			start: () => this.#start(attemptId, order),
		};
		this.sends.push(send);
		return this.act(send);
	}
	#start(attemptId: string, order: SendOrder): ReturnType<TestSend["start"]> {
		const { attempts } = this.#hub,
			ledger = this.#ledger,
			row = attempts.read((db) => attempts.find(db, "id", attemptId));
		if (!row) throw new Error("DYTEST-attempt");
		const { ticket, headers } = attempts.payload(row),
			{ instanceId, method, url, contentType } = ticket,
			{ dispatch, credential } = ledger.beginDispatch(
				ledger.redeem(
					{ ticket, instanceId, method, url, contentType, headers, body: row.body },
					order.within,
				),
			);
		// Before the request, so that an answer after the item's window can still be stored.
		ledger.prepareDispatchWrite(dispatch);
		return (outcome) => {
			if (outcome !== "SENT") ledger.recordOutcome(dispatch, outcome);
			else if (credential.binding.kind === "slack-token")
				ledger.completeSlackSend(dispatch, {
					status: 200,
					headers: [["content-type", "application/json"]],
					body: Buffer.from(
						JSON.stringify({ ok: true, channel: SLACK_CHANNEL, ts: "1800000000.000100" }),
					),
				});
			else
				ledger.completeGmailSend(dispatch, {
					message: {
						kind: "email.message",
						providerId: "DYTEST-message",
						threadId: "DYTEST-thread",
						internalDate: 1_800_000_000_000,
						labelIds: ["SENT"],
						sizeBytes: 321,
					},
					messageIdHeader: "<DYTEST-message@example.test>",
					bytesRead: 512,
				});
		};
	}
}
