import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { NativeRevision } from "../../src/drafts/revisions.ts";
import type { NativeProposalProviderSet } from "../../src/outbox/proposal-providers.ts";
import type { NativeParsedRecord } from "../../src/sync/parsed.ts";
import type { Mailbox, MailboxParts, ReceivedMail } from "../drafts/mailbox-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const [
	{ NativeDraftService },
	{ newId },
	{ CONTENT_NAMESPACES, HUB_NAMESPACES },
	{ createNativeProposalProviders },
	{ keepMessageHead },
	{ purgeOwnMail, saveVerifiedSend },
	{ bootstrap, closeFixture, fixture, owner },
	{ bindingOf, mailbox },
] = await Promise.all([
	import("../../src/drafts/service.ts"),
	import("../../src/kernel/ids.ts"),
	import("../../src/kernel/namespaces.ts"),
	import("../../src/outbox/proposal-providers.ts"),
	import("../../src/sync/message-head.ts"),
	import("../../src/sync/own-mail.ts"),
	import("../authz/native-fixture.ts"),
	import("../drafts/mailbox-fixture.ts"),
]);

const hub = Object.fromEntries(
	Object.entries(HUB_NAMESPACES).filter(([name]) => !["audit", "core", "devices"].includes(name)),
);
let native: Awaited<ReturnType<typeof fixture>>;
let set: NativeProposalProviderSet;
let box: Mailbox;
const boxes: Mailbox[] = [];
const parts = (): MailboxParts => ({
	store: native.store,
	audit: native.audit,
	devices: native.registry,
	key: native.key,
	ownerUserId: owner(native),
});
beforeAll(async () => {
	native = await fixture({ ...hub, ...CONTENT_NAMESPACES });
	await bootstrap(native);
	set = createNativeProposalProviders(parts(), native.key, { footer: "DYTEST footer" });
}, 60_000);
afterEach(() => {
	for (const open of boxes.splice(0)) open.destroy();
});
afterAll(async () => {
	set?.close();
	if (native) await closeFixture(native);
});

const OWNER = "dytest-owner@example.invalid";
const STRANGER = "Sender <sender@example.invalid>";
const mailId = (name: string): string => `<${name}@example.org>`;
function open(): Mailbox {
	box = mailbox(parts());
	boxes.push(box);
	return box;
}
/** Stores the receipt's evidence for a mail with this provider id and Message-ID. */
const proven = (providerId: string, messageIdHeader: string): boolean =>
	native.store.write((tx) =>
		saveVerifiedSend(tx, {
			accountId: box.account.id,
			attemptId: newId(),
			providerId,
			messageIdHeader,
		}),
	);
const receive = (name: string, at: number, mail: ReceivedMail = {}): Promise<NativeParsedRecord> =>
	box.receive({
		threadId: "DYTEST-thread",
		providerId: `DYTEST-${name}`,
		internalDate: at,
		headers: [`Message-ID: ${mailId(name)}`],
		...mail,
	});
const facts = (current: NativeRevision) =>
	native.store.write((tx) => set.providers.facts(tx, bindingOf(current), current));
const reply = (messageId: string, mode: "reply" | "reply-all" = "reply") => {
	const { database, accounts, events, parsed, revisions, replies } = box;
	const service = new NativeDraftService({
		database,
		devices: native.registry,
		accounts,
		events,
		parsed,
		revisions,
		replies,
	});
	return database.write((scope) => service.startReply(scope, { messageId, mode }));
};
const rows = (): unknown[] =>
	native.store.read((sql) =>
		sql.all("SELECT provider_id AS id,kind FROM main.content_own_mail WHERE account_id=?", [
			box.account.id,
		]),
	);
/** How often the devices were told that this message has changed. */
const changes = ({ messageId }: NativeParsedRecord): number =>
	native.store.read(
		(sql) =>
			sql.all("SELECT seq FROM main.events WHERE kind='messages.changed' AND ids=?", [
				JSON.stringify([messageId]),
			]).length,
	);
/** The mail as another client of the owner sent it, and as the provider files it. */
const SENT: ReceivedMail = { from: OWNER, to: STRANGER, filedAs: ["SENT"] };

describe("the direction of a stored mail", () => {
	it("is outbound with the receipt of the hub's own send, before or after the sync", async () => {
		open();
		expect(proven("DYTEST-early", mailId("early"))).toBe(true);
		const early = await receive("early", 1, { from: OWNER, to: STRANGER });
		expect(early.mail.direction).toBe("outbound");
		const late = await receive("late", 2, { from: OWNER, to: STRANGER });
		expect(late.mail.direction).toBe("inbound");
		expect(proven("DYTEST-late", mailId("late"))).toBe(true);
		expect(box.read(late)?.mail.direction).toBe("outbound");
		expect(proven("DYTEST-late", mailId("late"))).toBe(false);
	});

	it("is outbound for mail from another client that the provider files as sent", async () => {
		open();
		const phone = await receive("phone", 1, SENT);
		expect(phone.mail.direction).toBe("outbound");
		expect(box.read(phone)?.mail.direction).toBe("outbound");
		expect(rows()).toEqual([{ id: "DYTEST-phone", kind: "provider-sent" }]);
		const again = await box.reparse(phone, { from: OWNER, to: STRANGER, body: "DYTEST other" });
		expect(again.mail.direction).toBe("inbound");
	});

	it.each([
		["a received mail", { filedAs: ["INBOX"] }],
		["a draft", { filedAs: ["SENT", "DRAFT"] }],
		["a mail that waits for its time", { filedAs: ["SENT", "SCHEDULED"] }],
		["a mail from another address", { from: STRANGER }],
		["a mail with two senders", { from: `${OWNER}, ${STRANGER}` }],
	])("stays inbound for %s", async (_name, change: ReceivedMail) => {
		open();
		expect((await receive("other", 1, { ...SENT, ...change })).mail.direction).toBe("inbound");
		expect(rows()).toEqual([]);
	});

	it("changes when the bytes of an older mail are fetched again, and the devices hear of it", async () => {
		open();
		const old = await receive("old", 1, { from: OWNER, to: STRANGER });
		expect(old.mail.direction).toBe("inbound");
		const before = changes(old);
		expect((await box.reparse(old, SENT)).mail.direction).toBe("outbound");
		expect(changes(old)).toBe(before + 1);
		await box.reparse(old, SENT);
		expect(changes(old)).toBe(before + 1);
	});

	it("keeps the receipt of the hub's own send over what the provider says", async () => {
		open();
		await receive("own", 1, SENT);
		expect(proven("DYTEST-own", mailId("own"))).toBe(true);
		const { mail } = await receive("own", 1, SENT);
		expect(mail.direction).toBe("outbound");
		expect(rows()).toEqual([{ id: "DYTEST-own", kind: "verified-send" }]);
	});

	it("stays inbound without evidence, whatever the From line and the labels say", async () => {
		open();
		const forged = await receive("forged", 1, { from: OWNER });
		box.relabel(forged, ["SENT"]);
		expect((await box.reparse(forged, { from: OWNER })).mail.direction).toBe("inbound");
	});

	it("is kept for the lists when the mail's text is removed", async () => {
		open();
		const kept = async (name: string, mail: ReceivedMail = {}): Promise<unknown> => {
			const { messageId } = await receive(name, 1, mail);
			return native.store.write((tx) => {
				keepMessageHead(tx, messageId);
				return tx.get<{ head: string }>(
					"SELECT head_json AS head FROM main.content_messages WHERE id=?",
					[messageId],
				);
			});
		};
		const direction = (value: string) => ({
			head: expect.stringContaining(`"direction":"${value}"`),
		});
		expect(await kept("phone", SENT)).toEqual(direction("outbound"));
		expect(await kept("received")).toEqual(direction("inbound"));
	});

	it("stays inbound when the bytes aren't the sent mail's", async () => {
		open();
		for (const name of ["other-id", "stranger", "two-ids"])
			proven(`DYTEST-${name}`, mailId(name === "other-id" ? "another" : name));
		const from = { from: OWNER };
		expect((await receive("other-id", 1, from)).mail.direction).toBe("inbound");
		expect((await receive("stranger", 2)).mail.direction).toBe("inbound");
		const headers = [`Message-ID: ${mailId("two-ids")} ${mailId("more")}`];
		expect((await receive("two-ids", 3, { ...from, headers })).mail.direction).toBe("inbound");
	});
});

describe("a thread with the owner's own mail", () => {
	it("isn't answered anew by the hub's own copy, but by the next real reply", async () => {
		open();
		const draft = box.answer(await receive("first", 1000));
		expect(facts(draft)).toMatchObject({
			inboundWatermark: 1_000_000,
			email: { inReplyTo: mailId("first"), references: [mailId("first")] },
		});
		proven("DYTEST-own", mailId("own"));
		await receive("own", 2000, { from: OWNER, to: STRANGER });
		await receive("phone", 2500, SENT);
		expect(facts(draft)).toMatchObject({
			inboundWatermark: 1_000_000,
			email: {
				inReplyTo: mailId("first"),
				references: ["first", "own", "phone"].map(mailId),
			},
		});
		await receive("second", 3000);
		expect(facts(draft)?.inboundWatermark).toBe(3_000_000);
	});

	it("keeps a reply that was started before the hub knew that the mail was the owner's", async () => {
		open();
		const draft = box.answer(await receive("own", 1000, { from: OWNER, to: STRANGER }));
		expect(facts(draft)?.inboundWatermark).toBe(1_000_000);
		proven("DYTEST-own", mailId("own"));
		expect(facts(draft)).toMatchObject({
			inboundWatermark: null,
			email: { inReplyTo: mailId("own"), references: [mailId("own")] },
		});
	});

	it("answers the newest mail of somebody else when the owner's own mail is chosen", async () => {
		open();
		await receive("old", 1000, { from: "Old <old@example.invalid>" });
		await receive("new", 2000);
		proven("DYTEST-own", mailId("own"));
		const own = await receive("own", 3000, { from: OWNER, to: "old@example.invalid" });
		const result = reply(own.messageId);
		expect(result).toMatchObject({
			outcome: "created",
			messageId: own.messageId,
			current: { revision: { content: { to: ["sender@example.invalid"], cc: [] } } },
		});
		expect(reply(own.messageId)?.outcome).toBe("existing");
	});

	it("is followed up to whom the owner's mail went, as long as nobody else has written", async () => {
		open();
		proven("DYTEST-own", mailId("own"));
		const own = await receive("own", 1000, {
			from: OWNER,
			to: `${STRANGER}, ${OWNER}`,
			headers: [`Message-ID: ${mailId("own")}`, "Reply-To: other@example.invalid"],
		});
		const result = reply(own.messageId);
		if (result?.outcome !== "created") throw new Error("DYTEST reply missing");
		const { draft, revision } = result.current;
		expect(revision.content).toMatchObject({ to: ["sender@example.invalid"], cc: [] });
		const bound = { draftId: draft.id, accountId: draft.accountId } as const;
		const { conversationId } = draft;
		const current = native.store.write((tx) =>
			box.revisions.currentInTransaction(tx, { ...bound, conversationId, channel: "email" }),
		);
		expect(facts(current)?.inboundWatermark).toBeNull();
	});

	it("can't be answered when the owner wrote only to himself", async () => {
		open();
		proven("DYTEST-self", mailId("self"));
		const self = await receive("self", 1000, { from: OWNER });
		expect(self.mail.direction).toBe("outbound");
		expect(reply(self.messageId)).toEqual({
			outcome: "refused",
			messageId: self.messageId,
			reason: "NO_RECIPIENTS",
		});
	});
});

it("forgets a mail that the provider has deleted, but not that the hub sent it", async () => {
	open();
	const phone = await receive("phone", 1, SENT);
	proven("DYTEST-own", mailId("own"));
	const own = await receive("own", 2, { from: OWNER, to: STRANGER });
	for (const deleted of [phone, own]) box.remove(deleted);
	expect(rows()).toEqual([{ id: "DYTEST-own", kind: "verified-send" }]);
});

it("removes an account's rows in bounded steps, and adds none while the account is removed", () => {
	open();
	for (const name of ["a", "b", "c"]) proven(name, mailId(name));
	const purge = () => native.store.write((tx) => purgeOwnMail(tx, box.account.id, 2));
	expect(purge()).toEqual({ deleted: 2, more: true });
	expect(purge()).toEqual({ deleted: 1, more: false });
	box.database.write((scope) =>
		box.accounts.replace(scope, { ...box.account, status: "disconnecting" }, 1),
	);
	expect(proven("d", mailId("d"))).toBe(false);
	expect(rows()).toEqual([]);
});
