import { createHmac, randomBytes } from "node:crypto";
import type { TicketedRequest } from "@draftyak/protocol/send-ticket";
import type { CredentialVault as Vault } from "../../src/credentials/vault.ts";
import type { NativeRevision } from "../../src/drafts/revisions.ts";
import type { NativeGmailSendReceiptData } from "../../src/outbox/gmail-receipt.ts";
import type { NativeProposalRecord } from "../../src/outbox/propose.ts";
import type { SendSettlement } from "../../src/outbox/settle.ts";
import type {
	SendAttemptState,
	SendTicketInsert,
	SendTicketStorage as Storage,
	StoredAttempt,
} from "../../src/outbox/ticket-storage.ts";
import type { SendTicketLedger as Ledger } from "../../src/outbox/tickets.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { Fixture } from "../identity/challenges-fixture.ts";
import type { ApprovedItem } from "./claim-fixture.ts";

requireLoopbackNetworkGuard();
const { envelope, fixture, native } = await import("../identity/challenges-fixture.ts");
const { approve } = await import("./claim-fixture.ts");
const { sha256Hex } = await import("@draftyak/protocol/hash");
const { canonicalize } = await import("@draftyak/protocol/jcs");
const { CredentialVault } = await import("../../src/credentials/vault.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { settleNativeOutboxSend } = await import("../../src/outbox/settle.ts");
const { sendMigrations, ticketFor } = await import("./settle-hub.ts");
const { SendTicketStorage } = await import("../../src/outbox/ticket-storage.ts");
const { SendTicketLedger } = await import("../../src/outbox/tickets.ts");
const { claimApprovedSend, readSendClaim } = await import("../../src/outbox/verifier.ts");

type Row = Record<string, string | number | null>;
export interface Sends {
	readonly f: Fixture;
	readonly vault: Vault;
	readonly storage: Storage;
}
export interface ClaimedItem extends ApprovedItem {
	/** What the ticket was issued for. */
	readonly request: SendTicketInsert;
	readonly ticket: ReturnType<Storage["insertInTransaction"]>;
}
/** A hub with approvals and send attempts. The ticket ledger is opened by the test, as by a start. */
export async function sends(seed?: Uint8Array): Promise<Sends> {
	const f = await fixture(
			undefined,
			{},
			{
				extraMigrations: sendMigrations,
				...(seed && { seed }),
			},
		),
		{ store, audit, key } = f.native,
		vault = new CredentialVault(store, audit, key);
	return { f, vault, storage: new SendTicketStorage(store, audit, vault, key, f.clock) };
}
/** The first ledger of a store ends the attempts that it finds under way. */
export function openLedger({ f, vault }: Sends): Ledger {
	return new SendTicketLedger(f.native.store, f.native.audit, vault, f.native.key, f.clock);
}
/** A stored credential of the account; tickets name it. */
export function credential(
	{ f, vault }: Sends,
	accountId: string,
	kind: "slack-token" | "gmail-oauth",
): string {
	const secret = () => `DYTEST-${randomBytes(20).toString("hex")}`,
		accessToken = secret();
	return f.native.store.write((tx) =>
		vault.createInTransaction(
			tx,
			{ ownerKind: "account", ownerId: accountId, kind },
			kind === "slack-token"
				? { kind, accessToken, expiresAt: null }
				: { kind, accessToken, refreshToken: secret(), expiresAt: f.time.wall + 3_600_000 },
		),
	);
}
/** Claims the item and issues its ticket in one write. The ticket can be made to say something wrong. */
export function issueTicket(
	s: Sends,
	item: ApprovedItem,
	kind: "slack-token" | "gmail-oauth" = "slack-token",
	wrong: Partial<SendTicketInsert> = {},
): ClaimedItem {
	const { f, storage } = s,
		credentialReference = credential(s, wrong.accountId ?? item.binding.accountId, kind);
	return f.target.write((tx, scope) => {
		const facts = readSendClaim(
				f.verifier,
				tx,
				scope,
				claimApprovedSend(f.verifier, tx, scope, item.input),
			),
			request = { ...ticketFor(facts, credentialReference, kind), ...wrong };
		return { ...item, request, ticket: storage.insertInTransaction(tx, request) };
	});
}
/** The request that the ticket was issued for. */
export function requestOf({ request, ticket }: ClaimedItem): TicketedRequest {
	const { instanceId, method, url, contentType, headers, body } = request;
	return { ticket, instanceId, method, url, contentType, headers, body };
}
export const gmailReceipt = (): NativeGmailSendReceiptData => ({
	message: {
		kind: "email.message",
		providerId: "DYTEST-provider-message",
		threadId: "DYTEST-provider-thread",
		internalDate: 1_800_000_000_000,
		labelIds: ["SENT"],
		sizeBytes: 321,
	},
	messageIdHeader: "<dytest-sent@example.org>",
	bytesRead: 512,
});
const ways: Readonly<Record<SendAttemptState, readonly SendAttemptState[]>> = {
	ISSUED: [],
	REDEEMED: ["REDEEMED"],
	SENDING: ["REDEEMED", "SENDING"],
	SENT: ["REDEEMED", "SENDING", "SENT"],
	FAILED: ["REDEEMED", "SENDING", "FAILED"],
	UNKNOWN: ["REDEEMED", "SENDING", "UNKNOWN"],
	NEEDS_REAPPROVAL: ["NEEDS_REAPPROVAL"],
	EXPIRED: ["EXPIRED"],
};
/** Moves the attempt on through the storage's own transition. */
export function move(s: Sends, tx: SqlTransaction, id: string, state: SendAttemptState): void {
	const row = s.storage.find(tx, "outbox_id", id);
	if (!row) throw new Error("DYTEST attempt missing");
	s.storage.transition(tx, row, state);
}
/** An approved and claimed item whose attempt has got as far as the given state. */
export async function send(
	s: Sends,
	state: SendAttemptState = "ISSUED",
	kind: "now" | "at" = "now",
): Promise<ClaimedItem> {
	const item = issueTicket(s, await approve(s.f, kind, { channel: "chat" }));
	advance(s, item.id, ...ways[state]);
	return item;
}
export function advance(s: Sends, id: string, ...states: readonly SendAttemptState[]): void {
	for (const state of states) s.f.native.store.write((tx) => move(s, tx, id, state));
}
/** The state right before an attempt can end like this. */
export const beforeEnding = (ending: SendAttemptState): SendAttemptState =>
	ways[ending].at(-2) ?? "ISSUED";
export function settle(s: Sends, id: string): SendSettlement {
	return s.f.target.write((tx, scope) => settleNativeOutboxSend(s.f.target, tx, scope, id));
}
/** Stores the outcome and lets the item follow in the same write. */
export function finish(s: Sends, id: string, state: SendAttemptState): SendSettlement {
	return s.f.target.write((tx, scope) => {
		move(s, tx, id, state);
		return settleNativeOutboxSend(s.f.target, tx, scope, id);
	});
}
export function record({ f }: Sends, id: string): NativeProposalRecord {
	const item = f.target.write((tx) => f.target.get(tx, id));
	if (!item) throw new Error("DYTEST outbox item missing");
	return item;
}
export function draftOf({ f }: Sends, item: ApprovedItem): NativeRevision {
	return f.revisions.current(item.binding);
}
export function attemptRow({ f }: Sends, id: string): StoredAttempt {
	const row = f.native.store.read((db) =>
		db.get<StoredAttempt>("SELECT * FROM main.native_send_attempts WHERE outbox_id=?", [id]),
	);
	if (!row) throw new Error("DYTEST attempt missing");
	return row;
}
/** Puts a stored outbox row back as it once was, with the signature that it had then. */
export function putBack({ f }: Sends, { id, ...columns }: Row): void {
	f.native.store.write((tx) =>
		tx.run(`UPDATE main.outbox SET ${Object.keys(columns).map((name) => `${name}=?`)} WHERE id=?`, [
			...Object.values(columns),
			String(id),
		]),
	);
}
/** Everything that was written to the audit log and the event log after this point. */
export function journal({ f }: Sends): () => { audit: Row[]; events: Row[] } {
	const { store } = f.native,
		last = (table: "audit_events" | "events") =>
			store.read((db) => db.get<{ n: number }>(`SELECT COALESCE(MAX(seq),0) AS n FROM ${table}`))
				?.n ?? 0,
		from = { audit: last("audit_events"), events: last("events") };
	return () =>
		store.read((db) => ({
			audit: db.all<Row>("SELECT action,refs FROM main.audit_events WHERE seq>? ORDER BY seq", [
				from.audit,
			]),
			events: db.all<Row>("SELECT kind,ids FROM main.events WHERE seq>? ORDER BY seq", [
				from.events,
			]),
		}));
}
/** Lets one step of a write fail: a table's change by its name, an audit entry by its action. */
export function failAt({ f }: Sends, step: string): void {
	f.native.store.write((tx) => tx.run("UPDATE main.dytest_settle_faults SET step=?", [step]));
}
/** Rewrites an attempt with a valid signature and audit entry, which only code with the hub's key can do. */
export function resignAttempt({ f }: Sends, id: string, state: SendAttemptState): void {
	f.native.store.write((tx) => {
		const old = tx.get<StoredAttempt>("SELECT * FROM main.native_send_attempts WHERE outbox_id=?", [
			id,
		]);
		if (!old) throw new Error("DYTEST attempt missing");
		f.native.audit.append(tx, {
			id: newId(f.time.wall),
			at: f.time.wall,
			action: `send.${state.toLowerCase()}`,
			actor: { kind: "hub", id: null },
			refs: { attempt: old.id, outbox: old.outbox_id, ticket: old.ticket_id },
		});
		const seq = tx.get<{ audit_seq: number }>("SELECT audit_seq FROM main.audit_meta")?.audit_seq;
		if (!seq) throw new Error("DYTEST audit head missing");
		const { mac: _, body, ...rest } = { ...old, state, audit_seq: seq },
			key = f.native.key.derive("handles");
		try {
			const mac = createHmac("sha256", key)
				.update("draftyak/send-ticket/v1\n")
				.update(canonicalize({ ...rest, bodySha256: sha256Hex(body) }))
				.digest("hex");
			tx.run("UPDATE main.native_send_attempts SET state=?,audit_seq=?,mac=? WHERE outbox_id=?", [
				state,
				seq,
				mac,
				id,
			]);
		} finally {
			key.fill(0);
		}
	});
}
/** Edits the returned draft and proposes it again; nothing of the first proposal is reused. */
export function proposeAgain(s: Sends, item: ApprovedItem): string {
	const { f } = s,
		{ snapshot, dataClass, requiredApprovals, requiredUsers, undoWindowMs } = record(s, item.id),
		{ revision } = draftOf(s, item),
		body = "DYTEST edited draft body",
		next = f.target.appendRevision(f.device.peer, {
			...item.binding,
			expectedRev: revision.rev,
			content: { ...revision.content, body },
			flags: revision.flags,
			author: { kind: "owner", id: native.owner(f.native) },
		}),
		id = newId(f.time.wall);
	f.target.propose(f.device.peer, {
		binding: item.binding,
		expectedRev: next.revision.rev,
		snapshot: {
			...snapshot,
			outbox: id,
			schedule: { kind: "now" },
			body: { ...snapshot.body, text: body },
			source: { ...snapshot.source, rev: next.revision.rev, authors: next.authors },
		},
		dataClass,
		requiredApprovals,
		requiredUsers,
		undoWindowMs,
		expiresAt: f.time.wall + 86_400_000,
	});
	return id;
}
export async function approveItem({ f }: Sends, id: string): Promise<void> {
	const challenge = f.challenges.issue(f.device.peer, {
		kind: "approval.send.v1",
		id,
		flagsAcked: [],
	});
	await f.challenges.accept(f.device.peer, challenge.kind, envelope(f, challenge));
}
