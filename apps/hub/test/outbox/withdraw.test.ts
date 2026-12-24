import { createHmac } from "node:crypto";
import path from "node:path";
import type { Account } from "@draftyak/protocol/entities/account";
import type { DraftContent } from "@draftyak/protocol/entities/draft";
import type { OutboxState } from "@draftyak/protocol/entities/outbox";
import type { Flag } from "@draftyak/protocol/flags";
import { type HeaderList, headersSha256, sha256Hex } from "@draftyak/protocol/hash";
import { canonicalize } from "@draftyak/protocol/jcs";
import { fromBase64Url } from "@draftyak/protocol/scalars";
import { signStatement } from "@draftyak/protocol/sign";
import { parseStatement } from "@draftyak/protocol/statements";
import { afterEach, describe, expect, it } from "vitest";
import { CredentialVault } from "../../src/credentials/vault.ts";
import { NativeDraftFreeze } from "../../src/drafts/freeze.ts";
import type { DraftBinding, NativeRevision } from "../../src/drafts/revisions.ts";
import type { WorkScope } from "../../src/jobs/database.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { NativeGmailSendReceiptData } from "../../src/outbox/gmail-receipt.ts";
import {
	type NativeOutboxAccountWithdrawal,
	type NativeProposalProviders,
	type NativeProposalRecord,
	withdrawNativeOutboxAccountInTransaction,
} from "../../src/outbox/propose.ts";
import { type SendSettlement, settleNativeOutboxAttempt } from "../../src/outbox/settle.ts";
import { type SendAttemptState, SendTicketStorage } from "../../src/outbox/ticket-storage.ts";
import { advanceTo, claimPort, claimRequest } from "../m4-scheduling/scheduling-fixture.ts";
import { native } from "./propose-fixture.ts";
import { type ExpiryFixture, expiryFixture } from "./scheduler-expiry-fixture.ts";

const FROM = "dytest-owner@example.invalid";
const FOOTER = "DYTEST native footer";
const CONTENT: DraftContent = {
	channel: "email",
	to: ["dytest-recipient@example.invalid"],
	cc: [],
	bcc: [],
	subject: "DYTEST subject",
	body: "DYTEST draft body",
	attachments: [],
};
// Facts for any draft, so that one account can hold many items.
const providers: NativeProposalProviders = {
	facts: (_tx, binding) => ({
		kind: "email",
		accountId: binding.accountId,
		conversationId: binding.conversationId,
		dataClass: "gmail.content",
		footer: FOOTER,
		email: { from: FROM, references: [] },
		inboundWatermark: null,
	}),
	flags: (_tx, _binding, current) => current.revision.flags,
};
const source = (folder: string): string => path.resolve(import.meta.dirname, "../../src", folder);
const closers: (() => unknown)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});
async function fixture(): Promise<ExpiryFixture> {
	const f = await expiryFixture({
		providers,
		extraMigrations: {
			credentials: source("credentials/migrations"),
			tickets: source("outbox/migrations"),
		},
	});
	closers.push(() => f.close());
	return f;
}
function mailbox(f: ExpiryFixture): Account {
	return f.base.seedAccount({
		channel: "email",
		id: newId(f.base.time.wall),
		userId: native.owner(f.base.native),
		alias: newId().toLowerCase(),
		mode: "full",
		status: "active",
		deletionDeadline: null,
		historyLimitDays: 30,
		disclosureVersion: 1,
		createdAt: f.base.time.wall,
		pluginInstanceId: newId(f.base.time.wall),
		address: FROM,
	}).account;
}
/** The account's stored state after this change. The rest of it stays. */
const change = (f: ExpiryFixture, account: Account, values: Partial<Account>): void => {
	f.base.replaceAccount(account.id, (value) => ({ ...value, ...values }) as Account);
};
const loseCredential = (f: ExpiryFixture, account: Account): void =>
	change(f, account, {
		status: "credential_lost",
		deletionDeadline: f.base.time.wall + 30 * 86_400_000,
	});
function read(f: ExpiryFixture, outboxId: string): NativeProposalRecord {
	const value = f.read(outboxId);
	if (!value) throw new Error("DYTEST outbox item missing");
	return value;
}
function draft(f: ExpiryFixture, account: Account, flags: readonly Flag[]): NativeRevision {
	return f.base.native.store.write((tx) =>
		f.revisions.createInTransaction(tx, {
			draftId: newId(f.base.time.wall),
			accountId: account.id,
			conversationId: null,
			channel: "email",
			content: CONTENT,
			flags,
			author: { kind: "owner", id: account.userId },
		}),
	);
}
function proposeDraft(
	f: ExpiryFixture,
	account: Account,
	current: NativeRevision,
	kind: "now" | "at",
): NativeProposalRecord {
	const { base } = f,
		wall = base.time.wall,
		binding: DraftBinding = {
			draftId: current.draft.id,
			accountId: account.id,
			conversationId: null,
			channel: "email",
		},
		{ content } = current.revision,
		notBefore = Math.ceil((wall + 120_000) / 60_000) * 60_000,
		outbox = newId(wall);
	if (content.channel !== "email") throw new Error("DYTEST mail draft required");
	f.target.propose(base.device.peer, {
		binding,
		expectedRev: current.revision.rev,
		snapshot: {
			v: 1,
			kind: "email",
			hub: base.native.identity.hid,
			epoch: base.native.store.read((db) => base.native.registry.state(db).epoch),
			outbox,
			account: account.id,
			conversation: null,
			body: { text: content.body, footer: FOOTER },
			attachments: [],
			email: {
				from: FROM,
				to: content.to,
				cc: [],
				bcc: [],
				subject: content.subject,
				references: [],
			},
			schedule:
				kind === "now"
					? { kind }
					: {
							kind,
							notBefore,
							zone: "UTC",
							localWallTime: `${new Date(notBefore).toISOString().slice(0, 16)}+00:00`,
							latenessSec: 900,
							holdIfNewInbound: true,
						},
			source: { draft: binding.draftId, rev: current.revision.rev, authors: current.authors },
		},
		dataClass: "gmail.content",
		requiredApprovals: 1,
		requiredUsers: [account.userId],
		undoWindowMs: 10_000,
		expiresAt: wall + 86_400_000,
	});
	return read(f, outbox);
}
const propose = (
	f: ExpiryFixture,
	account: Account,
	kind: "now" | "at" = "now",
	flags: readonly Flag[] = [],
): NativeProposalRecord => proposeDraft(f, account, draft(f, account, flags), kind);
const challenge = (f: ExpiryFixture, outboxId: string) =>
	f.challenges.issue(f.base.device.peer, {
		kind: "approval.send.v1",
		id: outboxId,
		flagsAcked: [],
	});
async function accept(
	f: ExpiryFixture,
	{ kind, statement }: ReturnType<typeof challenge>,
): Promise<void> {
	const { device } = f.base,
		bytes = fromBase64Url(statement),
		parsed = bytes && parseStatement(kind, bytes);
	if (!parsed) throw new Error("DYTEST statement missing");
	await f.challenges.accept(device.peer, kind, {
		statement,
		signature: signStatement(kind, parsed, device.privateKey),
		pin: native.PIN,
	});
}
async function approve(f: ExpiryFixture, outboxId: string): Promise<NativeProposalRecord> {
	await accept(f, challenge(f, outboxId));
	return read(f, outboxId);
}
const approved = (f: ExpiryFixture, account: Account, kind: "now" | "at" = "now") =>
	approve(f, propose(f, account, kind).id);
/** The row that a claim leaves behind: a spent draft lock and its own state. */
function spend(
	f: ExpiryFixture,
	item: NativeProposalRecord,
	state: "SENDING" | "RETRY_WAIT" | "UNKNOWN",
): NativeProposalRecord {
	const freeze = new NativeDraftFreeze(f.revisions),
		secret = f.base.native.key.derive("outbox");
	f.base.native.store.write((tx) => {
		freeze.consumeInTransaction(tx, freeze.proofInTransaction(tx, item.binding, item.id));
		const row = tx.get<Record<string, string | number>>(
			"SELECT id,user_id,account_id,draft_id,state,schedule_kind,payload,audit_seq FROM main.outbox WHERE id=?",
			[item.id],
		);
		const signed = { ...row, state, payload: canonicalize({ ...item, state }) };
		tx.run("UPDATE main.outbox SET state=?,payload=?,mac=? WHERE id=?", [
			state,
			signed.payload,
			createHmac("sha256", secret)
				.update("draftyak/outbox-proposal/v1\n")
				.update(canonicalize(signed))
				.digest("hex"),
			item.id,
		]);
	});
	secret.fill(0);
	return read(f, item.id);
}
function ledger(f: ExpiryFixture): { vault: CredentialVault; storage: SendTicketStorage } {
	const { native: hub, clock } = f.base,
		vault = new CredentialVault(hub.store, hub.audit, hub.key),
		storage = new SendTicketStorage(hub.store, hub.audit, vault, hub.key, clock);
	closers.push(() => {
		storage.destroy();
		vault.destroy();
	});
	return { vault, storage };
}
/** Runs one attempt for each item through the real ledger's storage, up to the last of its states. */
function attempts(f: ExpiryFixture, account: Account, { vault, storage } = ledger(f)) {
	const { native: hub, time } = f.base,
		reference = hub.store.write((tx) =>
			vault.createInTransaction(
				tx,
				{ ownerKind: "account", ownerId: account.id, kind: "gmail-oauth" },
				{
					kind: "gmail-oauth",
					accessToken: "DYTEST-not-a-token",
					refreshToken: "DYTEST-not-a-token",
					expiresAt: time.wall + 3_600_000,
				},
			),
		),
		contentType = 'multipart/related; boundary="DYTEST-boundary"',
		headers: HeaderList = [["content-type", contentType]],
		body = Buffer.from("DYTEST rendered message");
	return (item: NativeProposalRecord, ...states: SendAttemptState[]): void =>
		hub.store.write((tx) => {
			storage.insertInTransaction(tx, {
				accountId: account.id,
				credentialReference: reference,
				credentialGeneration: 1,
				credentialKind: "gmail-oauth",
				epoch: item.snapshot.epoch,
				contentHash: item.contentHash,
				flagsHash: item.flagsHash,
				notBefore: null,
				deliverBy: time.wall + 120_000,
				outboxId: item.id,
				instanceId: newId(time.wall),
				method: "POST",
				url: "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart",
				contentType,
				headers,
				body,
				approvedHeadersSha256: headersSha256(headers),
				approvedBodySha256: sha256Hex(body),
			});
			for (const state of states) {
				const row = storage.find(tx, "outbox_id", item.id);
				if (!row) throw new Error("DYTEST attempt missing");
				storage.transition(tx, row, state);
			}
		});
}
const withdraw = (
	f: ExpiryFixture,
	account: Account,
	afterId: string | null = null,
): NativeOutboxAccountWithdrawal =>
	f.base.accountDatabase.write((scope) =>
		withdrawNativeOutboxAccountInTransaction(
			f.target,
			f.base.accountDatabase.sql(scope),
			account.id,
			afterId,
		),
	);
const stored = (f: ExpiryFixture): unknown =>
	f.base.native.store.read((db) =>
		[
			"accounts",
			"outbox",
			"native_drafts",
			"native_draft_locks",
			"native_send_attempts",
			"audit_events",
			"events",
		].map((table) => db.all(`SELECT * FROM main.${table} ORDER BY rowid`)),
	);
const actions = (f: ExpiryFixture, outboxId: string): unknown =>
	f.base.native.store.read((db) =>
		db
			.all<{ action: string }>("SELECT action FROM main.audit_events WHERE refs=? ORDER BY seq", [
				canonicalize({ outbox: outboxId }),
			])
			.map((row) => row.action),
	);
/** Why the item's approvals can't be used any more; null for one that still can. */
const lapsed = (f: ExpiryFixture, outboxId: string): unknown =>
	f.base.native.store.read((db) =>
		db
			.all<{ reason: string | null }>(
				"SELECT void_reason AS reason FROM main.approvals WHERE outbox_id=?",
				[outboxId],
			)
			.map((row) => row.reason),
	);
const current = (f: ExpiryFixture, item: NativeProposalRecord): NativeRevision =>
	f.base.native.store.write((tx) => f.revisions.currentInTransaction(tx, item.binding));
const receipt = (providerId: string): NativeGmailSendReceiptData => ({
	message: {
		kind: "email.message",
		providerId,
		threadId: "DYTEST-thread",
		internalDate: 1_800_000_000_000,
		labelIds: ["SENT"],
		sizeBytes: 321,
	},
	messageIdHeader: "DYTEST Message-ID value",
	bytesRead: 512,
});
const ids = (items: readonly NativeProposalRecord[]): string[] =>
	items.map((item) => item.id).sort();
const denied = expect.objectContaining({ code: "POLICY_DENIED" });

it("asks for a new approval of everything unsent once the credential is lost", async () => {
	const f = await fixture(),
		account = mailbox(f),
		other = mailbox(f);
	const waiting = propose(f, account),
		now = await approved(f, account),
		later = await approved(f, account, "at"),
		retrying = spend(f, await approved(f, account), "RETRY_WAIT"),
		sending = spend(f, await approved(f, account), "SENDING"),
		unknown = spend(f, await approved(f, account), "UNKNOWN"),
		foreign = await approved(f, other),
		ended = [waiting, now, later, retrying];
	loseCredential(f, account);
	f.base.time.wall += 1_000;
	expect(withdraw(f, account)).toEqual({ withdrawn: ids(ended), afterId: null });
	for (const item of ended) {
		expect(read(f, item.id)).toEqual({
			...item,
			state: "NEEDS_REAPPROVAL",
			stateReason: "credential_lost",
			updatedAt: f.base.time.wall,
		});
		expect(actions(f, item.id)).toEqual([
			"outbox.proposed",
			...(item === waiting ? [] : ["outbox.approved"]),
			"outbox.voided",
		]);
		expect(lapsed(f, item.id)).toEqual(item === waiting ? [] : ["credential_lost"]);
		expect(current(f, item)).toMatchObject({ lockId: null, draft: { state: "open" } });
		expect(() => challenge(f, item.id)).toThrow();
	}
	for (const item of [sending, unknown, foreign]) {
		expect(read(f, item.id)).toEqual(item);
		expect(lapsed(f, item.id)).toEqual([null]);
		expect(current(f, item).lockId).toBe(item.lockId);
	}
	expect(
		f.base.native.store.read((db) =>
			db.all(
				"SELECT ids,data_class AS dataClass FROM main.events WHERE kind='outbox.changed' ORDER BY seq DESC LIMIT 4",
			),
		),
	).toEqual(
		ids(ended)
			.reverse()
			.map((id) => ({ ids: JSON.stringify([id]), dataClass: "gmail.content" })),
	);
	const settled = stored(f);
	expect(withdraw(f, account)).toEqual({ withdrawn: [], afterId: null });
	expect(stored(f)).toEqual(settled);

	// After reconnecting, the drafts can be proposed and approved again.
	change(f, account, { status: "active", deletionDeadline: null });
	for (const item of [later, retrying]) {
		const again = await approve(f, proposeDraft(f, account, current(f, item), "now").id);
		expect(again).toMatchObject({ draftId: item.draftId, rev: item.rev, state: "APPROVED" });
	}
	f.base.native.store.read((db) => f.base.native.audit.verify(db));
});

it.each<[string, (f: ExpiryFixture, account: Account) => void]>([
	["a disconnecting account", (f, account) => change(f, account, { status: "disconnecting" })],
	["an account that turned read-only", (f, account) => change(f, account, { mode: "read_only" })],
	[
		"a read-only account without its credential",
		(f, account) => {
			change(f, account, { mode: "read_only" });
			loseCredential(f, account);
		},
	],
])("cancels everything unsent of %s", async (_name, restrict) => {
	const f = await fixture(),
		account = mailbox(f);
	const waiting = propose(f, account),
		now = await approved(f, account),
		later = await approved(f, account, "at"),
		retrying = spend(f, await approved(f, account), "RETRY_WAIT"),
		sending = spend(f, await approved(f, account), "SENDING"),
		unknown = spend(f, await approved(f, account), "UNKNOWN"),
		ended = [waiting, now, later, retrying];
	restrict(f, account);
	expect(withdraw(f, account)).toEqual({ withdrawn: ids(ended), afterId: null });
	for (const item of ended) {
		expect(read(f, item.id)).toMatchObject({ state: "CANCELLED", stateReason: null });
		expect(actions(f, item.id)).toEqual([
			"outbox.proposed",
			...(item === waiting ? [] : ["outbox.approved"]),
			"outbox.cancelled",
		]);
		expect(lapsed(f, item.id)).toEqual(item === waiting ? [] : ["policy"]);
		expect(current(f, item)).toMatchObject({ lockId: null, draft: { state: "open" } });
	}
	// Something may have left already: only the evidence of the attempt can end these.
	for (const item of [sending, unknown]) {
		expect(read(f, item.id)).toEqual(item);
		expect(current(f, item).lockId).toBe(item.lockId);
	}
	f.base.native.store.read((db) => f.base.native.audit.verify(db));
});

it("takes no approval of a review that was open when the sign-in was lost", async () => {
	const f = await fixture(),
		account = mailbox(f),
		item = propose(f, account),
		shown = challenge(f, item.id);
	loseCredential(f, account);
	expect(withdraw(f, account).withdrawn).toEqual([item.id]);
	change(f, account, { status: "active", deletionDeadline: null });
	await expect(accept(f, shown)).rejects.toThrow();
	expect(read(f, item.id)).toMatchObject({
		state: "NEEDS_REAPPROVAL",
		stateReason: "credential_lost",
	});
	expect(lapsed(f, item.id)).toEqual([]);
});

it("goes by the send attempt when an item's own state says that it is still unsent", async () => {
	const f = await fixture(),
		account = mailbox(f),
		attempt = attempts(f, account),
		run = async (
			state: "APPROVED" | "RETRY_WAIT",
			...outcomes: (readonly SendAttemptState[])[]
		): Promise<NativeProposalRecord[]> => {
			const items: NativeProposalRecord[] = [];
			for (const states of outcomes) {
				const ready = await approved(f, account),
					item = state === "APPROVED" ? ready : spend(f, ready, state);
				attempt(item, ...states);
				items.push(item);
			}
			return items;
		},
		left = [
			...(await run("APPROVED", [], ["REDEEMED"], ["REDEEMED", "SENDING"])),
			...(await run(
				"RETRY_WAIT",
				["REDEEMED", "SENDING"],
				["REDEEMED", "SENDING", "SENT"],
				["REDEEMED", "SENDING", "UNKNOWN"],
			)),
		],
		ended = [
			...(await run("APPROVED", ["EXPIRED"], ["NEEDS_REAPPROVAL"])),
			...(await run(
				"RETRY_WAIT",
				["REDEEMED", "SENDING", "FAILED"],
				["REDEEMED", "NEEDS_REAPPROVAL"],
			)),
		];
	change(f, account, { status: "disconnecting" });
	expect(withdraw(f, account)).toEqual({ withdrawn: ids(ended), afterId: null });
	for (const item of ended) expect(read(f, item.id).state).toBe("CANCELLED");
	for (const item of left) {
		expect(read(f, item.id)).toEqual(item);
		expect(current(f, item).lockId).toBe(item.lockId);
	}
});

it.each<[string, (f: ExpiryFixture, account: Account) => void]>([
	["is disconnected", (f, account) => change(f, account, { status: "disconnecting" })],
	["loses its sign-in", loseCredential],
])(
	"lets a later proof end the sends that were on their way when their account %s",
	async (_name, restrict) => {
		const f = await fixture(),
			account = mailbox(f),
			{ storage, vault } = ledger(f),
			attempt = attempts(f, account, { storage, vault }),
			sending = spend(f, await approved(f, account), "SENDING"),
			proven = spend(f, await approved(f, account), "UNKNOWN"),
			absent = spend(f, await approved(f, account), "UNKNOWN"),
			end = (item: NativeProposalRecord, providerId?: string): SendSettlement =>
				f.base.native.store.write((tx) => {
					const row = storage.find(tx, "outbox_id", item.id) ?? expect.unreachable();
					if (providerId === undefined) storage.transition(tx, row, "NEEDS_REAPPROVAL");
					else storage.completeGmailSendInTransaction(tx, row, receipt(providerId));
					return settleNativeOutboxAttempt(f.target, tx, row.id);
				}),
			nothing = { withdrawn: [], afterId: null };
		attempt(sending, "REDEEMED", "SENDING");
		for (const item of [proven, absent]) attempt(item, "REDEEMED", "SENDING", "UNKNOWN");
		restrict(f, account);
		expect(withdraw(f, account)).toEqual(nothing);
		for (const item of [sending, proven]) {
			expect(end(item, `DYTEST-sent-${item.id}`)).toMatchObject({ state: "SENT", changed: true });
			expect(current(f, item).draft.state).toBe("sent");
		}
		expect(end(absent)).toMatchObject({
			state: "NEEDS_REAPPROVAL",
			stateReason: "not_found",
			changed: true,
		});
		expect(current(f, absent)).toMatchObject({ lockId: null, draft: { state: "open" } });
		const settled = stored(f);
		expect(withdraw(f, account)).toEqual(nothing);
		expect(stored(f)).toEqual(settled);
		f.base.native.store.read((db) => f.base.native.audit.verify(db));
	},
);

it("ends an item whose claim is still being prepared, but not one that was claimed", async () => {
	const f = await fixture(),
		account = mailbox(f),
		claimed = await approved(f, account, "at"),
		preparing = await approved(f, account, "at"),
		{ signal } = new AbortController();
	advanceTo(f, Number(claimed.notBefore) + 1_000);
	await expect(claimPort(f).claim(claimRequest(f, claimed.id), signal)).resolves.toMatchObject({
		kind: "claimed",
	});
	let finish = (): void => {};
	const provider = new Promise<void>((resolve) => {
			finish = resolve;
		}),
		claim = claimPort(f, { read: () => provider }).claim(claimRequest(f, preparing.id), signal);
	change(f, account, { status: "disconnecting" });
	expect(withdraw(f, account)).toEqual({ withdrawn: [preparing.id], afterId: null });
	const settled = stored(f);
	finish();
	await expect(claim).resolves.toEqual({ kind: "refused", reason: "state" });
	expect(stored(f)).toEqual(settled);
	expect(read(f, claimed.id).state).toBe("SENDING");
	expect(current(f, claimed).lockId).toBe(claimed.lockId);
});

it("leaves an account that may still send, or that isn't there, alone", async () => {
	const f = await fixture(),
		account = mailbox(f);
	await approved(f, account);
	const refused = (accountId: string, afterId: string | null = null): void => {
		const before = stored(f);
		expect(() => withdraw(f, { ...account, id: accountId }, afterId)).toThrow(
			afterId === null ? denied : expect.objectContaining({ code: "PROPOSAL_STALE" }),
		);
		expect(stored(f)).toEqual(before);
	};
	refused(account.id);
	refused(newId());
	change(f, account, { status: "paused" });
	refused(account.id);
	change(f, account, { status: "disconnecting" });
	refused(account.id, "not-an-id");
	expect(withdraw(f, account).withdrawn).toHaveLength(1);
});

it("undoes the caller's whole write when it refuses, also when the caller catches that", async () => {
	const f = await fixture(),
		account = mailbox(f),
		item = await approved(f, account),
		before = stored(f),
		{ accountDatabase: database, accounts } = f.base,
		stages: string[] = [];
	expect(() =>
		database.write((scope) => {
			const { account: value, generation } =
				accounts.get(scope, account.userId, account.id) ?? expect.unreachable();
			accounts.replace(scope, { ...value, alias: "dytest-renamed" }, generation);
			try {
				withdrawNativeOutboxAccountInTransaction(f.target, database.sql(scope), account.id);
			} catch (error) {
				expect(error).toEqual(denied);
				stages.push("caught");
			}
		}),
	).toThrow();
	expect(stages).toEqual(["caught"]);
	expect(stored(f)).toEqual(before);
	expect(read(f, item.id)).toEqual(item);
});

it("takes only the hub's own outbox and a write that another module opened", async () => {
	const f = await fixture(),
		account = mailbox(f);
	await approved(f, account);
	change(f, account, { status: "disconnecting" });
	const before = stored(f),
		{ target } = f,
		{ accountDatabase: database } = f.base,
		ended = database.write((scope) => {
			const tx = database.sql(scope);
			for (const hostile of [{}, null, new Proxy(target, {}), Object.create(target)])
				expect(() => withdrawNativeOutboxAccountInTransaction(hostile, tx, account.id)).toThrow();
			return tx;
		});
	expect(() => withdrawNativeOutboxAccountInTransaction(target, ended, account.id)).toThrow();
	target.write((tx) => {
		expect(() => withdrawNativeOutboxAccountInTransaction(target, tx, account.id)).toThrow();
	});
	expect(stored(f)).toEqual(before);
	expect(withdraw(f, account).withdrawn).toHaveLength(1);
	target.destroy();
	expect(() => withdraw(f, account)).toThrow();
});

describe("a long list", () => {
	it("ends in bounded steps", async () => {
		const f = await fixture(),
			account = mailbox(f),
			sorted = ids(Array.from({ length: 35 }, () => propose(f, account)));
		change(f, account, { status: "disconnecting" });
		const first = withdraw(f, account);
		expect(first).toEqual({ withdrawn: sorted.slice(0, 32), afterId: sorted[31] });
		expect(read(f, sorted[32] as string).state).toBe("PENDING_APPROVAL");
		expect(withdraw(f, account, first.afterId)).toEqual({
			withdrawn: sorted.slice(32),
			afterId: null,
		});
		expect(
			f.base.native.store.read((db) =>
				db.all("SELECT state,count(*) AS n FROM main.outbox GROUP BY state"),
			),
		).toEqual([{ state: "CANCELLED", n: 35 }]);
	});

	it.each<[string, OutboxState, (f: ExpiryFixture, scope: WorkScope, account: Account) => void]>([
		[
			"disconnects the account",
			"CANCELLED",
			({ base: { accounts } }, scope, { userId, id }) => {
				const found = accounts.get(scope, userId, id) ?? expect.unreachable();
				accounts.replace(scope, { ...found.account, status: "disconnecting" }, found.generation);
			},
		],
		[
			"records its lost sign-in",
			"NEEDS_REAPPROVAL",
			({ base: { accounts, time } }, scope, { userId, id }) =>
				void accounts.loseCredentials(scope, userId, id, time.wall + 30 * 86_400_000),
		],
	])("ends as a whole in the write that %s, or not at all", async (_name, state, restrict) => {
		const f = await fixture(),
			account = mailbox(f),
			first = Array.from({ length: 32 }, () => propose(f, account)),
			{ store, audit } = f.base.native;
		// The ids of these come later, so all of them are in the second step.
		f.base.time.wall += 1_000;
		const now = await approved(f, account),
			later = await approved(f, account, "at"),
			retrying = spend(f, await approved(f, account), "RETRY_WAIT"),
			sending = spend(f, await approved(f, account), "SENDING"),
			ended = [...first, now, later, retrying],
			sign = (mac: string): string =>
				store.write((tx) => {
					const old = tx.get<{ mac: string }>("SELECT mac FROM main.outbox WHERE id=?", [later.id]);
					tx.run("UPDATE main.outbox SET mac=? WHERE id=?", [mac, later.id]);
					return old?.mac ?? expect.unreachable();
				}),
			endAll = (): string[] =>
				f.base.accountDatabase.write((scope) => {
					restrict(f, scope, account);
					const withdrawn: string[] = [],
						tx = f.base.accountDatabase.sql(scope);
					let after: string | null = null;
					do {
						const step = withdrawNativeOutboxAccountInTransaction(f.target, tx, account.id, after);
						withdrawn.push(...step.withdrawn);
						after = step.afterId;
					} while (after !== null);
					return withdrawn;
				});
		const mac = sign("0".repeat(64)),
			before = stored(f);
		expect(endAll).toThrow();
		expect(stored(f)).toEqual(before);
		sign(mac);
		expect(endAll()).toEqual(ids(ended));
		for (const item of ended) expect(read(f, item.id).state).toBe(state);
		for (const item of [now, later]) expect(lapsed(f, item.id)).not.toContain(null);
		expect(read(f, sending.id)).toEqual(sending);
		expect(current(f, sending).lockId).toBe(sending.lockId);
		store.read((db) => audit.verify(db));
	});

	it("goes on past a step in which nothing can be withdrawn", async () => {
		const f = await fixture(),
			account = mailbox(f),
			attempt = attempts(f, account),
			items = Array.from({ length: 33 }, () => propose(f, account)).toSorted((a, b) =>
				a.id < b.id ? -1 : 1,
			);
		for (const item of items.slice(0, 32)) attempt(item);
		change(f, account, { status: "disconnecting" });
		const first = withdraw(f, account);
		expect(first).toEqual({ withdrawn: [], afterId: items[31]?.id });
		expect(withdraw(f, account, first.afterId)).toEqual({
			withdrawn: [items[32]?.id],
			afterId: null,
		});
	});
});

it("takes the whole step back when one item or its history was altered", async () => {
	const f = await fixture(),
		account = mailbox(f),
		items = ids([await approved(f, account), await approved(f, account)]);
	change(f, account, { status: "disconnecting" });
	const last = items[1] as string,
		{ store } = f.base.native;
	store.write((tx) => tx.run("UPDATE main.outbox SET state='SCHEDULED' WHERE id=?", [last]));
	const altered = stored(f);
	expect(() => withdraw(f, account)).toThrow();
	expect(stored(f)).toEqual(altered);
	store.write((tx) => tx.run("UPDATE main.outbox SET state='APPROVED' WHERE id=?", [last]));
	expect(withdraw(f, account).withdrawn).toEqual(items);
});

/** What a device can read in one answer. */
const LIMIT = 1_048_576;
/** The bytes of an item's review in the longest state and with the longest reason. */
const longestReview = (record: NativeProposalRecord): number =>
	Buffer.byteLength(
		canonicalize({
			id: record.id,
			snapshot: record.snapshot,
			contentHash: record.contentHash,
			flags: record.flags,
			flagsHash: record.flagsHash,
			state: "NEEDS_REAPPROVAL",
			stateReason: "plugin_quarantined",
			requiredUsers: record.requiredUsers,
			expiresAt: record.expiresAt,
		}),
	);
/** Flags that make a review which has none exactly this much longer. */
function flagsOf(bytes: number): Flag[] {
	const flag = (detail: string) =>
			({ code: "TOOL_CONTEXT_USED", severity: "info", detail }) as const,
		// Each has a number and all but the last one a comma. The characters of three bytes are there
		// because a draft limits the characters of its flags too.
		frame = canonicalize(flag("0000")).length + 1,
		count = Math.ceil((bytes + 1) / (frame + 2900)),
		text = bytes + 1 - count * frame;
	return Array.from({ length: count }, (_, index) => {
		const size = Math.floor((text + index) / count),
			wide = Math.floor(size / 3);
		return flag(`${index}`.padStart(4, "0") + "€".repeat(wide) + "a".repeat(size - wide * 3));
	});
}
it("also ends an item whose review is as large as a device can read", async () => {
	const f = await fixture(),
		account = mailbox(f),
		small = propose(f, account),
		room = LIMIT - longestReview(small),
		large = propose(f, account, "now", flagsOf(room)),
		ready = await approve(f, propose(f, account, "now", flagsOf(room)).id);
	expect(longestReview(large)).toBe(LIMIT);
	expect(() => propose(f, account, "now", flagsOf(room + 1))).toThrow(
		expect.objectContaining({ code: "PROPOSAL_STALE" }),
	);
	loseCredential(f, account);
	expect(withdraw(f, account).withdrawn).toEqual(ids([small, large, ready]));
});
