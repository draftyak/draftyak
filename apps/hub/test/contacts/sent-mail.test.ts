import { type ParsedMail, parseMail } from "@draftyak/content";
import type { Account } from "@draftyak/protocol/entities/account";
import { sha256Hex } from "@draftyak/protocol/hash";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NativeContacts, NativeContactsError } from "../../src/contacts/service.ts";
import { newId } from "../../src/kernel/ids.ts";
import { fixture, type NativeApplyFixture } from "../sync/apply-fixture.ts";

const OWNER = "dytest-sync@example.invalid";
const ANN = "Dytest.Ann@example.invalid";
const BEN = "dytest-ben@example.invalid";
const CLEO = "dytest-cleo@example.invalid";
const EVE = "dytest-eve@example.invalid";

let f: NativeApplyFixture;
let contacts: NativeContacts;
const open = (): NativeContacts =>
	new NativeContacts(f.database, f.accounts, f.devices, f.nativeClock);
beforeEach(async () => {
	f = await fixture();
	contacts = open();
});
afterEach(() => f.cleanup());

const message = (headers: Readonly<Record<string, string>>): Buffer =>
	Buffer.from(
		`${Object.entries({
			Date: "Thu, 24 Dec 2026 09:00:00 +0000",
			"Message-ID": "<dytest-sent@example.invalid>",
			Subject: "DYTEST subject",
			...headers,
		})
			.map(([name, value]) => `${name}: ${value}`)
			.join("\r\n")}\r\n\r\nPlease also ask ${EVE}.\r\n`,
	);
const SENT = message({
	From: `"DYTEST Owner" <${OWNER}>`,
	To: '"Ann" <Dytest.Ann@Example.INVALID>',
	Cc: BEN,
	Bcc: CLEO,
	"Reply-To": EVE,
});
/** The parse of a message that the provider showed the hub in the account's Sent folder. */
const parseSent = (raw = SENT, ownerAddresses: readonly string[] = [OWNER]): Promise<ParsedMail> =>
	parseMail(raw, {
		provider: "generic",
		ownerAddresses,
		sentEvidence: { kind: "provider-sent", messageSha256: sha256Hex(raw) },
	});
const record = (mail: ParsedMail, ref = f.ref()): number =>
	f.database.write((scope) => contacts.recordSentMail(scope, ref, mail));
const known = (address: string, accountId = f.account.id): boolean =>
	f.database.write((scope) => contacts.isKnown(scope, accountId, address));
const rows = (accountId = f.account.id) =>
	f.store.read((db) =>
		db.all<Record<string, unknown>>(
			"SELECT * FROM main.known_contacts WHERE account_id=? ORDER BY address_norm",
			[accountId],
		),
	);
const replace = (change: Partial<Account>): number =>
	f.database.write((scope) => {
		const current = f.accounts.get(scope, f.account.userId, f.account.id);
		if (!current) throw new Error("DYTEST account required");
		return f.accounts.replace(
			scope,
			{ ...current.account, ...change } as Account,
			current.generation,
		).generation;
	});
/** The mail adds nobody, and the write that it came with is kept. */
function ignored(mail: ParsedMail): void {
	const marker = f.email();
	const added = f.database.write((scope) => {
		f.accounts.create(scope, marker);
		return contacts.recordSentMail(scope, f.ref(), mail);
	});
	expect(added).toBe(0);
	expect(rows()).toEqual([]);
	expect(
		f.database.write((scope) => f.accounts.get(scope, marker.userId, marker.id)),
	).toBeDefined();
}
/** The caller catches the refusal, and its own write is still not kept. */
function refused(work: (scope: Parameters<NativeContacts["recordSentMail"]>[0]) => unknown): void {
	const marker = f.email();
	let failure: unknown;
	expect(() =>
		f.database.write((scope) => {
			f.accounts.create(scope, marker);
			try {
				work(scope);
			} catch (error) {
				failure = error;
			}
		}),
	).toThrow();
	expect(failure).toBeInstanceOf(NativeContactsError);
	expect(failure).toMatchObject({ code: "CONTACTS_UNAVAILABLE" });
	expect(
		f.database.write((scope) => f.accounts.get(scope, marker.userId, marker.id)),
	).toBeUndefined();
}

describe("contacts from the account's Sent folder", () => {
	it("adds the recipients and nobody else that the message names", async () => {
		const mail = await parseSent();
		expect(mail.direction).toBe("outbound");
		expect(mail.replyTo.map(({ address }) => address)).toEqual([EVE]);
		expect(record(mail)).toBe(3);
		expect([ANN, BEN, CLEO].map((address) => known(address))).toEqual([true, true, true]);
		expect([OWNER, EVE].map((address) => known(address))).toEqual([false, false]);
		const proof = { kind: "provider-sent", ref: sha256Hex(SENT), at: f.clock.wall };
		expect(rows()).toEqual(
			[ANN, BEN, CLEO].map((address) => ({
				account_id: f.account.id,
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

	it("keeps the first proof, moves the newest forward and survives a restart", async () => {
		const first = await parseSent();
		const next = message({ From: OWNER, To: `${BEN}, dytest-new@example.invalid` });
		const second = await parseSent(next);
		expect(record(first)).toBe(3);
		const start = f.clock.wall;
		f.clock.wall += 5_000;
		expect(record(second)).toBe(1);
		const proofs = () =>
			rows().map(({ address_norm, first_ref, first_at, last_ref, last_at }) => [
				address_norm,
				[first_ref, first_at],
				[last_ref, last_at],
			]);
		const older = [sha256Hex(SENT), start];
		const newer = [sha256Hex(next), start + 5_000];
		const expected = [
			[ANN, older, older],
			[BEN, older, newer],
			[CLEO, older, older],
			["dytest-new@example.invalid", newer, newer],
		];
		expect(proofs()).toEqual(expected);
		// With the clock set back, a look at the folder doesn't replace a newer proof.
		f.clock.wall = start + 1_000;
		expect(record(first)).toBe(0);
		expect(proofs()).toEqual([
			[ANN, older, [sha256Hex(SENT), start + 1_000]],
			[BEN, older, newer],
			[CLEO, older, [sha256Hex(SENT), start + 1_000]],
			expected[3],
		]);
		await f.reopen();
		contacts = open();
		expect(known(BEN)).toBe(true);
		expect(known(EVE)).toBe(false);
	});

	it("never learns from received mail, whoever it says it is from", async () => {
		const received = { provider: "generic", ownerAddresses: [OWNER] } as const;
		const forged = message({ From: OWNER, To: EVE, "X-Gmail-Labels": "SENT" });
		const mails = await Promise.all([
			parseMail(message({ From: EVE, To: OWNER, Cc: BEN, "Reply-To": CLEO }), received),
			parseMail(forged, received),
			parseMail(forged, {
				...received,
				sentEvidence: { kind: "provider-sent", messageSha256: sha256Hex(SENT) },
			}),
		]);
		for (const mail of mails) {
			expect(mail.direction).toBe("inbound");
			ignored(mail);
			refused((scope) => contacts.recordSentMail(scope, f.ref({ generation: 2 }), mail));
		}
		expect([EVE, BEN, CLEO].map((address) => known(address))).toEqual([false, false, false]);
	});

	it("takes sent mail only for the mailbox that sent it", async () => {
		const elsewhere = "dytest-elsewhere@example.invalid";
		const foreign = await parseSent(message({ From: elsewhere, To: BEN }), [elsewhere]);
		expect(foreign.direction).toBe("outbound");
		ignored(foreign);
		const other = f.email({ address: elsewhere });
		f.database.write((scope) => f.accounts.create(scope, other));
		const ref = f.ref({ accountId: other.id, pluginInstanceId: other.pluginInstanceId });
		expect(record(foreign, ref)).toBe(1);
		expect(known(BEN, other.id)).toBe(true);
		expect(known(BEN)).toBe(false);
	});

	it("adds nobody from another address of the mailbox and keeps the caller's write", async () => {
		for (const from of [
			"dytest-alias@example.invalid",
			"dytest-sync+work@example.invalid",
			"Dytest-Sync@example.invalid",
		]) {
			const raw = message({ From: from, To: BEN });
			const [one, both] = await Promise.all([parseSent(raw), parseSent(raw, [OWNER, from])]);
			expect([one.direction, both.direction]).toEqual(["inbound", "outbound"]);
			ignored(one);
			ignored(both);
		}
		const mail = await parseSent();
		for (const from of [[], [{ address: OWNER }, { address: OWNER }]]) ignored({ ...mail, from });
	});

	it("refuses proof from any connection but the account's current one", async () => {
		const mail = await parseSent();
		for (const change of [
			{ generation: 0 },
			{ generation: 2 },
			{ pluginInstanceId: newId() },
			{ mode: "read_only" as const },
			{ ownerEpoch: f.ref().ownerEpoch + 1 },
			{ accountId: newId() },
			{ accountId: "not an id" },
			{ extra: true },
		])
			refused((scope) => contacts.recordSentMail(scope, f.ref(change as object), mail));
		const stale = f.ref();
		const generation = replace({ mode: "read_only" });
		refused((scope) => contacts.recordSentMail(scope, stale, mail));
		expect(rows()).toEqual([]);
		expect(record(mail, f.ref({ generation, mode: "read_only" }))).toBe(3);
	});

	it("refuses proof while the connection is lost or the account is being removed", async () => {
		const mail = await parseSent();
		expect(record(mail)).toBe(3);
		const lost = replace({
			status: "credential_lost",
			deletionDeadline: f.clock.wall + 1_000,
		});
		refused((scope) => contacts.recordSentMail(scope, f.ref({ generation: lost }), mail));
		expect(known(BEN)).toBe(true);
		const removing = replace({ status: "disconnecting", deletionDeadline: null });
		refused((scope) => contacts.recordSentMail(scope, f.ref({ generation: removing }), mail));
		expect(() => known(BEN)).toThrow(NativeContactsError);
	});

	it("reads plain parsed data only and never runs code from it", async () => {
		const mail = await parseSent();
		let ran = 0;
		const trap = () => {
			ran++;
			return [];
		};
		const hostile = <T extends object>(value: T): T =>
			new Proxy(value, { get: trap, getOwnPropertyDescriptor: trap as never, ownKeys: trap });
		const getter = (name: string) =>
			Object.defineProperty({ ...mail }, name, { get: trap, enumerable: true });
		const item = { address: BEN };
		for (const value of [
			hostile(mail),
			getter("to"),
			getter("from"),
			getter("direction"),
			getter("rawSha256"),
			{ ...mail, to: hostile([item]) },
			{ ...mail, to: [hostile(item)] },
			{ ...mail, to: [Object.defineProperty({}, "address", { get: trap, enumerable: true })] },
			{ ...mail, to: Object.defineProperty([item], 0, { get: trap, enumerable: true }) },
			{ ...mail, cc: Array.from({ length: 501 }, () => item) },
			{ ...mail, bcc: { 0: item, length: 1 } },
			{ ...mail, bcc: Object.assign([], { 1: item }) },
			{ ...mail, bcc: [null] },
			{ ...mail, bcc: [item, { address: "dytest@localhost" }] },
			{ ...mail, bcc: [item, { address: `Ben <${BEN}>` }] },
			{ ...mail, bcc: [item, { address: { toString: () => BEN } }] },
			{ ...mail, from: [{ address: `Owner <${OWNER}>` }] },
			{ ...mail, rawSha256: sha256Hex(SENT).toUpperCase() },
			{ ...mail, rawSha256: "f".repeat(63) },
			Object.create(mail),
			null,
		])
			refused((scope) => contacts.recordSentMail(scope, f.ref(), value as ParsedMail));
		refused((scope) => contacts.recordSentMail(scope, hostile(f.ref()), mail));
		expect(ran).toBe(0);
		expect(rows()).toEqual([]);
	});
});

describe("contacts of an account that is removed", () => {
	it("goes in batches with the rest of its data and leaves other accounts alone", async () => {
		const many = Array.from({ length: 500 }, (_, index) => `dytest-${index}@example.invalid`);
		const mail = await parseSent(message({ From: OWNER, To: many.join(",\r\n "), Cc: BEN }));
		expect(record(mail)).toBe(501);
		const other = f.email();
		f.database.write((scope) => f.accounts.create(scope, other));
		const otherRef = f.ref({ accountId: other.id, pluginInstanceId: other.pluginInstanceId });
		expect(record(await parseSent(), otherRef)).toBe(3);

		const generation = replace({ status: "disconnecting", deletionDeadline: null });
		const ref = f.ref({ generation });
		const lease = f.lease("retention");
		const first = f.database.write((scope) => f.model.purge(scope, lease, ref));
		expect(first).toMatchObject({ deleted: 500, more: true });
		expect(rows()).toHaveLength(1);
		const { lease: next } = first;
		if (!next) throw new Error("DYTEST purge continuation required");
		expect(f.database.write((scope) => f.model.purge(scope, next, ref))).toEqual({
			deleted: 1,
			more: false,
			lease: null,
		});
		expect(rows()).toEqual([]);
		expect(rows(other.id)).toHaveLength(3);
		expect(known(BEN, other.id)).toBe(true);
	});

	it("keeps every contact when the purge step fails", async () => {
		expect(record(await parseSent())).toBe(3);
		const generation = replace({ status: "disconnecting", deletionDeadline: null });
		const lease = f.lease("retention");
		expect(() =>
			f.database.write((scope) => {
				f.model.purge(scope, lease, f.ref({ generation }));
				expect(f.database.sql(scope).all("SELECT 1 FROM main.known_contacts")).toEqual([]);
				throw new Error("DYTEST crash");
			}),
		).toThrow("DYTEST crash");
		expect(rows()).toHaveLength(3);
	});
});

describe("the stored list", () => {
	it("holds only rows that a proof could have written", async () => {
		expect(record(await parseSent())).toBe(3);
		const stored = rows();
		const ref = sha256Hex(SENT);
		const good = {
			account_id: f.account.id,
			address_norm: EVE,
			first_kind: "provider-sent",
			first_ref: ref,
			first_at: 5,
			last_kind: "verified-send",
			last_ref: newId(),
			last_at: 6,
		};
		const insert = (row: object): void => {
			f.store.write((tx) =>
				tx.run("INSERT INTO main.known_contacts VALUES(?,?,?,?,?,?,?,?)", Object.values(row)),
			);
		};
		for (const change of [
			{ account_id: newId() },
			{ account_id: "short" },
			{ address_norm: "" },
			{ address_norm: "a".repeat(763) },
			{ address_norm: BEN },
			{ first_kind: "received" },
			{ first_ref: newId() },
			{ first_at: -1 },
			{ first_at: 7 },
			{ last_kind: "provider-sent" },
			{ last_kind: "received", last_ref: ref },
			{ last_ref: ref },
			{ last_at: null },
			{ last_at: 2 ** 53 },
		])
			expect(() => insert({ ...good, ...change }), JSON.stringify(change)).toThrow();
		expect(rows()).toEqual(stored);
		insert(good);
		expect(known(EVE)).toBe(true);
	});
});
