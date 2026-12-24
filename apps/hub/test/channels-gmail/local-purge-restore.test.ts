import { afterEach, beforeEach, expect, it } from "vitest";
import { restrictNativeAccountsForRestoreInTransaction } from "../../src/accounts/records.ts";
import { revokeCredentialsForRestoreInTransaction } from "../../src/credentials/vault.ts";
import { advanceEpochForRestore } from "../../src/identity/devices.ts";
import {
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
import { SendTicketLedger } from "../../src/outbox/tickets.ts";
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

/** Sends a mail with the hub's own approval, claim, ticket and receipt. */
async function send(account: EmailAccount): Promise<string> {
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
	ledger.completeGmailSend(dispatch, gmailReceipt());
	f.target.write((tx, scope) => settleNativeOutboxSend(f.target, tx, scope, id));
	expect(readItem(f, id).state).toBe("SENT");
	return text;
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
		life.store.write(restore);
		// The owner's first device was paired again.
		life.store.write((sql) =>
			sql.run("UPDATE main.device_authority SET bootstrap_done=1 WHERE singleton=1"),
		);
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
