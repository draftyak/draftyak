import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OwnSends } from "../../src/outbox/own-sends.ts";
import type { SendTicketLedger } from "../../src/outbox/tickets.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ClaimedItem, Sends } from "./settle-fixture.ts";

requireLoopbackNetworkGuard();
const [
	{ NativeContacts },
	{ CredentialVault },
	{ EventLog },
	{ CONTENT_NAMESPACES, HUB_NAMESPACES },
	{ createOwnSends },
	{ SendTicketStorage },
	{ closeFixture, fixture },
	{ approve, withFault },
	{ gmailReceipt, issueTicket, openLedger, requestOf },
	{ sendMigrations },
] = await Promise.all([
	import("../../src/contacts/service.ts"),
	import("../../src/credentials/vault.ts"),
	import("../../src/events/log.ts"),
	import("../../src/kernel/namespaces.ts"),
	import("../../src/outbox/own-sends.ts"),
	import("../../src/outbox/ticket-storage.ts"),
	import("../identity/challenges-fixture.ts"),
	import("./claim-fixture.ts"),
	import("./settle-fixture.ts"),
	import("./settle-hub.ts"),
]);

const HOUR = 3_600_000;
let s: Sends;
let ledger: SendTicketLedger;
let own: OwnSends;
beforeEach(async () => {
	const { contacts } = HUB_NAMESPACES;
	const extraMigrations = { ...sendMigrations, ...CONTENT_NAMESPACES, contacts };
	const f = await fixture(undefined, {}, { extraMigrations });
	const { store, audit, key, registry } = f.native;
	const vault = new CredentialVault(store, audit, key);
	s = { f, vault, storage: new SendTicketStorage(store, audit, vault, key, f.clock) };
	ledger = openLedger(s);
	const database = f.accountDatabase;
	own = createOwnSends({
		store,
		attempts: s.storage,
		database,
		events: new EventLog(database, f.clock.wallMs),
		contacts: new NativeContacts(database, f.accounts, registry, f.clock),
		clock: f.clock,
	});
});
afterEach(async () => {
	ledger.destroy();
	s.storage.destroy();
	await closeFixture(s.f);
});

/** A send that Gmail has answered, before anything is recorded about it. */
async function sent(providerId: string): Promise<ClaimedItem> {
	const item = issueTicket(s, await approve(s.f, "now"), "gmail-oauth"),
		{ dispatch } = ledger.beginDispatch(ledger.redeem(requestOf(item))),
		receipt = gmailReceipt();
	ledger.prepareDispatchWrite(dispatch);
	ledger.completeGmailSend(dispatch, {
		...receipt,
		message: { ...receipt.message, providerId },
	});
	return item;
}
const recorded = (): string[] =>
	s.f.native.store
		.read((sql) =>
			sql.all<{ id: string }>("SELECT provider_id AS id FROM content_own_mail ORDER BY proof"),
		)
		.map(({ id }) => id);

describe("the receipts of earlier sends", () => {
	it("are recorded in small steps, the newest first", async () => {
		const names = Array.from({ length: 10 }, (_, index) => `DYTEST-${index}`);
		for (const name of names) await sent(name);
		expect(own.catchUp()).toBe(true);
		expect(recorded()).toEqual(names.slice(-8));
		expect(own.catchUp()).toBe(false);
		expect(recorded()).toEqual(names);
	});

	it("are looked for again after an hour, also when one of them can't be recorded", async () => {
		await sent("DYTEST-one");
		await sent("DYTEST-two");
		withFault(s.f, "INSERT ON content_own_mail WHEN NEW.provider_id='DYTEST-two'", () =>
			expect(own.catchUp()).toBe(false),
		);
		expect(recorded()).toEqual(["DYTEST-one"]);
		expect(own.catchUp()).toBe(false);
		expect(recorded()).toEqual(["DYTEST-one"]);
		s.f.time.mono += HOUR;
		expect(own.catchUp()).toBe(false);
		expect(recorded()).toEqual(["DYTEST-one", "DYTEST-two"]);
	});

	it("never keep the outcome from being stored", async () => {
		const item = await sent("DYTEST-one");
		withFault(s.f, "INSERT ON content_own_mail", () =>
			s.storage.write((tx) => {
				own.record(tx, s.storage.find(tx, "outbox_id", item.id)?.id ?? "");
				own.record(tx, "DYTEST unknown");
			}),
		);
		expect(recorded()).toEqual([]);
		// What the same write stored before it stays.
		expect(
			s.f.native.store.read((sql) => sql.all("SELECT first_kind AS kind FROM known_contacts")),
		).toEqual([{ kind: "verified-send" }]);
	});
});
