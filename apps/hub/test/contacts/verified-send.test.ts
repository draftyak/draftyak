import path from "node:path";
import { classifyEmailNewRecipientFlags } from "@draftyak/content/recipient-flags";
import type { Account } from "@draftyak/protocol/entities/account";
import type { Flag } from "@draftyak/protocol/flags";
import { headersSha256, sha256Hex } from "@draftyak/protocol/hash";
import { contentHash } from "@draftyak/protocol/snapshot";
import { afterEach, describe, expect, it } from "vitest";
import { AccountError } from "../../src/accounts/records.ts";
import { NativeContacts, NativeContactsError } from "../../src/contacts/service.ts";
import { CredentialVault } from "../../src/credentials/vault.ts";
import { newId } from "../../src/kernel/ids.ts";
import { type SendAttemptState, SendTicketStorage } from "../../src/outbox/ticket-storage.ts";
import { readStamp } from "../../src/store/read-stamp.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import {
	type CandidateOptions,
	type Fixture,
	type ProposalCandidate,
	fixture as proposalFixture,
} from "../outbox/propose-fixture.ts";

const source = path.resolve(import.meta.dirname, "../../src");
const RECIPIENTS = {
	to: ["Dytest.Ann@example.invalid"],
	cc: ["dytest-ben@example.invalid", "Dytest.Ann@example.invalid"],
	bcc: ["dytest-cleo@example.invalid"],
};
const PEOPLE = ["Dytest.Ann@example.invalid", RECIPIENTS.cc[0], RECIPIENTS.bcc[0]] as string[];
const STEPS = {
	ISSUED: [],
	REDEEMED: ["REDEEMED"],
	SENDING: ["REDEEMED", "SENDING"],
	SENT: ["REDEEMED", "SENDING", "SENT"],
	FAILED: ["REDEEMED", "SENDING", "FAILED"],
	UNKNOWN: ["REDEEMED", "SENDING", "UNKNOWN"],
	NEEDS_REAPPROVAL: ["NEEDS_REAPPROVAL"],
	EXPIRED: ["EXPIRED"],
} as const satisfies Record<SendAttemptState, readonly SendAttemptState[]>;
const UNSENT = (Object.keys(STEPS) as SendAttemptState[]).filter((state) => state !== "SENT");

const opened: { readonly f: Fixture; readonly attempts: SendTicketStorage }[] = [];
afterEach(async () => {
	for (const { f, attempts } of opened.splice(0)) {
		attempts.destroy();
		await f.close();
	}
});

async function setup() {
	const f = await proposalFixture({
		extraMigrations: {
			credentials: path.join(source, "credentials/migrations"),
			tickets: path.join(source, "outbox/migrations"),
			contacts: path.join(source, "contacts/migrations"),
		},
	});
	const { store, audit, key, registry } = f.native;
	const vault = new CredentialVault(store, audit, key);
	const attempts = new SendTicketStorage(store, audit, vault, key, f.clock);
	opened.push({ f, attempts });
	const contacts = new NativeContacts(f.accountDatabase, f.accounts, registry, f.clock);
	/** The stored attempt that an executor leaves for this item, moved to one state. */
	const attempt = (
		{ id, account, input: { snapshot } }: ProposalCandidate,
		state: SendAttemptState = "SENT",
		approved = contentHash(snapshot),
	): void => {
		const kind = snapshot.kind === "email" ? "gmail-oauth" : "slack-token";
		const accessToken = "DYTEST-access-token";
		const headers = [["content-type", "application/json"]] as const;
		const body = Buffer.from("DYTEST rendered request");
		store.write((tx) => {
			const credentialReference = vault.createInTransaction(
				tx,
				{ ownerKind: "account", ownerId: account.id, kind },
				kind === "gmail-oauth"
					? {
							kind,
							accessToken,
							refreshToken: "DYTEST-refresh-token",
							expiresAt: f.time.wall + 60_000,
						}
					: { kind, accessToken, expiresAt: null },
			);
			attempts.insertInTransaction(tx, {
				accountId: account.id,
				credentialReference,
				credentialGeneration: 1,
				credentialKind: kind,
				epoch: snapshot.epoch,
				contentHash: approved,
				flagsHash: sha256Hex("DYTEST flags"),
				notBefore: null,
				deliverBy: f.time.wall + 120_000,
				outboxId: id,
				instanceId: newId(),
				method: "POST",
				url:
					kind === "gmail-oauth"
						? "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart"
						: "https://slack.com/api/chat.postMessage",
				contentType: headers[0][1],
				headers,
				body,
				approvedHeadersSha256: headersSha256(headers),
				approvedBodySha256: sha256Hex(body),
			});
			for (const next of STEPS[state]) {
				const row = attempts.find(tx, "outbox_id", id);
				if (!row) throw new Error("DYTEST attempt required");
				attempts.transition(tx, row, next);
			}
		});
	};
	const sent = (options: CandidateOptions = { recipients: RECIPIENTS }): ProposalCandidate => {
		const item = f.proposal(options);
		attempt(item);
		return item;
	};
	const record = (outboxId: string): number =>
		store.write((tx) => contacts.recordVerifiedSend(tx, attempts, outboxId));
	const state = (outboxId: string): SendAttemptState | undefined =>
		attempts.read((tx) => attempts.find(tx, "outbox_id", outboxId)?.state);
	const known = (accountId: string, address: string): boolean =>
		f.accountDatabase.write((scope) => contacts.isKnown(scope, accountId, address));
	const knownOf = (accountId: string, addresses: readonly string[]) =>
		store.write((tx) => contacts.knownInTransaction(tx, accountId, addresses));
	const rows = () =>
		store.read((db) =>
			db.all<Record<string, unknown>>(
				"SELECT * FROM main.known_contacts ORDER BY account_id,address_norm",
			),
		);
	/** The new-recipient flags of an item, computed the way that a flag provider does. */
	const newRecipients = ({ account, input }: ProposalCandidate): (string | undefined)[] => {
		if (input.snapshot.kind !== "email") throw new Error("DYTEST email required");
		const { to, cc, bcc } = input.snapshot.email;
		const result = classifyEmailNewRecipientFlags(
			account.id,
			{ channel: "email", to: [...to], cc: [...cc], bcc: [...bcc] },
			knownOf(account.id, [...to, ...cc, ...bcc]),
		);
		if (result.status === "refused") throw new Error(result.code);
		return result.flags.map((flag: Flag) => {
			expect(flag).toMatchObject({ code: "NEW_RECIPIENT", severity: "ack" });
			return flag.detail;
		});
	};
	/** A restored hub that its owner has set up again. */
	const resetAuthority = (): void =>
		store.write((tx) => {
			tx.run("UPDATE main.device_authority SET epoch=epoch+1,bootstrap_done=0 WHERE singleton=1");
			tx.run("UPDATE main.device_authority SET bootstrap_done=1 WHERE singleton=1");
		});
	return {
		f,
		store,
		contacts,
		attempts,
		attempt,
		sent,
		record,
		state,
		known,
		knownOf,
		rows,
		newRecipients,
		resetAuthority,
	};
}
const refused = (work: () => unknown): void => {
	let failure: unknown;
	try {
		work();
	} catch (error) {
		failure = error;
	}
	expect(failure).toBeInstanceOf(NativeContactsError);
	expect(failure).toMatchObject({
		code: "CONTACTS_UNAVAILABLE",
		message: "Known contacts unavailable",
	});
	expect((failure as Error).cause).toBeUndefined();
};

describe("contacts from the hub's own verified sends", () => {
	it("clears the new-recipient flags of a verified send, for its own account only", async () => {
		const t = await setup();
		const item = t.sent();
		const other = t.f.proposal({ recipients: RECIPIENTS });
		expect(t.newRecipients(item)).toEqual(PEOPLE);
		expect(t.record(item.id)).toBe(3);
		expect(t.newRecipients(item)).toEqual([]);
		expect(t.newRecipients(other)).toEqual(PEOPLE);
		expect(t.known(item.account.id, "dytest-owner@example.invalid")).toBe(false);
		const proof = { kind: "verified-send", ref: item.id, at: t.f.time.wall };
		expect(t.rows()).toEqual(
			[...PEOPLE].sort().map((address) => ({
				account_id: item.account.id,
				address_norm: address,
				first_kind: proof.kind,
				first_ref: proof.ref,
				first_at: proof.at,
				last_kind: proof.kind,
				last_ref: proof.ref,
				last_at: proof.at,
			})),
		);
	});

	it("folds only the domain, so another spelling or a look-alike stays new", async () => {
		const t = await setup();
		const item = t.sent();
		t.record(item.id);
		for (const address of ["Dytest.Ann@example.invalid", "Dytest.Ann@EXAMPLE.Invalid"])
			expect(t.known(item.account.id, address), address).toBe(true);
		for (const address of [
			"dytest.ann@example.invalid",
			"Dytest.Ann+x@example.invalid",
			"DytestAnn@example.invalid",
			"Dytest.Ann@examp1e.invalid",
			"Dytest.Ann@example.invalid.example",
			"Dytest.Ann@ex\u0430mple.invalid",
			"Dytest.\u0410nn@example.invalid",
		])
			expect(t.known(item.account.id, address), address).toBe(false);
		for (const address of [
			"",
			"Dytest.Ann",
			"Dytest.Ann@",
			"@example.invalid",
			"Ann <Dytest.Ann@example.invalid>",
			"Dytest.Ann@example.invalid, dytest-ben@example.invalid",
			" Dytest.Ann@example.invalid",
			"Dytest.Ann@example.invalid\n",
			"Dytest.Ann@example.invalid\0",
			"Dytest.\u200bAnn@example.invalid",
			`${"a".repeat(250)}@example.invalid`,
			undefined,
			{ toString: () => "Dytest.Ann@example.invalid" },
			["Dytest.Ann@example.invalid"],
		])
			refused(() => t.known(item.account.id, address as string));
	});

	it("finds the known ones of a whole list, each once and normalized", async () => {
		const t = await setup();
		const item = t.sent();
		t.record(item.id);
		const [ann, ben] = PEOPLE as [string, string];
		const list = ["dytest-new@example.invalid", ben, "Dytest.Ann@EXAMPLE.Invalid", ann];
		expect(t.knownOf(item.account.id, list)).toEqual(
			[ben, ann].map((text) => ({
				accountId: item.account.id,
				addressNorm: { untrusted: true, text },
				known: true,
			})),
		);
		expect(t.knownOf(item.account.id, [])).toEqual([]);
		for (const wrong of [
			[ann, "Dytest.Ann"],
			[ann, undefined],
			Array.from({ length: 501 }, () => ann),
			Object.assign([], { 1: ann }),
			new Proxy([ann], {}),
			{ 0: ann, length: 1 },
			ann,
			null,
		])
			refused(() => t.knownOf(item.account.id, wrong as string[]));
	});

	it("adds nobody from an attempt in any other state", async () => {
		const t = await setup();
		for (const state of UNSENT) {
			const item = t.f.proposal({ recipients: RECIPIENTS });
			t.attempt(item, state);
			expect(t.state(item.id)).toBe(state);
			refused(() => t.record(item.id));
			expect(t.newRecipients(item), state).toEqual(PEOPLE);
		}
		expect(UNSENT).toHaveLength(7);
		expect(t.rows()).toEqual([]);
	});

	it("adds nobody without the item's own authentic attempt", async () => {
		const t = await setup();
		const item = t.f.proposal({ recipients: RECIPIENTS });
		refused(() => t.record(item.id));
		refused(() => t.record(newId()));
		refused(() => t.record("not an id"));
		t.attempt(item, "UNKNOWN");
		t.store.write((tx) => tx.run("UPDATE main.native_send_attempts SET state='SENT'"));
		refused(() => t.record(item.id));
		expect(t.rows()).toEqual([]);
	});

	it("refuses a stored item that no longer holds the approved content", async () => {
		const t = await setup();
		for (const [label, change] of [
			[
				"another recipient",
				"json_replace(payload,'$.snapshot.email.to[0]','dytest-eve@example.invalid')",
			],
			[
				"an added recipient",
				"json_insert(payload,'$.snapshot.email.cc[2]','dytest-eve@example.invalid')",
			],
			[
				"another account",
				"json_replace(payload,'$.snapshot.account','00000000000000000000000009')",
			],
			["another epoch", "json_replace(payload,'$.snapshot.epoch',7)"],
			[
				"another item's content",
				"(SELECT other.payload FROM main.outbox AS other WHERE other.id<>outbox.id LIMIT 1)",
			],
			["no snapshot", "json_remove(payload,'$.snapshot')"],
			["broken data", "'{'"],
		] as const) {
			t.f.proposal({ recipients: { to: ["dytest-eve@example.invalid"] } });
			const item = t.sent();
			const { changes } = t.store.write((tx) =>
				tx.run(`UPDATE main.outbox SET payload=${change} WHERE id=?`, [item.id]),
			);
			expect(changes, label).toBe(1);
			refused(() => t.record(item.id));
		}
		expect(t.rows()).toEqual([]);
	});

	it("refuses an attempt that was approved for other content", async () => {
		const t = await setup();
		const item = t.f.proposal({ recipients: RECIPIENTS });
		t.attempt(item, "SENT", sha256Hex("DYTEST other content"));
		refused(() => t.record(item.id));
		expect(t.rows()).toEqual([]);
	});

	it("refuses an attempt of another account, item or epoch than its approved content", async () => {
		const t = await setup();
		const propose = () => t.f.proposal({ recipients: RECIPIENTS });
		const other = propose();

		const foreign = propose();
		t.attempt({ ...foreign, account: other.account });
		refused(() => t.record(foreign.id));

		const copied = propose();
		t.store.write((tx) =>
			tx.run(
				"UPDATE main.outbox SET payload=(SELECT payload FROM main.outbox WHERE id=?) WHERE id=?",
				[other.id, copied.id],
			),
		);
		t.attempt({ ...other, id: copied.id });
		refused(() => t.record(copied.id));

		const older = propose();
		const { snapshot } = older.input;
		t.resetAuthority();
		t.attempt(
			{ ...older, input: { ...older.input, snapshot: { ...snapshot, epoch: snapshot.epoch + 1 } } },
			"SENT",
			contentHash(snapshot),
		);
		refused(() => t.record(older.id));
		expect(t.rows()).toEqual([]);
	});

	it("counts a send from an earlier connection, as the account keeps its address", async () => {
		const t = await setup();
		const lost = { status: "credential_lost", deletionDeadline: t.f.time.wall + 1_000 } as const;
		for (const changes of [
			[lost, { status: "active", deletionDeadline: null }],
			[{ mode: "read_only" }],
			[lost],
		] as const) {
			const item = t.sent();
			for (const change of changes)
				t.f.replaceAccount(item.account.id, (value) => ({ ...value, ...change }));
			expect(t.f.readAccount(item.account.id)?.generation).toBe(1 + changes.length);
			expect(t.record(item.id)).toBe(3);
			expect(t.newRecipients(item)).toEqual([]);
			expect(() =>
				t.f.replaceAccount(
					item.account.id,
					(value) => ({ ...value, address: "dytest-other@example.invalid" }) as Account,
				),
			).toThrow(AccountError);
		}
	});

	it("keeps contacts across an authority reset, but takes no older proof after it", async () => {
		const t = await setup();
		const item = t.sent();
		const late = t.sent({ recipients: { to: ["dytest-late@example.invalid"] } });
		t.record(item.id);
		const before = t.rows();
		t.resetAuthority();
		refused(() => t.record(late.id));
		refused(() => t.record(item.id));
		expect(t.rows()).toEqual(before);
		expect(t.newRecipients(item)).toEqual([]);
		expect(t.known(late.account.id, "dytest-late@example.invalid")).toBe(false);
	});

	it("adds nobody from a chat send and holds no contacts for its account", async () => {
		const t = await setup();
		const item = t.sent({ channel: "chat" });
		expect(t.record(item.id)).toBe(0);
		expect(t.rows()).toEqual([]);
		refused(() => t.known(item.account.id, "dytest-ben@example.invalid"));
		refused(() =>
			t.store.read((db) =>
				t.contacts.recordVerifiedSend(db as SqlTransaction, t.attempts, item.id),
			),
		);
	});

	it("answers only for the owner's accounts whose data stays", async () => {
		const t = await setup();
		const item = t.sent();
		t.record(item.id);
		const foreign = t.f.candidate({ account: (value) => ({ ...value, userId: newId() }) });
		refused(() => t.known(foreign.account.id, PEOPLE[0] as string));
		refused(() => t.known(newId(), PEOPLE[0] as string));
		refused(() => t.known("not an id", PEOPLE[0] as string));
		const late = t.sent({ recipients: { to: ["dytest-late@example.invalid"] } });
		for (const { account } of [item, late])
			t.f.replaceAccount(account.id, (value) => ({ ...value, status: "disconnecting" }));
		refused(() => t.known(item.account.id, PEOPLE[0] as string));
		refused(() => t.record(late.id));
		expect(t.rows()).toHaveLength(3);
	});

	it("adds the contacts with the caller's write or not at all, and only once", async () => {
		const t = await setup();
		const item = t.sent();
		let ended: SqlTransaction | undefined;
		expect(() =>
			t.store.write((tx) => {
				ended = tx;
				expect(t.contacts.recordVerifiedSend(tx, t.attempts, item.id)).toBe(3);
				expect(t.contacts.knownInTransaction(tx, item.account.id, PEOPLE)).toHaveLength(3);
				throw new Error("DYTEST crash");
			}),
		).toThrow("DYTEST crash");
		expect(t.rows()).toEqual([]);
		refused(() => t.contacts.recordVerifiedSend(ended as SqlTransaction, t.attempts, item.id));
		refused(() => t.contacts.knownInTransaction(ended as SqlTransaction, item.account.id, PEOPLE));
		expect(t.record(item.id)).toBe(3);
		const stored = t.rows();
		t.f.time.wall += 5_000;
		expect(t.record(item.id)).toBe(0);
		expect(t.rows()).toEqual(stored);
	});

	it("joins the write that stores the outcome, which a caught refusal doesn't undo", async () => {
		const t = await setup();
		const [item, removed] = [RECIPIENTS, RECIPIENTS].map((recipients) => {
			const next = t.f.proposal({ recipients });
			t.attempt(next, "SENDING");
			return next;
		}) as [ProposalCandidate, ProposalCandidate];
		const finish = ({ id }: ProposalCandidate): unknown =>
			t.store.write((tx) => {
				const row = t.attempts.find(tx, "outbox_id", id);
				if (!row) throw new Error("DYTEST attempt required");
				t.attempts.transition(tx, row, "SENT");
				try {
					return t.contacts.recordVerifiedSend(tx, t.attempts, id);
				} catch (error) {
					return error;
				}
			});
		t.f.replaceAccount(removed.account.id, (value) => ({ ...value, status: "disconnecting" }));
		expect(finish(item)).toBe(3);
		expect(finish(removed)).toBeInstanceOf(NativeContactsError);
		expect([item, removed].map(({ id }) => t.state(id))).toEqual(["SENT", "SENT"]);
		expect(t.rows().map(({ account_id }) => account_id)).toEqual(PEOPLE.map(() => item.account.id));
	});

	it("answers inside a proposal's own flag check", async () => {
		const t = await setup();
		const item = t.sent();
		t.record(item.id);
		const answers: number[][] = [];
		const { providers } = t.f;
		if (!providers) throw new Error("DYTEST providers required");
		const target = t.f.replaceTarget({
			facts: providers.facts,
			flags: (tx, binding, current) => {
				answers.push(
					[item.account.id, binding.accountId].map(
						(accountId) => t.contacts.knownInTransaction(tx, accountId, PEOPLE).length,
					),
				);
				return current.revision.flags;
			},
		});
		const next = t.f.candidate({ recipients: RECIPIENTS });
		expect(target.propose(t.f.device.peer, next.input).state).toBe("PENDING_APPROVAL");
		expect(answers.length).toBeGreaterThan(0);
		expect(answers).toEqual(answers.map(() => [3, 0]));
	});

	it("writes nothing, so the grant of an approving device outlives the flag check", async () => {
		const t = await setup();
		const item = t.sent();
		t.record(item.id);
		const { authorizer } = t.f.native;
		t.f.target.write((tx) => {
			const grant = authorizer.requirePeerDevice(tx, t.f.device.peer, "approve");
			const before = readStamp(tx);
			const { length } = t.contacts.knownInTransaction(tx, item.account.id, PEOPLE);
			expect.soft(length).toBe(3);
			expect.soft(before).toBeDefined();
			expect.soft(readStamp(tx)).toEqual(before);
			authorizer.assertCurrentGrant(tx, grant);
		});
	});
});
