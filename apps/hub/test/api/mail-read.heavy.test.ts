import { createHash } from "node:crypto";
import type { EmailConversation } from "@draftyak/protocol/entities/conversation";
import type { EmailMessage } from "@draftyak/protocol/entities/message";
import {
	ConversationPage,
	INBOX_PAGE_ITEMS,
	INBOX_RESPONSE_BYTES,
	MessageBody,
	MessagePage,
} from "@draftyak/protocol/inbox-api";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Authorizer } from "../../src/authz/authorizer.ts";
import type { NativeDevicePeer } from "../../src/authz/native-peer.ts";
import { newId } from "../../src/kernel/ids.ts";
import { HubStore, type SqlReader } from "../../src/store/store.ts";
import { admit, bootstrap, device, idOf, type TestDevice } from "../authz/native-fixture.ts";
import { CURSOR, HTML, type Mailbox, type MailFixture, openMailApi } from "./mail-fixture.ts";
import { closeNativeApis, openNativeApi } from "./native-api-fixture.ts";

// mail.ts keeps these methods when it loads, so both hooks go in first.
const read = HubStore.prototype.read;
let beforeRead: (() => void) | undefined;
HubStore.prototype.read = function <T>(this: HubStore, work: (db: SqlReader) => T): T {
	beforeRead?.();
	return read.call(this, work) as T;
};
const requirePeer = Authorizer.prototype.requirePeerDevice;
const assertGrant = Authorizer.prototype.assertCurrentGrant;
let userId: string | undefined;
Authorizer.prototype.requirePeerDevice = function (...input) {
	const grant = requirePeer.apply(this, input);
	return userId === undefined ? grant : { ...grant, userId };
};
Authorizer.prototype.assertCurrentGrant = function (...input) {
	if (userId === undefined) assertGrant.apply(this, input);
};
const { createNativeApiRouter } = await import("../../src/api/router.ts");
const { MAIL_ROW_BYTES } = await import("../../src/api/mail.ts");
const { keepMessageHead } = await import("../../src/sync/message-head.ts");

let f: MailFixture;
let owner: TestDevice;
let unconfirmed: TestDevice;
let router: ReturnType<typeof createNativeApiRouter>;

beforeAll(async () => {
	f = await openMailApi();
	unconfirmed = await device(f.native);
	admit(f.native, unconfirmed);
	owner = await bootstrap(f.native);
	router = createNativeApiRouter(f.session);
});
afterEach(() => {
	beforeRead = undefined;
	userId = undefined;
});
afterAll(closeNativeApis);

const refused = (status: number, code: string) => ({ status, text: `{"code":"${code}"}` });
const INVALID = refused(400, "INVALID_REQUEST");
const FORBIDDEN = refused(403, "FORBIDDEN");
const NOT_FOUND = refused(404, "NOT_FOUND");
const UNAVAILABLE = refused(503, "UNAVAILABLE");

function get(path: string, peer: NativeDevicePeer = owner.peer): { status: number; text: string } {
	const { status, body } = router.dispatch(peer, "GET", path, undefined);
	return { status, text: Buffer.from(body).toString("utf8") };
}
function answered(path: string): unknown {
	const { status, text } = get(path);
	expect(status).toBe(200);
	expect(Buffer.byteLength(text)).toBeLessThanOrEqual(INBOX_RESPONSE_BYTES);
	return JSON.parse(text);
}
const conversationsPath = (accountId: string, before?: string | null): string =>
	`/api/v1/conversations?accountId=${accountId}${before ? `&before=${before}` : ""}`;
const messagesPath = (conversationId: string, before?: string | null): string =>
	`/api/v1/conversations/${conversationId}/messages${before ? `?before=${before}` : ""}`;
const bodyPath = (messageId: string): string => `/api/v1/messages/${messageId}/body`;
const conversations = (accountId: string, before?: string | null): ConversationPage =>
	ConversationPage.parse(answered(conversationsPath(accountId, before)));
const messages = (conversationId: string, before?: string | null): MessagePage =>
	MessagePage.parse(answered(messagesPath(conversationId, before)));
const messageBody = (messageId: string): MessageBody =>
	MessageBody.parse(answered(bodyPath(messageId)));

/** A next page starts at the last row of this one, so a page without rows has none. */
function expectCursor(nextBefore: string | null, last?: { id: string; at: number | null }): void {
	expect([null, last && `${last.at}.${last.id}`]).toContain(nextBefore);
}
function allConversations(accountId: string): EmailConversation[][] {
	const pages: EmailConversation[][] = [];
	for (let before: string | null | undefined; before !== null; ) {
		const page = conversations(accountId, before);
		pages.push(page.conversations as EmailConversation[]);
		const last = page.conversations.at(-1);
		expectCursor(page.nextBefore, last && { id: last.id, at: last.lastMessageAt });
		before = page.nextBefore;
	}
	return pages;
}
function allMessages(conversationId: string): EmailMessage[][] {
	const pages: EmailMessage[][] = [];
	for (let before: string | null | undefined; before !== null; ) {
		const page = messages(conversationId, before);
		pages.push(page.messages as EmailMessage[]);
		const last = page.messages.at(-1);
		expectCursor(page.nextBefore, last && { id: last.id, at: last.sentAt });
		before = page.nextBefore;
	}
	return pages;
}
function onlyConversation(box: Mailbox): string {
	const page = conversations(box.id).conversations;
	expect(page).toHaveLength(1);
	return page[0]?.id as string;
}
function changeAccount(accountId: string, sql: string): void {
	f.session.store.write((tx) => tx.run(`UPDATE main.accounts SET ${sql} WHERE id=?`, [accountId]));
}
const newestFirst = (rows: readonly { at: number; id: string }[]): string[] =>
	[...rows].sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1)).map(({ id }) => id);

describe("what is shown", () => {
	it("describes a conversation by its parsed messages only, the newest first", async () => {
		const box = await f.mailbox();
		box.seed([
			{ thread: "a", at: 3000, labels: ["UNREAD", "Zeta"], mail: { subject: "Re: First" } },
			{ thread: "a", at: 1000, labels: ["INBOX", "Alpha"], mail: { subject: "First" } },
			{ thread: "a", at: 9000, labels: ["Unparsed"], mail: false },
			{ thread: "a", at: 500, labels: ["Unparsed"], mail: false },
			{ thread: "b", at: 2000, labels: ["SENT"], mail: { subject: "Second" } },
			{ thread: "c", at: 8000, mail: false },
		]);
		const page = conversations(box.id);
		expect(page).toMatchObject({ accountId: box.id, nextBefore: null });
		expect(page.conversations.map(({ id: _, ...row }) => row)).toEqual([
			{
				channel: "email",
				accountId: box.id,
				workspaceId: null,
				assigneeUserId: null,
				archived: false,
				read: false,
				lastMessageAt: 3000,
				threadId: "a",
				subject: { untrusted: true, text: "First" },
				labelIds: ["Alpha", "INBOX", "UNREAD", "Zeta"],
			},
			expect.objectContaining({
				threadId: "b",
				lastMessageAt: 2000,
				archived: true,
				read: true,
				labelIds: ["SENT"],
			}),
		]);
	});

	it("keeps INBOX and UNREAD among at most 256 labels, in order", async () => {
		const box = await f.mailbox();
		const labels = (from: number): string[] =>
			Array.from({ length: 140 }, (_, index) => `A${String(from + index).padStart(3, "0")}`);
		box.seed([
			{ thread: "a", at: 1, labels: [...labels(0), "INBOX"] },
			{ thread: "a", at: 2, labels: [...labels(120), "UNREAD"] },
			{ thread: "a", at: 3, labels: labels(240) },
		]);
		const [row] = conversations(box.id).conversations;
		expect(row).toMatchObject({ archived: false, read: false });
		expect(row).toHaveProperty("labelIds", [
			...Array.from({ length: 254 }, (_, index) => `A${String(index).padStart(3, "0")}`),
			"INBOX",
			"UNREAD",
		]);
	});

	it("shows a message with its headers, its receipt and the start of its text", async () => {
		const box = await f.mailbox();
		const text = "\u{1F9A9}".repeat(600);
		const [id] = box.seed([
			{
				thread: "a",
				at: 1234,
				labels: ["INBOX", "UNREAD"],
				mail: {
					cc: [{ address: "copy@example.invalid", name: "DYTEST Copy" }],
					body: {
						text,
						removals: { hidden: 1, invisible: 2, quoted: 3, truncated: 4, uris: 5 },
						links: [{ index: 1, host: "example.invalid" }],
						suspectedInstructions: true,
					},
					attachments: [
						{ filename: "a.pdf", mimeType: "Application/PDF", size: 7, sha256: "a".repeat(64) },
						{ mimeType: "not a type", size: 8, sha256: "b".repeat(64) },
					],
				},
			},
		]) as [string];
		const conversationId = onlyConversation(box);
		const page = messages(conversationId);
		expect(page).toMatchObject({ conversationId, nextBefore: null });
		expect(page.messages).toHaveLength(1);
		expect(page.messages[0]).toMatchObject({
			id,
			accountId: box.id,
			conversationId,
			sentAt: 1234,
			labelIds: ["INBOX", "UNREAD"],
			providerRef: { threadId: "a" },
			provenance: { via: "plugin", sourceId: box.plugin, receivedAt: expect.any(Number) },
			subject: { untrusted: true, text: "DYTEST subject" },
			snippet: { untrusted: true, text: "\u{1F9A9}".repeat(500), truncated: true },
		});
		expect(messageBody(id)).toEqual({
			messageId: id,
			conversationId,
			accountId: box.id,
			body: {
				text,
				removals: { hidden: 1, invisible: 2, quoted: 3, truncated: 4, uris: 5 },
				links: [{ index: 1, host: "example.invalid" }],
				suspectedInstructions: true,
			},
			bodyRefusal: null,
			attachments: [
				{ filename: "a.pdf", mimeType: "application/pdf", size: 7, sha256: "a".repeat(64) },
				{
					filename: null,
					mimeType: "application/octet-stream",
					size: 8,
					sha256: "b".repeat(64),
				},
			],
		});
	});

	it("shows a mail as the owner's once the hub knows that it sent it, not by its labels", async () => {
		const box = await f.mailbox();
		const from = [{ address: box.address, name: "DYTEST Owner" }];
		const labels = ["SENT"];
		const header = "<dytest-own@example.org>";
		const [asked, own, forged] = box.seed([
			{ thread: "a", at: 1 },
			{ thread: "a", at: 2, labels, mail: { from, messageId: header } },
			{ thread: "a", at: 3, labels, mail: { from, messageId: "<dytest-forged@example.org>" } },
		]) as [string, string, string];
		const conversationId = onlyConversation(box);
		const directions = (): [string, string][] =>
			(messages(conversationId).messages as EmailMessage[]).map(({ id, direction }) => [
				id,
				direction,
			]);
		expect(directions()).toEqual(
			expect.arrayContaining([asked, own, forged].map((id) => [id, "inbound"])),
		);
		box.sent(own, header);
		const shown = directions();
		expect(shown).toHaveLength(3);
		expect(shown).toEqual(
			expect.arrayContaining([
				[asked, "inbound"],
				[own, "outbound"],
				[forged, "inbound"],
			]),
		);
	});

	it("keeps hostile subjects and names as data and cuts them to their limits", async () => {
		const box = await f.mailbox();
		const hostile = `<script>alert(1)</script>\u202E"',;=\n${"x".repeat(5000)}`;
		const [id] = box.seed([
			{
				thread: "a",
				at: 1,
				mail: {
					subject: hostile,
					from: [{ address: "sender@example.invalid", name: hostile }],
					attachments: [
						{ filename: "../..\\<b>.exe", mimeType: "a/b", size: 1, sha256: "a".repeat(64) },
					],
				},
			},
		]) as [string];
		const [row] = conversations(box.id).conversations as EmailConversation[];
		const [message] = messages(row?.id as string).messages as EmailMessage[];
		for (const value of [row?.subject, message?.subject, message?.from[0]?.name]) {
			expect(value).toMatchObject({ untrusted: true, truncated: true });
			expect(hostile.startsWith(value?.text as string)).toBe(true);
			expect(value?.text.length).toBeLessThanOrEqual(2000);
		}
		expect(messageBody(id).attachments[0]?.filename).toBe("../..\\<b>.exe");
	});

	it("says that a body was withheld and still lists its attachments", async () => {
		const box = await f.mailbox();
		const attachments = [
			{ filename: "a.txt", mimeType: "text/plain", size: 1, sha256: "a".repeat(64) },
		];
		const [id] = box.seed([
			{
				thread: "a",
				at: 1,
				mail: {
					bodyRefusal: "STRUCTURE_LIMIT",
					attachments,
					body: {
						text: "",
						removals: { hidden: 0, invisible: 0, quoted: 0, truncated: 0, uris: 0 },
						links: [],
						suspectedInstructions: false,
					},
				},
			},
		]) as [string];
		expect(messageBody(id)).toMatchObject({
			body: { text: "", links: [] },
			bodyRefusal: "STRUCTURE_LIMIT",
			attachments,
		});
		expect(messages(onlyConversation(box)).messages[0]).toMatchObject({
			snippet: { untrusted: true, text: "" },
		});
	});

	it("shows a text under new labels, also one whose digest covers its first labels", async () => {
		const box = await f.mailbox();
		const [id] = box.seed([{ thread: "a", at: 1000, labels: ["INBOX", "UNREAD"] }]) as [string];
		const conversationId = onlyConversation(box);
		const body = messageBody(id);
		const relabel = (labelIds: readonly string[]): void => {
			f.session.store.write((tx) =>
				tx.run("UPDATE main.content_messages SET label_json=? WHERE id=?", [
					JSON.stringify(labelIds),
					id,
				]),
			);
			expect(conversations(box.id).conversations).toMatchObject([{ id: conversationId, labelIds }]);
			expect(messages(conversationId).messages).toMatchObject([
				{ id, labelIds, snippet: { text: body.body.text } },
			]);
			expect(messageBody(id)).toEqual(body);
		};
		relabel(["STARRED"]);
		// What 0007_keep_parsed.sql leaves of a text that was stored before it.
		f.session.store.write((tx) => {
			const message = tx.get<{ labelJson: string }>(
				`SELECT m.id AS messageId,m.provider_id AS providerId,c.provider_id AS threadId,
 m.conversation_id AS conversationId,m.internal_date AS internalDate,m.label_json AS labelJson,
 m.size_bytes AS sizeBytes,m.ingress_source_id AS ingressSourceId,m.received_at AS receivedAt
 FROM main.content_messages m JOIN main.content_conversations c ON c.id=m.conversation_id WHERE m.id=?`,
				[id],
			);
			tx.run(
				"UPDATE main.content_parsed_messages SET metadata_digest=?,digest_labels=? WHERE message_id=?",
				[
					createHash("sha256").update(JSON.stringify(message)).digest("hex"),
					message?.labelJson as string,
					id,
				],
			);
		});
		relabel(["STARRED"]);
		relabel(["INBOX"]);
		f.session.store.write((tx) =>
			tx.run("UPDATE main.content_parsed_messages SET digest_labels=NULL WHERE message_id=?", [id]),
		);
		for (const path of [conversationsPath(box.id), messagesPath(conversationId), bodyPath(id)])
			expect(get(path)).toEqual(UNAVAILABLE);
	});

	it("never answers with the HTML, a raw reference or a provider cursor", async () => {
		const box = await f.mailbox();
		const [id] = box.seed([{ thread: "a", at: 1 }]) as [string];
		const stored = f.session.store.read((sql) =>
			sql.get<{ json: string; raw: string; cursor: string }>(
				"SELECT parsed_json AS json,raw_ref AS raw,source_cursor AS cursor FROM main.content_parsed_messages WHERE message_id=?",
				[id],
			),
		);
		expect(stored).toMatchObject({ json: expect.stringContaining(HTML), raw: box.rawRef });
		expect(stored?.cursor).toContain(CURSOR);
		const conversationId = onlyConversation(box);
		for (const path of [conversationsPath(box.id), messagesPath(conversationId), bodyPath(id)]) {
			const { status, text } = get(path);
			expect(status).toBe(200);
			expect(text).not.toMatch(/DYTEST-secret|untrustedHtml|rawSha256|<p>/);
			expect(text).not.toContain(box.rawRef);
		}
	});
});

describe("mail in the trash or marked as spam", () => {
	const idsOn = (page: MessagePage): string[] => page.messages.map(({ id }) => id);

	it.each(["TRASH", "SPAM"])("is left out under %s and comes back as it was", async (label) => {
		const box = await f.mailbox();
		const [older, newer] = box.seed([
			{ thread: "a", at: 1000, labels: ["INBOX", "Alpha"], mail: { subject: "Older" } },
			{ thread: "a", at: 3000, labels: ["INBOX", "UNREAD"], mail: { subject: "Newer" } },
			{ thread: "b", at: 2000 },
		]) as [string, string];
		const before = conversations(box.id);
		const id = before.conversations[0]?.id as string;
		const list = messages(id);
		const bodies = [messageBody(older), messageBody(newer)];
		expect(idsOn(list)).toEqual([newer, older]);

		box.relabel(newer, ["UNREAD", label]);
		expect(conversations(box.id).conversations).toMatchObject([
			{ threadId: "b" },
			{ id, lastMessageAt: 1000, read: true, archived: false, labelIds: ["Alpha", "INBOX"] },
		]);
		expect(idsOn(messages(id))).toEqual([older]);

		box.relabel(newer, ["INBOX", "UNREAD"]);
		box.relabel(older, ["INBOX", "Alpha", label]);
		expect(conversations(box.id).conversations).toMatchObject([
			{ id, lastMessageAt: 3000, subject: { text: "Newer" }, labelIds: ["INBOX", "UNREAD"] },
			{ threadId: "b" },
		]);
		expect(idsOn(messages(id))).toEqual([newer]);

		box.relabel(newer, [label]);
		expect(conversations(box.id).conversations.map((row) => row.id)).not.toContain(id);
		expect(get(messagesPath(id))).toEqual(NOT_FOUND);
		expect([messageBody(older), messageBody(newer)]).toEqual(bodies);

		box.relabel(older, ["INBOX", "Alpha"]);
		box.relabel(newer, ["INBOX", "UNREAD"]);
		expect(conversations(box.id)).toEqual(before);
		expect(messages(id)).toEqual(list);
	});

	it("doesn't shorten a page", async () => {
		const box = await f.mailbox();
		const labels = ["INBOX", "TRASH", "SPAM"];
		box.seed(
			Array.from({ length: 160 }, (_, index) => ({
				thread: `t${index}`,
				at: index,
				labels: [labels[index % 3] as string],
			})),
		);
		const ids = box.seed(
			Array.from({ length: 160 }, (_, index) => ({
				thread: "a",
				at: 1000 + index,
				labels: [labels[index % 3] as string],
			})),
		);
		const rows = allConversations(box.id);
		expect(rows.map((page) => page.length)).toEqual([50, 5]);
		const list = allMessages(rows[0]?.[0]?.id as string);
		expect(list.map((page) => page.length)).toEqual([50, 4]);
		expect(list.flat().map(({ id }) => id)).toEqual(
			ids.filter((_, index) => index % 3 === 0).toReversed(),
		);
	});

	it("isn't mail under another label that only looks like these", async () => {
		const box = await f.mailbox();
		const labels = ["trash", "Spam", "TRASHED", "SPAM/2026", '","TRASH'];
		const ids = box.seed(labels.map((label, at) => ({ thread: "a", at, labels: [label] })));
		const [row] = conversations(box.id).conversations;
		expect(row).toHaveProperty("labelIds", labels.toSorted());
		expect(idsOn(messages(row?.id as string))).toEqual(ids.toReversed());
	});
});

describe("mail whose text was removed again", () => {
	/** Removes the texts of messages the way an eviction does. */
	const remove = (...ids: string[]): void =>
		f.session.store.write((tx) => {
			for (const id of ids) {
				keepMessageHead(tx, id);
				tx.run("DELETE FROM main.content_parsed_messages WHERE message_id=?", [id]);
			}
		});

	it("stays in the lists as it was, only without the start of its text", async () => {
		const box = await f.mailbox();
		const files = [{ filename: "a.pdf", mimeType: "a/b", size: 7, sha256: "a".repeat(64) }];
		const [first, second, other] = box.seed([
			{ thread: "a", at: 1000, labels: ["INBOX"], mail: { subject: "First", attachments: files } },
			{ thread: "a", at: 3000, labels: ["INBOX", "UNREAD"], mail: { subject: "Re: First" } },
			{ thread: "b", at: 2000, mail: { subject: "Other" } },
			{ thread: "a", at: 9000, mail: false },
		]) as [string, string, string];
		const list = conversations(box.id);
		const id = list.conversations[0]?.id as string;
		const page = messages(id);
		expect(page.messages).toHaveLength(2);
		remove(first, other);
		expect(conversations(box.id)).toEqual(list);
		const [newer, older] = page.messages;
		const cut = { ...older, snippet: { untrusted: true, text: "" } };
		expect(messages(id).messages).toEqual([newer, cut]);
		expect(cut).toMatchObject({ subject: { text: "First" }, attachments: [{ size: 7 }] });
		expect(get(bodyPath(first))).toEqual(NOT_FOUND);
		expect(messageBody(second).messageId).toBe(second);
		remove(second);
		expect(conversations(box.id)).toEqual(list);
		expect(messages(id).messages.map((row) => row.id)).toEqual([second, first]);
	});

	it("is still the owner's own when the hub had sent it", async () => {
		const box = await f.mailbox();
		const header = "<dytest-own@example.org>";
		const mail = { from: [{ address: box.address }], messageId: header };
		const [asked, own] = box.seed([
			{ thread: "a", at: 1 },
			{ thread: "a", at: 2, labels: ["SENT"], mail },
		]) as [string, string];
		box.sent(own, header);
		remove(asked, own);
		expect(messages(onlyConversation(box)).messages).toMatchObject([
			{ id: own, direction: "outbound" },
			{ id: asked, direction: "inbound" },
		]);
	});

	it("follows its labels, and leaves the lists in the trash", async () => {
		const box = await f.mailbox();
		const [id] = box.seed([{ thread: "a", at: 1, labels: ["INBOX", "UNREAD"] }]) as [string];
		const conversationId = onlyConversation(box);
		remove(id);
		box.relabel(id, ["STARRED"]);
		expect(conversations(box.id).conversations).toMatchObject([
			{ id: conversationId, read: true, archived: true, labelIds: ["STARRED"] },
		]);
		box.relabel(id, ["TRASH"]);
		expect(conversations(box.id).conversations).toEqual([]);
		expect(get(messagesPath(conversationId))).toEqual(NOT_FOUND);
	});

	it("isn't shown any more once Gmail reports another size for it", async () => {
		const box = await f.mailbox();
		const [id] = box.seed([{ thread: "a", at: 1 }]) as [string];
		remove(id);
		const conversationId = onlyConversation(box);
		f.session.store.write((tx) =>
			tx.run("UPDATE main.content_messages SET size_bytes=size_bytes+1 WHERE id=?", [id]),
		);
		expect(conversations(box.id).conversations).toEqual([]);
		expect(get(messagesPath(conversationId))).toEqual(NOT_FOUND);
	});

	it("isn't shown for another plugin instance, nor from an earlier copy of the mailbox", async () => {
		const plugin = newId();
		for (const change of [
			async ({ id }: Mailbox) =>
				changeAccount(
					id,
					`plugin_instance_id='${plugin}',account_json=json_set(account_json,'$.pluginInstanceId','${plugin}')`,
				),
			(box: Mailbox) => box.renewEmpty(),
		]) {
			const box = await f.mailbox();
			const [id] = box.seed([{ thread: "a", at: 1 }]) as [string];
			const conversationId = onlyConversation(box);
			remove(id);
			expect(onlyConversation(box)).toBe(conversationId);
			await change(box);
			expect(conversations(box.id).conversations).toEqual([]);
			expect(get(messagesPath(conversationId))).toEqual(NOT_FOUND);
		}
	});

	it("keeps the names of a mail to very many people within a limit, and says so", async () => {
		const box = await f.mailbox();
		const people = Array.from({ length: 120 }, (_, index) => ({
			address: `person-${index}@example.invalid`,
			name: "\u{1F9A9}".repeat(256),
		}));
		const [id] = box.seed([
			{ thread: "a", at: 1, mail: { subject: "\u0001".repeat(2000), to: people, cc: people } },
		]) as [string];
		remove(id);
		const [message] = messages(onlyConversation(box)).messages as EmailMessage[];
		expect(message?.from).toHaveLength(1);
		expect(message?.subject.text).toHaveLength(2000);
		for (const list of ["to", "cc"] as const) {
			expect(message?.[list].length).toBeGreaterThan(0);
			expect(message?.[`${list}Truncated`]).toBe(true);
		}
	});

	it("keeps its place in long lists", async () => {
		const box = await f.mailbox();
		const ids = box.seed(
			Array.from({ length: 160 }, (_, index) => ({
				thread: `t${index % 80}`,
				at: 1000 + (index % 3),
				...(index % 4 === 3 && { mail: false as const }),
			})),
		);
		const rows = allConversations(box.id);
		expect(rows.map((page) => page.length)).toEqual([50, 10]);
		const thread = rows.flat().find(({ threadId }) => threadId === "t1")?.id as string;
		const list = allMessages(thread)
			.flat()
			.map(({ id }) => id);
		expect(list).toHaveLength(2);
		remove(...ids.filter((_, index) => index % 4 === 1));
		expect(allConversations(box.id)).toEqual(rows);
		expect(
			allMessages(thread)
				.flat()
				.map(({ id }) => id),
		).toEqual(list);
	});
});

describe("pages", () => {
	it("walks 120 conversations of three milliseconds without a gap or a repeat", async () => {
		const box = await f.mailbox();
		box.seed(
			Array.from({ length: 120 }, (_, index) => ({ thread: `t${index}`, at: 1000 + (index % 3) })),
		);
		const pages = allConversations(box.id);
		expect(pages.map((page) => page.length)).toEqual([50, 50, 20]);
		const rows = pages.flat().map(({ id, lastMessageAt }) => ({ id, at: lastMessageAt ?? -1 }));
		expect(new Set(rows.map(({ id }) => id)).size).toBe(120);
		expect(rows.map(({ id }) => id)).toEqual(newestFirst(rows));
	});

	it("walks 120 messages of three milliseconds without a gap or a repeat", async () => {
		const box = await f.mailbox();
		const times = Array.from({ length: 120 }, (_, index) => 1000 + (index % 3));
		const ids = box.seed(times.map((at) => ({ thread: "a", at })));
		const pages = allMessages(onlyConversation(box));
		expect(pages.map((page) => page.length)).toEqual([50, 50, 20]);
		expect(pages.flat().map(({ id }) => id)).toEqual(
			newestFirst(ids.map((id, index) => ({ id, at: times[index] as number }))),
		);
	});

	it("ends without another page when exactly fifty rows are left", async () => {
		const box = await f.mailbox();
		box.seed([
			...Array.from({ length: 49 }, (_, index) => ({ thread: `t${index}`, at: index })),
			...Array.from({ length: 50 }, (_, index) => ({ thread: "a", at: 100 + index })),
		]);
		const [page, ...more] = allConversations(box.id);
		expect(page).toHaveLength(INBOX_PAGE_ITEMS);
		expect(more).toEqual([]);
		const conversationId = page?.[0]?.id as string;
		expect(allMessages(conversationId).map((rows) => rows.length)).toEqual([INBOX_PAGE_ITEMS]);
		const oldest = `0.${"0".repeat(26)}`;
		expect(conversations(box.id, oldest)).toEqual({
			accountId: box.id,
			conversations: [],
			nextBefore: null,
		});
		expect(messages(conversationId, oldest)).toEqual({
			conversationId,
			messages: [],
			nextBefore: null,
		});
	});

	it("loses nothing but the conversation that moved to the top when mail arrives", async () => {
		const box = await f.mailbox();
		box.seed(Array.from({ length: 70 }, (_, index) => ({ thread: `t${index}`, at: 1000 + index })));
		const first = conversations(box.id);
		box.seed([
			{ thread: "t5", at: 5000 },
			{ thread: "new", at: 5001 },
		]);
		const second = conversations(box.id, first.nextBefore);
		expect(second.nextBefore).toBeNull();
		const threads = [...first.conversations, ...second.conversations].map(
			(row) => (row as EmailConversation).threadId,
		);
		expect(threads).toEqual(
			Array.from({ length: 70 }, (_, index) => `t${69 - index}`).filter((name) => name !== "t5"),
		);
		expect(
			(conversations(box.id).conversations as EmailConversation[])
				.slice(0, 2)
				.map(({ threadId }) => threadId),
		).toEqual(["new", "t5"]);
	});

	it("cuts both pages by size and continues them", async () => {
		const box = await f.mailbox();
		const labels = Array.from({ length: 256 }, (_, index) => `${index}`.padEnd(256, "L"));
		const name = "\u{1F9A9}".repeat(200);
		const from = Array.from({ length: 90 }, (_, index) => ({
			address: `sender-${index}@example.invalid`,
			name,
		}));
		const at = Array.from({ length: 20 }, (_, index) => index + 1);
		box.seed(at.map((time) => ({ thread: `t${time}`, at: time, labels })));
		const rows = allConversations(box.id);
		expect(rows.map((page) => page.length)).toEqual([15, 5]);
		expect(rows.flat().map((row) => row.lastMessageAt)).toEqual(at.toReversed());

		const long = await f.mailbox();
		const ids = long.seed(at.map((time) => ({ thread: "a", at: time, mail: { from, to: from } })));
		const list = allMessages(onlyConversation(long));
		expect(list.length).toBeGreaterThan(1);
		expect(list.flat().map(({ id }) => id)).toEqual(ids.toReversed());
	});

	it("shortens the lists of one message that alone would fill a page, and says so", async () => {
		const box = await f.mailbox();
		const people = Array.from({ length: 120 }, (_, index) => ({
			address: `person-${index}@example.invalid`,
			name: "\u{1F9A9}".repeat(256),
		}));
		box.seed([{ thread: "a", at: 1, mail: { to: people, cc: people, bcc: people } }]);
		const [message] = messages(onlyConversation(box)).messages as EmailMessage[];
		expect(Buffer.byteLength(JSON.stringify(message))).toBeLessThanOrEqual(MAIL_ROW_BYTES);
		for (const list of ["to", "cc", "bcc"] as const) {
			expect(message?.[list].length).toBeGreaterThan(10);
			expect(message?.[`${list}Truncated`]).toBe(true);
		}
		expect(message?.from).toHaveLength(1);
		expect(message).not.toHaveProperty("fromTruncated");
	});

	it("decodes a bounded amount of mail for one page", async () => {
		const box = await f.mailbox();
		const untrustedHtml = "\u0001".repeat(600_000);
		box.seed([1, 2, 3, 4].map((at) => ({ thread: "a", at, mail: { untrustedHtml } })));
		expect(allMessages(onlyConversation(box)).map((page) => page.map((row) => row.sentAt))).toEqual(
			[[4, 3, 2], [1]],
		);
	});

	it("shortens file names before it withholds a body that is too large", async () => {
		const box = await f.mailbox();
		const attachments = Array.from({ length: 100 }, () => ({
			filename: "\u4E00".repeat(2000),
			mimeType: "text/plain",
			size: 1,
			sha256: "a".repeat(64),
		}));
		const removals = { hidden: 0, invisible: 0, quoted: 0, truncated: 0, uris: 0 };
		const body = (links: number) => ({
			text: "DYTEST body ".repeat(50),
			removals,
			links: Array.from({ length: links }, (_, index) => ({
				index: index + 1,
				host: `${index}.`.padEnd(3000, "h"),
			})),
			suspectedInstructions: true,
		});
		const [named, linked] = box.seed([
			{ thread: "a", at: 1, mail: { attachments, body: body(200) } },
			{ thread: "a", at: 2, mail: { attachments, body: body(400) } },
		]) as [string, string];
		const short = messageBody(named);
		expect(short.bodyRefusal).toBeNull();
		expect(short.body).toEqual(body(200));
		expect(short.attachments).toHaveLength(100);
		expect(short.attachments[0]?.filename?.length).toBeLessThan(2000);
		expect(messageBody(linked)).toMatchObject({
			bodyRefusal: "OUTPUT_LIMIT",
			body: { text: "", links: [], removals, suspectedInstructions: true },
		});
	});
});

describe("mail from before a new sign-in", () => {
	it.each([
		["the same access", "generation=2"],
		["another access", "generation=2,account_json=json_set(account_json,'$.mode','read_only')"],
	])("is shown as before, with %s", async (_, change) => {
		const box = await f.mailbox();
		const [first, second] = box.seed([
			{ thread: "a", at: 1 },
			{ thread: "a", at: 2 },
		]) as [string, string];
		f.session.store.write((tx) => {
			keepMessageHead(tx, first);
			tx.run("DELETE FROM main.content_parsed_messages WHERE message_id=?", [first]);
		});
		const list = conversations(box.id);
		const id = onlyConversation(box);
		const page = messages(id);
		const body = messageBody(second);
		changeAccount(box.id, change);
		expect(conversations(box.id)).toEqual(list);
		expect(messages(id)).toEqual(page);
		expect(messageBody(second)).toEqual(body);
	});
});

describe("what looks the same as an unknown id", () => {
	const nothing = (box: Mailbox, conversationId: string, messageId: string): void => {
		expect(get(messagesPath(conversationId))).toEqual(NOT_FOUND);
		expect(get(messagesPath(conversationId, `5.${newId()}`))).toEqual(NOT_FOUND);
		expect(get(bodyPath(messageId))).toEqual(NOT_FOUND);
		expect(box.id).toBeDefined();
	};
	const idsOf = (messageId: string): string =>
		f.session.store.read(
			(sql) =>
				sql.get<{ id: string }>(
					"SELECT conversation_id AS id FROM main.content_messages WHERE id=?",
					[messageId],
				)?.id,
		) as string;

	it("an id that the hub never gave out", async () => {
		const box = await f.mailbox();
		const [id] = box.seed([{ thread: "a", at: 1 }]) as [string];
		expect(get(conversationsPath(newId()))).toEqual(NOT_FOUND);
		nothing(box, newId(), newId());
		nothing(box, id, idsOf(id));
	});

	it("an account of another user and its mail", async () => {
		const box = await f.mailbox();
		const [id] = box.seed([{ thread: "a", at: 1 }]) as [string];
		const user = newId();
		box.give(user);
		expect(
			f.session.store.read((sql) =>
				sql.get("SELECT user_id AS user FROM main.content_parsed_messages WHERE message_id=?", [
					id,
				]),
			),
		).toEqual({ user });
		expect(get(conversationsPath(box.id))).toEqual(NOT_FOUND);
		nothing(box, idsOf(id), id);
	});

	it("a message that isn't parsed yet", async () => {
		const box = await f.mailbox();
		const [id, shown] = box.seed([
			{ thread: "a", at: 1, mail: false },
			{ thread: "b", at: 1 },
			{ thread: "b", at: 2, mail: false },
		]) as [string, string];
		nothing(box, idsOf(id), id);
		expect(messages(idsOf(shown)).messages.map((row) => row.id)).toEqual([shown]);
	});

	it("a message without a record of what delivered it", async () => {
		const box = await f.mailbox();
		const [id] = box.seed([{ thread: "a", at: 1 }]) as [string];
		const old = newId();
		f.session.store.write((tx) => {
			tx.run(
				`INSERT INTO main.content_messages(id,user_id,account_id,generation,provider_id,conversation_id,internal_date,label_json,size_bytes,state,direction,received_at,ingress_source_id)
 SELECT ?,user_id,account_id,generation,'DYTEST-old',conversation_id,2,label_json,size_bytes,state,direction,NULL,NULL FROM main.content_messages WHERE id=?`,
				[old, id],
			);
			tx.run(
				`INSERT INTO main.content_parsed_messages(message_id,account_id,generation,user_id,plugin_instance_id,mode,provider_id,thread_id,account_digest,metadata_digest,source_cursor,source_revision,raw_ref,raw_sha256,raw_bytes,parsed_json,parsed_digest,scope_token,cleaned_body,association)
 SELECT ?,account_id,generation,user_id,plugin_instance_id,mode,'DYTEST-old',thread_id,account_digest,metadata_digest,source_cursor,source_revision,raw_ref,raw_sha256,raw_bytes,parsed_json,parsed_digest,scope_token,cleaned_body,association FROM main.content_parsed_messages WHERE message_id=?`,
				[old, id],
			);
		});
		expect(get(bodyPath(old))).toEqual(NOT_FOUND);
		expect(messages(onlyConversation(box)).messages.map((row) => row.id)).toEqual([id]);
	});

	it.each([
		[
			"for another plugin instance of the account",
			async ({ id }: Mailbox) => {
				const plugin = newId();
				changeAccount(
					id,
					`plugin_instance_id='${plugin}',account_json=json_set(account_json,'$.pluginInstanceId','${plugin}')`,
				);
			},
		],
		["in an earlier copy of the mailbox", (box: Mailbox) => box.renewEmpty()],
	])("mail that was stored %s", async (_, change) => {
		const box = await f.mailbox();
		const [id] = box.seed([{ thread: "a", at: 1 }]) as [string];
		const conversationId = onlyConversation(box);
		await change(box);
		expect(conversations(box.id)).toEqual({
			accountId: box.id,
			conversations: [],
			nextBefore: null,
		});
		nothing(box, conversationId, id);
	});

	it.each([
		["disconnecting", "account_json=json_set(account_json,'$.status','disconnecting')"],
		[
			"past its deletion time",
			"account_json=json_set(account_json,'$.status','credential_lost','$.deletionDeadline',1)",
		],
	])("mail of an account that is %s", async (_, change) => {
		const box = await f.mailbox();
		const [id] = box.seed([{ thread: "a", at: 1 }]) as [string];
		const conversationId = onlyConversation(box);
		changeAccount(box.id, change);
		expect(conversations(box.id).conversations).toEqual([]);
		nothing(box, conversationId, id);
	});

	it("a deleted account and its mail", async () => {
		const box = await f.mailbox();
		const [id] = box.seed([{ thread: "a", at: 1 }]) as [string];
		const conversationId = onlyConversation(box);
		changeAccount(box.id, "account_json=NULL");
		expect(get(conversationsPath(box.id))).toEqual(NOT_FOUND);
		nothing(box, conversationId, id);
	});

	it("any mail while the hub has not synced yet", async () => {
		const plain = await openNativeApi();
		const { peer } = await bootstrap(plain.native);
		const { seedAccounts } = await import("./native-api-fixture.ts");
		const [accountId] = seedAccounts(plain, 1) as [string];
		const empty = createNativeApiRouter(plain.session);
		const page = empty.dispatch(peer, "GET", conversationsPath(accountId), undefined);
		expect(JSON.parse(Buffer.from(page.body).toString("utf8"))).toEqual({
			accountId,
			conversations: [],
			nextBefore: null,
		});
		for (const path of [messagesPath(newId()), bodyPath(newId())])
			expect(empty.dispatch(peer, "GET", path, undefined).status).toBe(404);
	});
});

describe("accounts and rights", () => {
	it.each([
		["is paused", "'$.status','paused'"],
		[
			"lost its credentials",
			`'$.status','credential_lost','$.deletionDeadline',${Date.now() + 86_400_000}`,
		],
	])("still shows what is stored for an account that %s", async (_, change) => {
		const box = await f.mailbox();
		const [id] = box.seed([{ thread: "a", at: 1 }]) as [string];
		changeAccount(box.id, `account_json=json_set(account_json,${change})`);
		expect(messages(onlyConversation(box)).messages.map((row) => row.id)).toEqual([id]);
		expect(messageBody(id).messageId).toBe(id);
	});

	it("refuses an account that isn't e-mail", () => {
		expect(get(conversationsPath(f.chat()))).toEqual(UNAVAILABLE);
	});

	it.each([
		["content", "parsed_json=replace(parsed_json,'DYTEST subject','DYTEST forged!')"],
		["message", `metadata_digest='${"f".repeat(64)}'`],
		["raw bytes", `raw_sha256='${"f".repeat(64)}'`],
		["provider id", "provider_id='DYTEST-other'"],
	])("refuses stored mail whose %s doesn't match any more", async (_, change) => {
		const box = await f.mailbox();
		const [id] = box.seed([{ thread: "a", at: 1 }]) as [string];
		const conversationId = onlyConversation(box);
		f.session.store.write((tx) =>
			tx.run(`UPDATE main.content_parsed_messages SET ${change} WHERE message_id=?`, [id]),
		);
		for (const path of [conversationsPath(box.id), messagesPath(conversationId), bodyPath(id)])
			expect(get(path)).toEqual(UNAVAILABLE);
	});

	it("refuses a device without the right to read, and another user", async () => {
		const box = await f.mailbox();
		const [id] = box.seed([{ thread: "a", at: 1 }]) as [string];
		const paths = [conversationsPath(box.id), messagesPath(onlyConversation(box)), bodyPath(id)];
		for (const path of paths) expect(get(path, unconfirmed.peer)).toEqual(FORBIDDEN);
		for (const path of paths) expect(get(path).status).toBe(200);
		userId = newId();
		for (const path of paths) expect(get(path)).toEqual(FORBIDDEN);
	});

	it("refuses a device that is revoked during the read, and afterwards", async () => {
		const g = await openMailApi();
		const { peer, ...rest } = await bootstrap(g.native);
		const deviceId = idOf({ peer, ...rest } as TestDevice);
		const box = await g.mailbox();
		const [id] = box.seed([{ thread: "a", at: 1 }]) as [string];
		const routes = createNativeApiRouter(g.session);
		const status = (path: string): number => routes.dispatch(peer, "GET", path, undefined).status;
		expect(status(bodyPath(id))).toBe(200);
		let revoked = 0;
		beforeRead = () => {
			if (revoked++ > 0) return;
			g.session.store.write((tx) =>
				tx.run("UPDATE main.devices SET revoked_at=? WHERE id=?", [Date.now(), deviceId]),
			);
		};
		expect(status(bodyPath(id))).toBe(403);
		expect(revoked).toBeGreaterThan(0);
		beforeRead = undefined;
		for (const path of [conversationsPath(box.id), messagesPath(newId()), bodyPath(id)])
			expect(status(path)).toBe(403);
	});
});

describe("requests", () => {
	const id = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
	const before = `1.${id}`;
	const wrongIds = [id.slice(1), `${id}0`, id.toLowerCase(), `8${id.slice(1)}`, `${id.slice(1)}U`];
	const wrongCursors = [
		"",
		id,
		`.${id}`,
		`-1.${id}`,
		`01.${id}`,
		`1.${id}0`,
		`1.${id.toLowerCase()}`,
		`9007199254740992.${id}`,
		`1.${id}.1`,
		`1e3.${id}`,
	];
	it.each([
		"/api/v1/conversations",
		"/api/v1/conversations?",
		conversationsPath(""),
		...wrongIds.flatMap((value) => [
			conversationsPath(value),
			messagesPath(value),
			bodyPath(value),
		]),
		...wrongCursors.flatMap((value) => [
			`${conversationsPath(id)}&before=${value}`,
			`${messagesPath(id)}?before=${value}`,
		]),
		`/api/v1/conversations?before=${before}&accountId=${id}`,
		`${conversationsPath(id)}&accountId=${id}`,
		`${conversationsPath(id, before)}&before=${before}`,
		`${conversationsPath(id)}&limit=5`,
		`${conversationsPath(id)}&`,
		`${conversationsPath(id)}#`,
		`${conversationsPath(id)}%20`,
		`/api/v1/conversations?accountId=%30${id.slice(1)}`,
		`${messagesPath(id)}?`,
		`${messagesPath(id)}?after=${before}`,
		`${messagesPath(id, before)}&before=${before}`,
		`${bodyPath(id)}?`,
		`${bodyPath(id)}?before=${before}`,
		bodyPath(id.repeat(8)),
	])("refuses %j before anything is read", (path) => {
		expect(get(path)).toEqual(INVALID);
	});

	it("takes only a GET without a body", () => {
		for (const path of [conversationsPath(id), messagesPath(id), bodyPath(id)]) {
			for (const method of ["POST", "PUT", "DELETE", "HEAD", "get"])
				expect(router.dispatch(owner.peer, method, path, undefined).status).toBe(400);
			expect(router.dispatch(owner.peer, "GET", path, new Uint8Array()).status).toBe(400);
			expect(get(path)).toEqual(NOT_FOUND);
		}
	});

	it.each([
		"/api/v1/conversationsX",
		"/api/v1/conversations/",
		`/api/v1/conversations/?accountId=${id}`,
		`/api/v1/conversations/${id}`,
		`/api/v1/conversations/${id}/drafts`,
		`/api/v1/conversations//${id}/messages`,
		messagesPath(""),
		`${messagesPath(id)}/`,
		"/api/v1/messages",
		"/api/v1/messages-old",
		"/api/v2/messages",
		`/api/v1/messages/${id}`,
		bodyPath(""),
		`${bodyPath(id)}/`,
		`${bodyPath(id)}\n`,
	])("leaves %j to other routes", (path) => {
		// A path of the mail reads would refuse this method itself.
		expect(router.dispatch(owner.peer, "POST", path, undefined).status).toBe(404);
		expect(get(path)).toEqual(NOT_FOUND);
	});
});
