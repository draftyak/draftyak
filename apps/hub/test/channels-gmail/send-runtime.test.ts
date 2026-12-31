import { afterEach, describe, expect, it, vi } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type {
	ConnectedMailbox,
	RuntimeHub as Hub,
	MailboxOptions,
} from "./send-runtime-fixture.ts";

requireLoopbackNetworkGuard();
const { MasterKey } = await import("../../src/kernel/master-key.ts");
// Before the hub's modules load, as they keep the method that they find.
const derive = vi.spyOn(MasterKey.prototype, "derive");
const { DESKTOP_CLIENT, HOUR, inMinutes, isExchange, isSend, MINUTE, RuntimeHub, SECOND } =
	await import("./send-runtime-fixture.ts");
const { GmailReadBudget, sharedGmailReadBudget } = await import(
	"../../src/channels/gmail/sync-budget.ts"
);
const { NativeAccounts } = await import("../../src/accounts/records.ts");
const { GmailBodies } = await import("../../src/channels/gmail/body.ts");
const { advanceGmailSyncState } = await import("../../src/channels/gmail/cursor.ts");
const { openGmailSendChannel } = await import("../../src/channels/gmail/send-runtime.ts");
const { gmailSyncServices } = await import("../../src/channels/gmail/sync-binding.ts");
const { NativeMailIngestor } = await import("../../src/content/ingest.ts");
const { EventLog } = await import("../../src/events/log.ts");
const { WorkDatabase } = await import("../../src/jobs/database.ts");
const { JobQueue } = await import("../../src/jobs/queue.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { NativeMetadataStore } = await import("../../src/sync/apply.ts");
const { NativeParsedStore } = await import("../../src/sync/parsed.ts");
const { NativeRawStore } = await import("../../src/sync/raw-store.ts");

const PERSONAL = "dytest-owner@gmail.com";
const WORK = "dytest-owner@work.example";
const GRANT_ENDED = { status: 400, body: { error: "invalid_grant" } };

let hub: Hub;
async function open(...mailboxes: readonly MailboxOptions[]): Promise<readonly ConnectedMailbox[]> {
	hub = await RuntimeHub.open(...mailboxes);
	return hub.mailboxes;
}
const only = ([mailbox]: readonly ConnectedMailbox[]): ConnectedMailbox =>
	mailbox ?? expect.unreachable("no mailbox");
/** As the restore of a backup leaves every token. */
function revokeToken({ account }: ConnectedMailbox): void {
	const { store, vault } = hub.run.parts,
		owner = { ownerKind: "account", ownerId: account.id, kind: "gmail-oauth" } as const;
	store.write((tx) => {
		const { reference } = vault.describeBindingInTransaction(tx, owner);
		vault.invalidateInTransaction(tx, reference, owner, "revoke");
	});
}
/** The worker's hourly look for texts that the mailbox no longer needs. This one was just read. */
function clearTexts({ account, messageId }: ConnectedMailbox, generation: number): void {
	const { clock, run } = hub,
		{ audit, store } = run.parts,
		{ registry: devices } = run.native,
		database = new WorkDatabase(store),
		now = () => clock.wall,
		events = new EventLog(database, now),
		accounts = new NativeAccounts(database, events, audit, now),
		jobs = new JobQueue(database, events, clock),
		metadata = new NativeMetadataStore(database, accounts, devices, jobs, events, clock),
		raw = new NativeRawStore(database, accounts, devices, clock),
		parsed = new NativeParsedStore(database, accounts, devices, jobs, metadata, raw),
		channel = { sync: vi.fn(), body: vi.fn() },
		parts = { database, accounts, devices, jobs, metadata, clock, channel },
		ingestor = new NativeMailIngestor(database, parsed),
		bodies = new GmailBodies({ services: gmailSyncServices(parts), raw, parsed, ingestor }),
		{ id: accountId, mode, pluginInstanceId } = account,
		ownerEpoch = devices.currentState().epoch;
	store.write((tx) =>
		tx.run(
			`INSERT INTO main.gmail_bodies(message_id,account_id,generation,raw_ref,fetched_at,accessed_at)
 SELECT m.id,m.account_id,m.generation,o.id,?,? FROM main.content_messages m
 JOIN main.rawcontent_objects o ON o.account_id=m.account_id WHERE m.id=?`,
			[clock.wall, clock.wall, messageId],
		),
	);
	while (bodies.evict({ accountId, generation, pluginInstanceId, ownerEpoch, mode }));
}
afterEach(async () => {
	await hub.close();
});

describe("an approved reply of the running hub", () => {
	it("goes out from each mailbox with a token of that mailbox's own client", async () => {
		const mailboxes = await open(
			{ address: PERSONAL },
			{ address: WORK, client: { clientId: "DYTEST-second", clientSecret: "DYTEST-other" } },
			{ address: "third@work.example", client: { clientId: "DYTEST-public", clientSecret: null } },
		);
		await hub.start();
		const items = [];
		for (const mailbox of mailboxes) items.push(await hub.approve(mailbox));
		await hub.pass(MINUTE);
		for (const [index, item] of items.entries()) {
			const { gmail, threadId, address } = mailboxes[index] as ConnectedMailbox;
			expect(hub.state(item)).toEqual({ state: "SENT", reason: null });
			expect(gmail.message("sent_1").threadId).toBe(threadId);
			expect(hub.google.sends(address)).toHaveLength(1);
		}
		const exchanges = hub.google.requests
			.filter(isExchange)
			.map(({ address, body }) => ({ address, form: new URLSearchParams(body.toString()) }))
			.map(({ address, form }) => [address, form.get("client_id"), form.get("client_secret")]);
		expect(exchanges.toSorted()).toEqual(
			[
				[PERSONAL, DESKTOP_CLIENT.clientId, DESKTOP_CLIENT.clientSecret],
				[WORK, "DYTEST-second", "DYTEST-other"],
				["third@work.example", "DYTEST-public", null],
			].toSorted(),
		);
		expect(hub.run.errors).toEqual([]);
	});

	it("is held as long as its account can't send, and the owner is told why", async () => {
		const [able, unsigned, restored, reading, ended, leaving] = (await open(
			{ address: WORK },
			{ address: "unsigned@work.example", noTokens: true },
			{ address: "restored@work.example" },
			{ address: "reading@work.example" },
			{ address: "ended@work.example" },
			{ address: "leaving@work.example" },
		)) as [
			ConnectedMailbox,
			ConnectedMailbox,
			ConnectedMailbox,
			ConnectedMailbox,
			ConnectedMailbox,
			ConnectedMailbox,
		];
		hub.google.fate = (request) =>
			isExchange(request) && request.address === ended.address ? GRANT_ENDED : undefined;
		await hub.start();
		revokeToken(restored);
		const schedule = inMinutes(2),
			approve = (mailbox: ConnectedMailbox) => hub.approve(mailbox, schedule),
			sent = await approve(able),
			held = [await approve(unsigned), await approve(restored)],
			lost = await approve(ended),
			left = await approve(leaving),
			refused = await approve(reading);
		hub.change(reading, { mode: "read_only" });
		hub.change(leaving, { status: "disconnecting" });
		await hub.passUntil(schedule.notBefore + MINUTE);

		expect(hub.state(sent)).toEqual({ state: "SENT", reason: null });
		for (const item of held) {
			expect(hub.state(item)).toEqual({ state: "SCHEDULED", reason: null });
			expect(hub.hold(item)).toBe("account");
		}
		// Google's refusal ends the approval, and a new sign-in doesn't bring it back.
		expect(hub.state(lost)).toEqual({ state: "NEEDS_REAPPROVAL", reason: "credential_lost" });
		// The scheduler leaves out an account that is being disconnected, so it lists no hold.
		expect(hub.state(left)).toEqual({ state: "SCHEDULED", reason: null });
		expect(hub.hold(left)).toBeUndefined();
		expect(hub.state(refused)).toEqual({ state: "CANCELLED", reason: null });
		expect(hub.google.sends().map(({ address }) => address)).toEqual([able.address]);
	});

	it("goes out after a new sign-in when it was approved without one", async () => {
		const mailbox = only(await open({ address: WORK }));
		await hub.start();
		revokeToken(mailbox);
		const item = await hub.approve(mailbox);
		await hub.pass(MINUTE);
		expect(hub.state(item)).toEqual({ state: "APPROVED", reason: null });
		expect(hub.hold(item)).toBe("account");
		expect(hub.google.sends()).toEqual([]);

		hub.signIn(mailbox);
		await hub.pass(MINUTE);
		expect(hub.state(item)).toEqual({ state: "SENT", reason: null });
		expect(hub.google.sends()).toHaveLength(1);
	});

	it("goes out after a new sign-in, which keeps the mail that it answers", async () => {
		const mailbox = only(await open({ address: WORK }));
		await hub.start();
		const schedule = inMinutes(2),
			item = await hub.approve(mailbox, schedule),
			generation = hub.change(mailbox, {});
		hub.signIn(mailbox);
		clearTexts(mailbox, generation);
		await hub.passUntil(schedule.notBefore + MINUTE);
		expect(hub.state(item)).toEqual({ state: "SENT", reason: null });
		expect(hub.google.sends()).toHaveLength(1);
	});
});

describe("an exchange of a token that fails for a while", () => {
	it.each([
		["the computer has no network", undefined],
		["its answer is lost", "lose"],
		["a proxy answers in its place", { status: 503, body: "DYTEST" }],
	] as const)("only delays the reply when %s", async (_name, fate) => {
		const mailbox = only(await open({ address: WORK }));
		await hub.start();
		hub.google.isOffline = fate === undefined;
		hub.google.fate = (request) => (isExchange(request) ? fate : undefined);
		const item = await hub.approve(mailbox);
		await hub.pass(MINUTE);
		expect(hub.state(item)).toEqual({ state: "APPROVED", reason: null });
		expect(hub.google.sends()).toEqual([]);

		hub.google.isOffline = false;
		hub.google.fate = () => undefined;
		// The pause between two exchanges has grown to less than a minute by now.
		await hub.pass(2 * MINUTE);
		expect(hub.state(item)).toEqual({ state: "SENT", reason: null });
		expect(hub.google.sends()).toHaveLength(1);
	});
});

describe("the day's count of a mailbox", () => {
	/** Mail in the hub's own store, as a pass over the mailbox leaves it. */
	function store(
		{ account }: ConnectedMailbox,
		count: number,
		{ labelIds = ["SENT"], generation = 1, ageMs = HOUR, storedAt = hub.clock.wall } = {},
	): void {
		const conversationId = newId();
		hub.run.parts.store.write((tx) => {
			tx.run(
				"INSERT INTO main.content_conversations(id,user_id,account_id,generation,provider_id) VALUES(?,?,?,?,?)",
				[conversationId, account.userId, account.id, generation, conversationId],
			);
			for (let left = count; left > 0; left--) {
				const id = newId(storedAt);
				tx.run(
					"INSERT INTO main.content_messages(id,user_id,account_id,generation,provider_id,conversation_id,internal_date,label_json) VALUES(?,?,?,?,?,?,?,?)",
					[
						id,
						account.userId,
						account.id,
						generation,
						id,
						conversationId,
						hub.clock.wall - ageMs,
						JSON.stringify(labelIds),
					],
				);
			}
		});
	}
	function finishListing({ account }: ConnectedMailbox, generation = 1): void {
		const { id: accountId, userId } = account;
		hub.run.parts.store.write((tx) =>
			advanceGmailSyncState(
				tx,
				{ accountId, userId, generation },
				{ historyId: "1000", rescanned: true, now: hub.clock.wall },
			),
		);
	}
	const advice = ({ account }: ConnectedMailbox) =>
		hub.run.channel.advise(account.id, hub.clock.wall + HOUR);
	const NOTHING = { schedule: true, warnings: [] };
	const near = (expected: number, limit: number) => ({
		schedule: true,
		warnings: [{ kind: "daily_limit", expected, limit, complete: true }],
	});

	it("takes the sent mail of the last 24 hours, once the mailbox has been listed", async () => {
		const [personal, work] = (await open({ address: PERSONAL }, { address: WORK })) as [
			ConnectedMailbox,
			ConnectedMailbox,
		];
		await hub.start();
		for (const mailbox of [personal, work]) store(mailbox, 450);
		store(personal, 10, { ageMs: 25 * HOUR });
		store(personal, 10, { labelIds: ["INBOX"] });
		store(personal, 10, { labelIds: ["SENT", "SCHEDULED"] });
		expect(advice(personal)).toEqual(NOTHING);
		finishListing(personal);
		finishListing(work);
		expect(advice(personal)).toEqual(near(450, 500));
		expect(advice(work)).toEqual(NOTHING);
		store(work, 1_150);
		expect(advice(work)).toEqual(near(1_600, 2_000));

		// The account is connected again: its mail counts once the new connection has read the changes.
		hub.change(personal, { status: "paused" });
		const generation = hub.change(personal, { status: "active" });
		store(personal, 5);
		expect(advice(personal)).toEqual(NOTHING);
		finishListing(personal, generation);
		expect(advice(personal)).toEqual(near(455, 500));
	});

	it("is left open when the hub has stored more mail than it can count", async () => {
		const mailbox = only(await open({ address: PERSONAL }));
		await hub.start();
		store(mailbox, 450);
		finishListing(mailbox);
		store(mailbox, 9_549, { labelIds: ["INBOX"] });
		expect(advice(mailbox)).toEqual(near(450, 500));
		// What was stored before the day began needn't be read.
		store(mailbox, 1_000, { labelIds: ["INBOX"], storedAt: hub.clock.wall - 26 * HOUR });
		expect(advice(mailbox)).toEqual(near(450, 500));
		store(mailbox, 1);
		expect(advice(mailbox)).toEqual(NOTHING);
	});

	it("stops a send at the limit, but not while it is unknown", async () => {
		const mailbox = only(await open({ address: PERSONAL }));
		await hub.start();
		store(mailbox, 500);
		const first = await hub.approve(mailbox);
		await hub.pass(MINUTE);
		expect(hub.state(first)).toEqual({ state: "SENT", reason: null });
		finishListing(mailbox);
		const second = await hub.approve(mailbox);
		await hub.pass(MINUTE);
		expect(hub.state(second)).toEqual({ state: "NEEDS_REAPPROVAL", reason: "policy" });
		expect(hub.google.sends()).toHaveLength(1);
	});
});

describe("what the running hub's Gmail sending shares", () => {
	it("is the send path's vault and the session's one budget for reading", async () => {
		const mailbox = only(await open({ address: PERSONAL }));
		const purposes: unknown[] = [];
		await hub.start((parts) => {
			const before = derive.mock.calls.length,
				channel = openGmailSendChannel(parts);
			purposes.push(...derive.mock.calls.slice(before).map(([purpose]) => purpose));
			return channel;
		});
		// Only the key of the send evidence: a second vault would need a key of its own.
		expect(purposes).toEqual(["handles"]);

		const { parts } = hub.run,
			budget = sharedGmailReadBudget(parts.store, parts.clock);
		expect(budget).toBeInstanceOf(GmailReadBudget);
		expect(sharedGmailReadBudget({}, parts.clock)).not.toBe(budget);
		// Somebody else's reads have used the minute up, so the check before a send has to wait.
		budget.reserve(mailbox.account.id, "claim", 3_000);
		const schedule = inMinutes(2),
			item = await hub.approve(mailbox, schedule);
		await hub.pass(30 * SECOND);
		expect(hub.google.requests).toEqual([]);
		await hub.passUntil(schedule.notBefore);
		expect(hub.state(item)).toEqual({ state: "SENT", reason: null });
	});
});

describe("a stop of the hub", () => {
	it.each([
		["the exchange of a token", isExchange],
		["a read of the mailbox", ({ path }) => path.startsWith("/profile")],
	] satisfies [string, typeof isSend][])("ends %s that is under way", async (_name, isHeld) => {
		const mailbox = only(await open({ address: WORK }));
		await hub.start();
		hub.google.fate = (request) => (isHeld(request) ? "hold" : undefined);
		const schedule = inMinutes(2),
			item = await hub.approve(mailbox, schedule);
		await hub.pass(5 * SECOND);
		expect(hub.google.connections).toBe(1);
		// The mailbox counts as signed in, also while its token is being exchanged.
		expect(hub.run.channel.advise(mailbox.account.id, schedule.notBefore).schedule).toBe(true);
		const asked = hub.google.requests.length;
		expect(hub.state(item)).toEqual({ state: "SCHEDULED", reason: null });
		expect(await hub.stop()).toMatchObject({ outstanding: 0, failures: 0 });
		await hub.google.quiet();
		expect(hub.google.connections).toBe(0);
		await hub.passUntil(schedule.notBefore);
		expect(hub.google.requests).toHaveLength(asked);

		hub.google.fate = () => undefined;
		await hub.start();
		await hub.pass(MINUTE);
		expect(hub.state(item)).toEqual({ state: "SENT", reason: null });
	});
});
