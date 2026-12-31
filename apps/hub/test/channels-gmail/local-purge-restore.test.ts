import { afterEach, beforeEach, expect, it } from "vitest";
import { restrictNativeAccountsForRestoreInTransaction } from "../../src/accounts/records.ts";
import { revokeCredentialsForRestoreInTransaction } from "../../src/credentials/vault.ts";
import { advanceEpochForRestore } from "../../src/identity/devices.ts";
import {
	cancelNativeOutboxFromCli,
	expireNativeOutboxPendingForRestoreInTransaction,
	resetNativeOutboxProposalsForRestoreInTransaction,
} from "../../src/outbox/propose.ts";
import {
	NativeApprovalRestore,
	resetNativeApprovalStorageForRestoreInTransaction,
} from "../../src/outbox/restore-approvals.ts";
import { settleNativeOutboxSend } from "../../src/outbox/settle.ts";
import {
	resetSendTicketStorageForRestore,
	SendTicketStorage,
} from "../../src/outbox/ticket-storage.ts";
import { type SendDispatch, SendTicketLedger } from "../../src/outbox/tickets.ts";
import { claimApprovedSend, readSendClaim } from "../../src/outbox/verifier.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import { approveItem, proposeItem, readItem, spendItem } from "../outbox/account-items.ts";
import { gmailReceipt } from "../outbox/settle-fixture.ts";
import { ticketFor } from "../outbox/settle-hub.ts";
import { canary, type EmailAccount } from "./lifecycle-fixture.ts";
import { expectGone, oneStep, type PurgeFixture, purgeFixture } from "./purge-fixture.ts";

let f: PurgeFixture;
let storage: SendTicketStorage;
let ledger: SendTicketLedger;
let approvals: NativeApprovalRestore;
beforeEach(async () => {
	f = await purgeFixture();
	const { life, native, vault, clock } = f;
	storage = new SendTicketStorage(life.store, native.audit, vault, native.key, clock);
	ledger = new SendTicketLedger(life.store, native.audit, vault, native.key, clock);
	approvals = new NativeApprovalRestore(life.store, native.audit, native.key, clock);
});
afterEach(async () => {
	approvals.destroy();
	ledger.destroy();
	storage.destroy();
	await f.close();
});

interface Sending {
	readonly id: string;
	readonly text: string;
	readonly dispatch: SendDispatch;
}
/** A mail on its way to Google, with the hub's own approval, claim and ticket. */
async function begun(account: EmailAccount): Promise<Sending> {
	const text = canary(),
		{ id, notBefore } = await approveItem(f, proposeItem(f, account, { body: text }).id),
		{ generation: accountGeneration } = f.life.ref(account);
	f.life.advance((notBefore ?? 0) - f.time.wall);
	const { request, ticket } = f.target.write((tx, scope) => {
		const stored = tx.get<{ version: number; reference: string }>(
				`SELECT audit_seq AS version,credential_ref AS reference FROM main.outbox
 JOIN main.gmail_credentials USING(account_id) WHERE id=?`,
				[id],
			) as { version: number; reference: string },
			claim = { outboxId: id, version: stored.version, accountGeneration },
			facts = readSendClaim(f.verifier, tx, scope, claimApprovedSend(f.verifier, tx, scope, claim)),
			request = ticketFor(facts, stored.reference, "gmail-oauth");
		return { request, ticket: storage.insertInTransaction(tx, request) };
	});
	const { instanceId, method, url, contentType, headers, body } = request,
		{ dispatch } = ledger.beginDispatch(
			ledger.redeem({ ticket, instanceId, method, url, contentType, headers, body }),
		);
	ledger.prepareDispatchWrite(dispatch);
	return { id, text, dispatch };
}
/** Gives the item the state that its send attempt has reached. */
function settle(id: string): void {
	f.target.write((tx, scope) => settleNativeOutboxSend(f.target, tx, scope, id));
}
async function send(account: EmailAccount): Promise<string> {
	const { id, text, dispatch } = await begun(account);
	ledger.completeGmailSend(dispatch, gmailReceipt());
	settle(id);
	expect(readItem(f, id).state).toBe("SENT");
	return text;
}
/** A mail that got no answer from Google, and that a search of the mailbox didn't find. */
async function lose(account: EmailAccount): Promise<void> {
	const { id, dispatch } = await begun(account);
	ledger.recordOutcome(dispatch, "UNKNOWN");
	settle(id);
	storage.write((tx) => {
		const attempt = storage.find(tx, "outbox_id", id);
		if (!attempt) throw new Error("DYTEST attempt missing");
		storage.transition(tx, attempt, "NEEDS_REAPPROVAL");
	});
	settle(id);
	expect(readItem(f, id)).toMatchObject({ state: "NEEDS_REAPPROVAL", stateReason: "not_found" });
}

/** All that recovery/backup-restore.ts changes in a backup's copy, in its order, but for the PIN. */
function restore(tx: SqlTransaction): void {
	const { life, native } = f;
	advanceEpochForRestore(native.registry, tx);
	restrictNativeAccountsForRestoreInTransaction(life.accounts, tx);
	revokeCredentialsForRestoreInTransaction(f.vault, tx);
	expireNativeOutboxPendingForRestoreInTransaction(f.target, tx);
	resetNativeOutboxProposalsForRestoreInTransaction(f.target, tx);
	resetSendTicketStorageForRestore(storage, tx);
	resetNativeApprovalStorageForRestoreInTransaction(approvals, tx);
	native.audit.verify(tx);
}
/** The hub starts from a backup, and the owner's first device was paired again. */
function restoreHub(): void {
	f.life.store.write(restore);
	f.life.store.write((sql) => {
		sql.run("UPDATE main.device_authority SET bootstrap_done=1 WHERE singleton=1");
		sql.run("UPDATE main.devices SET confirmed_epoch=(SELECT epoch FROM main.device_authority)");
	});
}
const UNDO = new Error("DYTEST undone");
function restorable(): boolean {
	try {
		f.life.store.write((tx) => {
			restore(tx);
			throw UNDO;
		});
	} catch (error) {
		return error === UNDO;
	}
	return false;
}
const sends = (): number => f.life.count("native_send_attempts");

it("can be restored from a backup that was made after any step of a disconnect", async () => {
	const account = await f.signedIn(),
		other = await f.signedIn({ alias: "dytest-other" }),
		texts: string[] = [];
	for (let n = 0; n < 3; n++) texts.push(await send(account));
	await send(other);
	for (const owner of [account, other]) proposeItem(f, owner);
	await approveItem(f, proposeItem(f, account, { kind: "at" }).id);
	for (const state of ["RETRY_WAIT", "SENDING", "UNKNOWN"] as const)
		spendItem(f, await approveItem(f, proposeItem(f, account).id), state);

	const seen: { readonly phase: string; readonly sends: number; readonly accepted: boolean }[] = [];
	for (let { phase } = f.begin(account); ; { phase } = await oneStep(f, account)) {
		seen.push({ phase, sends: sends(), accepted: restorable() });
		if (phase === "done") break;
	}
	expect(seen.filter(({ accepted }) => !accepted)).toEqual([]);
	// The sent mail goes one by one, and the other account keeps its own.
	expect([...new Set(seen.map((state) => state.sends))]).toEqual([4, 3, 2, 1]);
	expect(f.life.count("native_gmail_send_receipts")).toBe(1);
	expectGone(f, account, texts);
}, 60_000);

it.each([
	["revoke", 2, "unconfirmed"],
	["records", 1, "revoked"],
	["compact", 0, "revoked"],
] as const)(
	"finishes in a hub that was restored from a backup made meanwhile (%s, %i sent)",
	async (phase, left, revocation) => {
		const { life, google } = f,
			account = await f.signedIn(),
			texts = [await send(account), await send(account)];
		await approveItem(f, proposeItem(f, account).id);
		f.begin(account);
		while (f.purge().state(account.id)?.phase !== phase || sends() !== left)
			await oneStep(f, account);
		const asked = google.requests.length,
			// The account itself goes before the last phase.
			before = phase === "compact" ? undefined : life.ref(account);
		restoreHub();
		// A restore leaves no account that may send, and no token.
		if (before)
			expect(life.ref(account)).toMatchObject({
				mode: "read_only",
				generation: before.generation + 1,
			});
		expect(await f.run(account)).toMatchObject({
			phase: "done",
			revocation,
			counts: { cancelled: 1, drafts: 3, outbox: 3, credentials: 1 },
		});
		expect(google.requests).toHaveLength(asked);
		expectGone(f, account, texts);
	},
);

it("doesn't call a mail unsent that it only failed to find", async () => {
	const account = await f.signedIn();
	await send(account);
	await lose(account);
	expect(f.purge().preview(account.id)).toMatchObject({
		cancels: [],
		counts: { outbox: 2, unsettled: 1 },
	});
	f.begin(account);
	expect(await f.run(account)).toMatchObject({
		phase: "done",
		counts: { cancelled: 0, outbox: 2, unsettled: 1 },
	});
});

it.each([
	["the disconnect ends", false],
	["the hub has ended before", true],
])("doesn't call a mail from a backup unsent that %s", async (_who, ended) => {
	const { life } = f,
		account = await f.signedIn(),
		propose = (kind?: "at") => proposeItem(f, account, { kind }).id,
		cancelled = propose();
	// The backup knows how these two ended. The hub it came from may have sent the other four.
	await send(account);
	cancelNativeOutboxFromCli(f.target, cancelled);
	propose();
	for (const kind of [undefined, "at"] as const) await approveItem(f, propose(kind));
	await begun(account);
	restoreHub();
	if (ended) await f.purge().withdraw(new AbortController().signal);
	expect(f.purge().preview(account.id)).toMatchObject({
		cancels: [],
		counts: { outbox: 6, unsettled: 4 },
	});

	// This one is the restored hub's own.
	life.change(account, { mode: "full" });
	const waiting = propose();
	expect(f.purge().preview(account.id)).toMatchObject({
		cancels: [{ outboxId: waiting, state: "PENDING_APPROVAL" }],
		counts: { outbox: 7, unsettled: 4 },
	});
	f.begin(account);
	expect(await f.run(account)).toMatchObject({
		phase: "done",
		counts: { cancelled: 1, outbox: 7, unsettled: 4 },
	});
});
