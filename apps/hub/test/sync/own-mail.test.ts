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
	{ purgeOwnMail, saveVerifiedSend },
	{ bootstrap, closeFixture, fixture, owner },
	{ bindingOf, emailContent, mailbox },
] = await Promise.all([
	import("../../src/drafts/service.ts"),
	import("../../src/kernel/ids.ts"),
	import("../../src/kernel/namespaces.ts"),
	import("../../src/outbox/proposal-providers.ts"),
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
const MODES = ["reply", "reply-all"] as const;
const reply = (messageId: string, mode: (typeof MODES)[number] = "reply") => {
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
const started = (...input: Parameters<typeof reply>): NativeRevision => {
	const result = reply(...input);
	if (result?.outcome !== "created") return expect.unreachable(`not created: ${result?.outcome}`);
	const { id: draftId, accountId, conversationId } = result.current.draft;
	return native.store.write((tx) =>
		box.revisions.currentInTransaction(tx, {
			draftId,
			accountId,
			conversationId,
			channel: "email",
		}),
	);
};
/** The message that the draft answers. */
const answered = (current: NativeRevision): string =>
	native.store.write((tx) => box.replies.answeredIdInTransaction(tx, bindingOf(current)));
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
		const before = facts(draft);
		proven("DYTEST-own", mailId("own"));
		await receive("own", 2000, { from: OWNER, to: "colleague@example.invalid" });
		await receive("phone", 2500, SENT);
		expect(facts(draft)).toEqual(before);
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
		const own = await receive("own", 3000, {
			from: OWNER,
			to: "old@example.invalid",
			headers: [`Message-ID: ${mailId("own")}`, `Cc: ${STRANGER}`],
		});
		const result = reply(own.messageId);
		expect(result).toMatchObject({
			outcome: "created",
			messageId: own.messageId,
			current: { revision: { content: { to: ["sender@example.invalid"], cc: [] } } },
		});
		expect(reply(own.messageId)?.outcome).toBe("existing");
	});

	it.each<[string, ReceivedMail, ReceivedMail, string]>([
		[
			"in another spelling of the address",
			{ to: "SENDER@example.invalid" },
			{ from: "Sender@EXAMPLE.invalid" },
			"Sender@example.invalid",
		],
		[
			"with a Reply-To that names the owner too",
			{},
			{ headers: [`Reply-To: ${OWNER}, sender@example.invalid`] },
			"sender@example.invalid",
		],
		[
			"for everybody on a list",
			{ to: "list@example.invalid" },
			{ from: "member@example.invalid", headers: ["Reply-To: list@example.invalid"] },
			"list@example.invalid",
		],
	])("answers a recipient of the owner's mail %s", async (_name, mail, answer, to) => {
		open();
		const own = await receive("own", 1000, { ...SENT, ...mail });
		const newest = await receive("answer", 2000, answer);
		const current = started(own.messageId);
		expect(current.revision.content).toMatchObject({ to: [to], cc: [] });
		expect(answered(current)).toBe(newest.messageId);
	});

	it.each<[string, ReceivedMail]>([
		["to somebody whom it didn't go to", { from: "other@example.invalid" }],
		["to a stranger, in a recipient's name", { headers: ["Reply-To: other@example.invalid"] }],
		[
			"to a recipient and a stranger",
			{ headers: ["Reply-To: sender@example.invalid, other@example.invalid"] },
		],
		[
			"to a stranger, in the owner's name",
			{ from: OWNER, headers: ["Reply-To: other@example.invalid"] },
		],
		["to the owner", { from: OWNER }],
		[
			"to an unclear address",
			{ headers: ["Reply-To: sender@example.invalid", "Reply-To: sender@example.invalid"] },
		],
	])("follows up on the owner's mail when an answer to the newest would go %s", async (_, mail) => {
		for (const mode of MODES) {
			open();
			await receive("first", 1000);
			const own = await receive("own", 2000, { ...SENT, headers: [`Cc: ${OWNER}`] });
			await receive("newest", 3000, mail);
			const current = started(own.messageId, mode);
			expect(current.revision.content).toMatchObject({ to: ["sender@example.invalid"], cc: [] });
			expect(answered(current)).toBe(own.messageId);
		}
	});

	it("leaves strangers out of a reply to all, but not when their mail is chosen itself", async () => {
		open();
		const own = await receive("own", 1000, {
			...SENT,
			headers: ["Cc: second@example.invalid, fifth@example.invalid"],
		});
		const newest = await receive("answer", 2000, {
			to: `${OWNER}, Second@example.invalid, third@example.invalid`,
			headers: ["Cc: fourth@example.invalid, Fifth@example.invalid"],
		});
		const current = started(own.messageId, "reply-all");
		expect(answered(current)).toBe(newest.messageId);
		const to = ["sender@example.invalid", "Second@example.invalid"];
		expect(current.revision.content).toMatchObject({ to, cc: ["Fifth@example.invalid"] });
		expect(started(newest.messageId, "reply-all").revision.content).toMatchObject({
			to: [...to, "third@example.invalid"],
			cc: ["fourth@example.invalid", "Fifth@example.invalid"],
		});
	});

	it.each(["Reply-To", "Cc"])("doesn't take a Kelvin sign in %s for a k", async (field) => {
		open();
		const [to, other] = ["kim@example.invalid", "\u212Aim@example.invalid"];
		expect(other.toLowerCase()).toBe(to);
		const { messageId } = await receive("own", 1000, { ...SENT, to });
		await receive("newest", 2000, { from: to, headers: [`${field}: ${other}`] });
		expect(started(messageId, "reply-all").revision.content).toMatchObject({ to: [to], cc: [] });
	});

	it("passes over newer mail that lies in the trash or in spam", async () => {
		open();
		const own = await receive("own", 1000, SENT);
		const answer = await receive("answer", 2000);
		for (const label of ["TRASH", "SPAM"]) {
			// With another date it would have to be parsed again after its new label.
			const junk = await receive(label, 990_000);
			box.relabel(junk, [label]);
			expect(box.read(junk)?.mail).toEqual(junk.mail);
		}
		expect(answered(started(own.messageId))).toBe(answer.messageId);
	});

	it("finds a follow-up with text in it again after somebody has answered", async () => {
		open();
		const { messageId } = await receive("own", 1000, SENT);
		const begun = started(messageId);
		const answer = await receive("answer", 2000);
		expect(answered(started(messageId))).toBe(answer.messageId);
		const { draft, revision } = box.append(begun, emailContent({ body: "DYTEST half written" }));
		for (const mode of MODES)
			expect(reply(messageId, mode)).toEqual({
				outcome: "existing",
				messageId,
				current: { draft, revision },
			});
	});

	it("finds a written reply to the answer, although an empty follow-up is open", async () => {
		open();
		const { messageId } = await receive("own", 1000, SENT);
		started(messageId);
		const toAnswer = started((await receive("answer", 2000)).messageId);
		const { draft, revision } = box.append(toAnswer, emailContent({ body: "DYTEST half written" }));
		for (const mode of MODES)
			expect(reply(messageId, mode)).toEqual({
				outcome: "existing",
				messageId,
				current: { draft, revision },
			});
	});

	it("answers somebody in Cc, although an empty follow-up to all is open", async () => {
		open();
		const headers = [`Cc: ${STRANGER}`];
		const { messageId } = await receive("own", 1000, { ...SENT, to: OWNER, headers });
		expect(reply(messageId)).toEqual({ outcome: "refused", messageId, reason: "NO_RECIPIENTS" });
		const { content } = started(messageId, "reply-all").revision;
		expect(content).toMatchObject({ to: [], cc: ["sender@example.invalid"] });
		const answer = await receive("answer", 2000);
		expect(answered(started(messageId))).toBe(answer.messageId);
	});

	it.each([
		["two Reply-To lines", ["Reply-To: a@example.invalid", "Reply-To: b@example.invalid"]],
		["an empty Reply-To", ["Reply-To: "]],
	])("isn't followed up when it has %s, but a recipient is answered", async (_name, headers) => {
		open();
		const { messageId } = await receive("own", 1000, { ...SENT, headers });
		const reason = "AMBIGUOUS_REPLY_TO";
		expect(reply(messageId)).toEqual({ outcome: "refused", messageId, reason });
		const answer = await receive("answer", 2000);
		expect(answered(started(messageId))).toBe(answer.messageId);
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

	it.each<[string, ReceivedMail]>([
		["to himself", { to: OWNER }],
		[
			"to hidden recipients",
			{ to: "undisclosed-recipients:;", headers: ["Bcc: hidden@example.invalid"] },
		],
	])("doesn't lead to somebody else in the thread when the owner wrote %s", async (_name, mail) => {
		open();
		await receive("first", 1000);
		const own = await receive("own", 2000, { ...SENT, ...mail });
		expect(own.mail.direction).toBe("outbound");
		const { messageId } = own;
		for (const mode of MODES)
			expect(reply(messageId, mode)).toEqual({
				outcome: "refused",
				messageId,
				reason: "NO_RECIPIENTS",
			});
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
