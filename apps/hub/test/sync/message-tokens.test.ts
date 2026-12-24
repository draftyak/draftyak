import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SqlReader } from "../../src/store/store.ts";
import type { Mailbox, MailboxParts } from "../drafts/mailbox-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ChatRoom } from "../outbox/chat-room-fixture.ts";

requireLoopbackNetworkGuard();
const [
	{ newId },
	{ CONTENT_NAMESPACES, HUB_NAMESPACES },
	{ heldElsewhere, storeMessageTokens },
	{ bootstrap, closeFixture, fixture, owner },
	{ mailbox, storeChatMessage },
	{ chatRoom, messageChange },
	{ emailMessage, fixture: parsedFixture },
] = await Promise.all([
	import("../../src/kernel/ids.ts"),
	import("../../src/kernel/namespaces.ts"),
	import("../../src/sync/message-tokens.ts"),
	import("../authz/native-fixture.ts"),
	import("../drafts/mailbox-fixture.ts"),
	import("../outbox/chat-room-fixture.ts"),
	import("./parsed-fixture.ts"),
]);

type Native = Awaited<ReturnType<typeof fixture>>;
const own = Object.fromEntries(
	Object.entries(HUB_NAMESPACES).filter(([name]) => !["audit", "core", "devices"].includes(name)),
);
const partsOf = (native: Native): MailboxParts => ({
	store: native.store,
	audit: native.audit,
	devices: native.registry,
	key: native.key,
	ownerUserId: owner(native),
});
const tokensOf = (native: Native, table: string, messageId: string): readonly string[] =>
	native.store
		.read((sql) =>
			sql.all<{ token: string }>(
				`SELECT token FROM main.${table} WHERE message_id=? ORDER BY token`,
				[messageId],
			),
		)
		.map(({ token }) => token);

let native: Native;
let box: Mailbox;
let chat: ChatRoom;
beforeAll(async () => {
	native = await fixture({ ...own, ...CONTENT_NAMESPACES });
	await bootstrap(native);
	box = mailbox(partsOf(native));
	chat = chatRoom(partsOf(native));
}, 60_000);
afterAll(async () => {
	box?.destroy();
	if (native) await closeFixture(native);
});
const held = (text: string, accountId = box.account.id, conversationId: string | null = null) =>
	native.store.read((sql) => heldElsewhere(sql, { accountId, conversationId }, text));
let sent = 0;
const say = (text: string): string => {
	const ts = `17000000${String(++sent).padStart(2, "0")}.000100`;
	chat.apply(messageChange(ts, { text }));
	return ts;
};

describe("what another conversation holds", () => {
	const FORMS = [
		"@",
		"@!",
		"'@'",
		"\u201c@\u201d",
		"**@**",
		"@\u2026",
		"/@/",
		"<mailto:@|@>",
		"@...",
	];
	const written = (form: string, address: string) => form.replaceAll("@", address);

	it.each(["mail", "chat"])(
		"includes an address, whatever punctuation touches it (%s)",
		async (kind) => {
			for (const [index, form] of FORMS.entries()) {
				const address = `${kind}.${index}@example.invalid`;
				if (kind === "mail") await box.receive({ body: `Ask ${written(form, address)}` });
				else say(`Ask ${written(form, address)}`);
				for (const mine of FORMS)
					expect(held(written(mine, address)), `${form} ${mine}`).toBe(true);
				for (const other of [`${index}@example.invalid`, `x${address}`, `${address}.org`])
					expect(held(other), other).toBe(false);
			}
		},
	);
	it("compares neither case nor invisible characters", () => {
		say("Ask Kim.D\u00f6e@Case.Example.INVALID or 55\u200b5000\u20607");
		expect(held("kim.do\u0308e@case.example.invalid")).toBe(true);
		expect(held("KIM.D\u00d6\u200bE@CASE.example.invalid")).toBe(true);
		expect(held("Room 5550007")).toBe(true);
	});
	it("includes whole numbers of six or more digits, however long", () => {
		const long = "7".repeat(400);
		say(`Order X471108Y, 47110 and ${long}`);
		expect(held("No 471108")).toBe(true);
		expect(held(long)).toBe(true);
		for (const other of ["47110", "4711081", long.slice(1), "nothing"])
			expect(held(other), other).toBe(false);
	});
	it("includes what a mail holds besides the imitation of a link", async () => {
		await box.receive({ body: "See [link javascript:x 5: a.example.invalid] Case 5550001112225" });
		expect(held("Case 5550001112225")).toBe(true);
		expect(held("Case 5550001112226")).toBe(false);
	});
	it("isn't what another user's messages hold, unless the draft's account is unknown", () => {
		storeChatMessage(native.store, newId(), "Desk 8080112233");
		expect(held("Desk 8080112233")).toBe(false);
		expect(held("Desk 8080112233", newId())).toBe(true);
	});
	it("excludes the draft's own thread and nothing else", () => {
		const [mine, theirs] = [say("Desk 8080112244"), say("Desk 8080112255")];
		const conversation = chat.conversation(mine);
		expect(held("Desk 8080112244", chat.account.id, conversation)).toBe(false);
		expect(held("Desk 8080112255", chat.account.id, conversation)).toBe(true);
		expect(held("Desk 8080112244", chat.account.id, chat.conversation(theirs))).toBe(true);
		expect(held("Desk 8080112244", chat.account.id, newId())).toBe(true);
	});
	it("is found through the index alone", () => {
		const empty = new Database(":memory:");
		try {
			for (const folder of [
				HUB_NAMESPACES.accounts,
				CONTENT_NAMESPACES.content,
				CONTENT_NAMESPACES.chatcontent,
			])
				for (const name of readdirSync(folder))
					if (/^0001_|_message_tokens/.test(name))
						empty.exec(readFileSync(path.join(folder, name), "utf8"));
			const steps: string[] = [];
			const get = (query: string, params: readonly unknown[]): undefined => {
				for (const row of empty.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params))
					steps.push((row as { detail: string }).detail);
			};
			const draft = { accountId: newId(), conversationId: newId() };
			expect(heldElsewhere({ get } as unknown as SqlReader, draft, "No 471108")).toBe(false);
			expect(steps.filter((step) => step.includes("_message_tokens_token"))).toHaveLength(2);
			expect(steps.filter((step) => /^SCAN (?!found)/.test(step))).toEqual([]);
		} finally {
			empty.close();
		}
	});
});

describe("a message's addresses and numbers", () => {
	it("stay while its text waits to be read again, and go with the message", async () => {
		const mail = await box.receive({ body: "Ticket 9090112233" });
		const stored = () => tokensOf(native, "content_message_tokens", mail.messageId);
		box.unparse(mail);
		expect(held("Ticket 9090112233")).toBe(true);
		await box.reparse(mail, { body: "Ticket 9090112244" });
		expect(stored()).toEqual(["9090112244"]);
		box.remove(mail);
		expect(held("Ticket 9090112244")).toBe(false);
		expect(stored()).toEqual([]);
	});
	it("are filled in when a chat message without them is stored again", () => {
		const ts = say("Desk 9090112255");
		const conversationId = chat.conversation(ts);
		native.store.write((tx) =>
			tx.run(
				`UPDATE main.chatcontent_message_tokens SET token='?' WHERE message_id=
 (SELECT id FROM main.chatcontent_messages WHERE conversation_id=?)`,
				[conversationId],
			),
		);
		expect(held("Any 9191919191")).toBe(true);
		chat.apply(messageChange(ts, { text: "Desk 9090112255" }));
		expect(held("Any 9191919191")).toBe(false);
		expect(held("Desk 9090112255")).toBe(true);
	});
});

describe("messages stored before their addresses and numbers were", () => {
	const dirs: string[] = [];
	/** The namespace's folder as it was before the table, and what adds the table. */
	function before(folder: string): { readonly dir: string; add(): void } {
		const dir = mkdtempSync(path.join(tmpdir(), "draftyak-message-tokens-"));
		dirs.push(dir);
		const files = readdirSync(folder);
		const last = files.find((name) => name.endsWith("_message_tokens.sql"));
		if (last === undefined) throw new Error("DYTEST migration missing");
		for (const name of files)
			if (name < last) copyFileSync(path.join(folder, name), path.join(dir, name));
		return { dir, add: () => copyFileSync(path.join(folder, last), path.join(dir, last)) };
	}
	afterAll(() => {
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("count for every address and number until they are read again", async () => {
		const [mails, chats] = [
			before(CONTENT_NAMESPACES.content),
			before(CONTENT_NAMESPACES.chatcontent),
		];
		const older = await fixture({
			...own,
			content: mails.dir,
			chatcontent: chats.dir,
			rawcontent: CONTENT_NAMESPACES.rawcontent,
		});
		let olderBox: Mailbox | undefined;
		try {
			await bootstrap(older);
			const user = owner(older);
			olderBox = mailbox(partsOf(older));
			const { account } = olderBox;
			const [conversation, mail, thread, message, deleted] = [
				newId(),
				newId(),
				newId(),
				newId(),
				newId(),
			];
			older.store.write((tx) => {
				tx.run(
					"INSERT INTO main.content_conversations(id,user_id,account_id,generation,provider_id) VALUES(?,?,?,1,'T1')",
					[conversation, user, account.id],
				);
				tx.run(
					"INSERT INTO main.content_messages(id,user_id,account_id,generation,provider_id,conversation_id,internal_date,label_json) VALUES(?,?,?,1,'M1',?,1,'[]')",
					[mail, user, account.id, conversation],
				);
				tx.run(
					"INSERT INTO main.chatcontent_threads(id,account_id,generation,user_id,channel_id,thread_ts,revision) VALUES(?,?,1,?,'C1','1.1',1)",
					[thread, account.id, user],
				);
				tx.run(
					"INSERT INTO main.chatcontent_messages(id,account_id,generation,user_id,channel_id,ts,thread_ts,conversation_id,sent_at,deleted,payload_json,payload_sha256) VALUES(?,?,1,?,'C1','1.1','1.1',?,1,0,'{}',?)",
					[message, account.id, user, thread, "0".repeat(64)],
				);
				tx.run(
					"INSERT INTO main.chatcontent_messages(id,account_id,generation,user_id,channel_id,ts,deleted) VALUES(?,?,1,?,'C1','1.2',1)",
					[deleted, account.id, user],
				);
			});
			mails.add();
			chats.add();
			expect(await older.store.migrate("content")).toHaveLength(1);
			expect(await older.store.migrate("chatcontent")).toHaveLength(1);
			expect(tokensOf(older, "content_message_tokens", mail)).toEqual(["?"]);
			expect(tokensOf(older, "chatcontent_message_tokens", message)).toEqual(["?"]);
			expect(tokensOf(older, "chatcontent_message_tokens", deleted)).toEqual([]);

			const heldThen = (text: string, conversationId: string | null = null) =>
				older.store.read((sql) =>
					heldElsewhere(sql, { accountId: account.id, conversationId }, text),
				);
			for (const text of ["No 123456", "Ask kim@example.invalid"])
				expect(heldThen(text)).toBe(true);
			expect(heldThen("No 12345 and no address")).toBe(false);
			older.store.write((tx) => storeMessageTokens(tx, "chat", message, "Desk 654321"));
			expect(heldThen("No 123456")).toBe(true);
			expect(heldThen("No 123456", conversation)).toBe(false);
			older.store.write((tx) => storeMessageTokens(tx, "mail", mail, "Ticket 765432"));
			expect(["123456", "654321", "765432"].map((text) => heldThen(text))).toEqual([
				false,
				true,
				true,
			]);
		} finally {
			olderBox?.destroy();
			await closeFixture(older);
		}
	});
});

describe("an account's purge", () => {
	it("removes at most 500 of them at once, each before its message", async () => {
		const f = await parsedFixture();
		try {
			const COUNTS = `SELECT (SELECT count(*) FROM main.content_messages) AS messages,
 (SELECT count(*) FROM main.content_message_tokens) AS tokens`;
			const counts = () =>
				f.store.read((sql) => sql.get<{ messages: number; tokens: number }>(COUNTS));
			f.apply(["a", "b", "c"].map((name) => emailMessage(`DYTEST-${name}`)));
			const numbers = Array.from({ length: 600 }, (_, index) => 100_000 + index).join(" ");
			f.store.write((tx) => {
				const messages = tx.all<{ id: string }>(
					"SELECT id FROM main.content_messages ORDER BY provider_id",
				);
				for (const [index, { id }] of messages.entries())
					storeMessageTokens(tx, "mail", id, index === 2 ? "" : numbers);
			});
			expect(counts()).toEqual({ messages: 3, tokens: 1200 });
			f.database.write((scope) =>
				f.accounts.replace(scope, { ...f.account, status: "disconnecting" }, 1),
			);
			const ref = f.ref({ generation: 2 });
			const steps: unknown[] = [];
			let lease: ReturnType<typeof f.lease> | null = f.lease(newId(), "retention");
			while (lease !== null && steps.length < 10) {
				const current: ReturnType<typeof f.lease> = lease;
				const progress: ReturnType<typeof f.metadata.purge> = f.database.write((scope) =>
					f.metadata.purge(scope, current, ref),
				);
				steps.push(counts());
				lease = progress.lease;
			}
			expect(steps).toEqual([
				{ messages: 2, tokens: 700 },
				{ messages: 1, tokens: 200 },
				{ messages: 0, tokens: 0 },
			]);
		} finally {
			await f.cleanup();
		}
	});
});
