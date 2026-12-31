import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type ParsedMail, parseMail } from "@draftyak/content";
import type {
	BlobRef,
	EmailMessageChange,
	NormalizedChange,
} from "@draftyak/protocol/normalized-change";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NativeParsedError, type NativeParsedRecord } from "../../src/sync/parsed.ts";
import { emailMessage, fixture, type NativeParsedFixture } from "./parsed-fixture.ts";

const [{ CONTENT_MIGRATIONS }, { clearRemovedTexts }, { NativeThreadReader }] = await Promise.all([
	import("../../src/sync/apply.ts"),
	import("../../src/sync/removed-texts.ts"),
	import("../../src/sync/thread.ts"),
]);

const sha = (value: string): string => createHash("sha256").update(value).digest("hex");

/** One received mail and a word that only its text holds. */
interface Received {
	readonly change: EmailMessageChange;
	readonly messageId: string;
	readonly raw: BlobRef;
	readonly mail: ParsedMail;
	readonly word: string;
}
interface Stored extends Received {
	readonly record: NativeParsedRecord;
}
let count = 0;

async function receive(f: NativeParsedFixture): Promise<Received> {
	const word = `keepword${++count}`;
	const change: EmailMessageChange = {
		...emailMessage(`DYTEST-${word}`),
		threadId: `DYTEST-thread-${word}`,
		labelIds: ["INBOX", "UNREAD"],
	};
	f.apply([change]);
	const row = f.store.read((sql) =>
		sql.get<{ id: string }>("SELECT id FROM main.content_messages WHERE provider_id=?", [
			change.providerId,
		]),
	);
	if (!row) throw new Error("DYTEST received message missing");
	const bytes = new TextEncoder().encode(
		`From: sender@example.invalid\r\nTo: ${f.account.address}\r\nSubject: DYTEST kept\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nDYTEST ${word}`,
	);
	const raw = await f.project(bytes);
	const mail = await parseMail(bytes, { provider: "generic", ownerAddresses: [f.account.address] });
	return { change, messageId: row.id, raw, mail, word };
}
function parse(
	f: NativeParsedFixture,
	{ messageId, raw }: Pick<Received, "messageId" | "raw">,
	mail: ParsedMail,
): NativeParsedRecord {
	const source = f.capture(messageId, raw);
	for (let pass = 0; pass < 2; pass++) f.scan(source).fill(0);
	try {
		return f.database.write((scope) => f.model.commit(scope, source, mail));
	} catch (error) {
		f.database.write((scope) => f.model.abandon(scope, source));
		throw error;
	}
}
async function store(f: NativeParsedFixture): Promise<Stored> {
	const received = await receive(f);
	return { ...received, record: parse(f, received, received.mail) };
}

/** What every read says about a mail: by its id, in its thread and in a search for its word. */
function reads(f: NativeParsedFixture, { messageId, word }: Received, threadId: string) {
	const thread = new NativeThreadReader(f.database, f.metadata, f.model);
	return f.database.write((scope) => ({
		read: f.model.read(scope, f.ref(), messageId),
		thread: thread.read(scope, f.ref(), threadId).messages,
		search: f.model.search(scope, f.ref(), word).records,
	}));
}
const kept = (record: NativeParsedRecord) => ({ read: record, thread: [record], search: [record] });
const GONE = { read: undefined, thread: [], search: [] };

const relabel = ({ change }: Received, labelIds: string[], threadId = change.threadId) =>
	({
		kind: "email.labels",
		providerId: change.providerId,
		threadId,
		labelIds,
	}) satisfies NormalizedChange;
function labels(f: NativeParsedFixture, { messageId }: Received): readonly string[] | undefined {
	const messages = f.database.write((scope) => f.metadata.messages(scope, f.ref()));
	return messages.find((message) => message.id === messageId)?.labelIds;
}
const staleRows = (f: NativeParsedFixture): number =>
	f.database.write((scope) => f.model.cleanup(scope, f.ref()).deleted);
const indexed = (f: NativeParsedFixture, word: string): number | undefined =>
	f.store.read(
		(sql) =>
			sql.get<{ n: number }>(
				"SELECT count(*) AS n FROM main.content_parsed_fts WHERE content_parsed_fts MATCH ?",
				[word],
			)?.n,
	);
const storedRaw = (f: NativeParsedFixture, messageId: string): BlobRef | undefined =>
	f.database.write((scope) => f.model.storedRaw(scope, f.ref(), messageId));

let f: NativeParsedFixture;
beforeAll(async () => {
	f = await fixture();
}, 60_000);
afterAll(async () => {
	await f?.cleanup();
});

describe("a stored text", () => {
	it.each([
		["is read", ["INBOX"]],
		["is archived", ["UNREAD"]],
		["gets a star", ["INBOX", "STARRED", "UNREAD"]],
		["loses every label", []],
	])(
		"stays when its mail %s, and when a rescan reports the mail again",
		async (_name, labelIds) => {
			const mail = await store(f);
			f.apply([relabel(mail, labelIds)]);
			expect(labels(f, mail)).toEqual(labelIds);
			expect(reads(f, mail, mail.change.threadId)).toEqual(kept(mail.record));
			f.apply([mail.change]);
			expect(labels(f, mail)).toEqual(mail.change.labelIds);
			expect(reads(f, mail, mail.change.threadId)).toEqual(kept(mail.record));
			expect(staleRows(f)).toBe(0);
		},
	);

	it("stays through several label changes in one page", async () => {
		const [first, second] = [await store(f), await store(f)];
		f.apply([
			relabel(first, ["INBOX"]),
			relabel(second, []),
			relabel(first, ["INBOX", "STARRED"]),
			relabel(first, ["STARRED"]),
		]);
		expect([labels(f, first), labels(f, second)]).toEqual([["STARRED"], []]);
		for (const mail of [first, second])
			expect(reads(f, mail, mail.change.threadId)).toEqual(kept(mail.record));
	});

	it("goes with the one mail that moves, in a page that also changes labels", async () => {
		const [labelled, moved] = [await store(f), await store(f)];
		const elsewhere = `${moved.change.threadId}-elsewhere`;
		f.apply([
			relabel(labelled, ["INBOX"]),
			relabel(moved, ["INBOX"]),
			relabel(moved, ["INBOX", "STARRED"], elsewhere),
			relabel(moved, ["STARRED"], elsewhere),
		]);
		expect(reads(f, labelled, labelled.change.threadId)).toEqual(kept(labelled.record));
		for (const threadId of [moved.change.threadId, elsewhere])
			expect(reads(f, moved, threadId)).toEqual(GONE);
		expect(labels(f, moved)).toEqual(["STARRED"]);
		expect(indexed(f, moved.word)).toBe(0);

		// Its bytes are still here, so it needs no second download.
		const raw = storedRaw(f, moved.messageId);
		expect(raw).toEqual(moved.record.raw);
		const again = parse(f, { ...moved, raw: raw ?? expect.unreachable() }, moved.mail);
		expect(again).toMatchObject({ threadId: elsewhere, mail: moved.record.mail });
		expect(again.conversationId).not.toBe(moved.record.conversationId);
		expect(reads(f, moved, elsewhere)).toEqual(kept(again));
	});

	it.each<[string, (change: EmailMessageChange) => EmailMessageChange, boolean]>([
		["date", (change) => ({ ...change, internalDate: change.internalDate + 1 }), true],
		["size, like the way to its bytes", (change) => ({ ...change, sizeBytes: 124 }), false],
	])("goes with another %s", async (_name, other, bytesStay) => {
		const mail = await store(f);
		f.apply([other(mail.change)]);
		expect(reads(f, mail, mail.change.threadId)).toEqual(GONE);
		expect(indexed(f, mail.word)).toBe(0);
		expect(storedRaw(f, mail.messageId)).toEqual(bytesStay ? mail.raw : undefined);
	});

	it("stays with its known size when a page reports the mail without one", async () => {
		const mail = await store(f);
		const { sizeBytes, ...unsized } = mail.change;
		f.apply([{ ...unsized, labelIds: ["INBOX"] }]);
		expect(reads(f, mail, mail.change.threadId)).toEqual(kept(mail.record));
		expect(storedRaw(f, mail.messageId)).toEqual(mail.raw);
		const stored = f.database
			.write((scope) => f.metadata.messages(scope, f.ref()))
			.find(({ id }) => id === mail.messageId);
		expect(stored).toMatchObject({ sizeBytes, labelIds: ["INBOX"] });
	});

	it("goes with its deleted mail, together with the way to its bytes", async () => {
		const mail = await store(f);
		expect(indexed(f, mail.word)).toBe(1);
		f.apply([{ kind: "email.deleted", providerId: mail.change.providerId }]);
		expect(reads(f, mail, mail.change.threadId)).toEqual(GONE);
		expect(indexed(f, mail.word)).toBe(0);
		expect(storedRaw(f, mail.messageId)).toBeUndefined();
	});

	it("is replaced by another result for the same mail", async () => {
		const mail = await store(f);
		f.apply([relabel(mail, ["INBOX"])]);
		const word = `${mail.word}replaced`;
		const body = { ...mail.mail.body, text: `DYTEST ${word}` };
		const record = parse(f, mail, { ...mail.mail, body });
		expect(reads(f, { ...mail, word }, mail.change.threadId)).toEqual(kept(record));
		expect(indexed(f, mail.word)).toBe(0);
	});

	it("depends on every column of its message but the labels, the bytes and the kept head", async () => {
		const mail = await store(f);
		const { row, trigger } = f.store.read((sql) => ({
			row: sql.get<object>("SELECT * FROM main.content_messages WHERE id=?", [mail.messageId]),
			trigger: sql.get<{ sql: string }>(
				"SELECT sql FROM main.sqlite_schema WHERE name='content_parsed_invalidate_update'",
			)?.sql,
		}));
		// Its body names the size again, which would hide a size that no longer decides.
		const [condition] = trigger?.split("\nBEGIN\n") ?? [];
		const decided = (name: string) => condition?.includes(`NEW.${name} IS NOT OLD.${name}`);
		expect(Object.keys(row ?? {}).filter((name) => !decided(name))).toEqual([
			"label_json",
			"raw_ref",
			"head_json",
		]);
		// No page changes a mail's provider id, but nothing may keep the text if something does.
		f.store.write((sql) => {
			sql.run("UPDATE main.content_messages SET provider_id=provider_id||'x' WHERE id=?", [
				mail.messageId,
			]);
			clearRemovedTexts(sql);
		});
		expect(indexed(f, mail.word)).toBe(0);
	});

	it("leads to its bytes only while they are stored", async () => {
		const received = await receive(f);
		expect(storedRaw(f, received.messageId)).toBeUndefined();
		parse(f, received, received.mail);
		expect(storedRaw(f, received.messageId)).toEqual(received.raw);
		f.store.write((sql) =>
			sql.run("UPDATE main.rawcontent_objects SET state='discarding',sha256='' WHERE id=?", [
				received.raw.ref,
			]),
		);
		expect(storedRaw(f, received.messageId)).toBeUndefined();
	});
});

describe("the text of a body", () => {
	const withText = (mail: ParsedMail, text: string): ParsedMail => ({
		...mail,
		body: { ...mail.body, text },
	});

	it.each([
		["a", "one byte"],
		["\u{1f42e}", "four bytes"],
	])("may have 40,000 characters of %s (%s each)", async (character) => {
		const mail = await receive(f);
		const text = character.repeat(40_000);
		const record = parse(f, mail, withText(mail.mail, text));
		expect(record.mail.body.text === text).toBe(true);
		const read = f.database.write((scope) => f.model.read(scope, f.ref(), mail.messageId));
		expect(read?.mail.body.text === text).toBe(true);
	});

	it.each([
		["one character too many", "a".repeat(40_001)],
		["one four-byte character too many", "\u{1f42e}".repeat(40_001)],
		["the first half of a pair", `DYTEST ${String.fromCharCode(0xd83d)} text`],
		["the second half of a pair", `DYTEST ${String.fromCharCode(0xdc2e)} text`],
		["a NUL", `DYTEST ${String.fromCharCode(0)} text`],
		["a NUL before too many characters", `${String.fromCharCode(0)}${"a".repeat(40_000)}`],
	])("is refused with %s, and the stored text stays", async (_name, text) => {
		const mail = await store(f);
		expect(() => parse(f, mail, withText(mail.mail, text))).toThrow(NativeParsedError);
		expect(reads(f, mail, mail.change.threadId)).toEqual(kept(mail.record));
	});

	it("has its limits in the column too", async () => {
		const { messageId } = await store(f);
		const write = (text: string) =>
			f.store.write((sql) =>
				sql.run("UPDATE main.content_parsed_messages SET cleaned_body=? WHERE message_id=?", [
					text,
					messageId,
				]),
			);
		expect(write("a".repeat(40_000)).changes).toBe(1);
		expect(() => write("a".repeat(40_001))).toThrow();
	});
});

describe("a text stored before the labels were left out", () => {
	const FILE = "0007_keep_parsed.sql";
	const files = readdirSync(CONTENT_MIGRATIONS);
	const later = files.filter((name) => name >= FILE);
	const dir = mkdtempSync(path.join(tmpdir(), "draftyak-keep-parsed-"));
	let old: NativeParsedFixture;
	let mails: readonly Received[];

	/** The row that the hub wrote then, with a digest over everything that a message had. */
	function storeThen({ messageId, raw, mail }: Received): void {
		const account = old.database.write(
			(scope) => old.accounts.get(scope, old.account.userId, old.account.id)?.account,
		);
		const accountDigest = sha(JSON.stringify(account));
		const hex = (value: string) => Buffer.from(value).toString("hex");
		const { accountId, pluginInstanceId, mode } = old.ref();
		const userId = old.account.userId;
		const token = [
			"dyparsedv1",
			hex(userId),
			hex(accountId),
			"1",
			hex(pluginInstanceId),
			hex(mode),
		];
		const json = JSON.stringify(mail);
		old.store.write((sql) => {
			const message = sql.get<{ providerId: string; threadId: string }>(
				`SELECT m.id AS messageId,m.provider_id AS providerId,c.provider_id AS threadId,
 m.conversation_id AS conversationId,m.internal_date AS internalDate,m.label_json AS labelJson,
 m.size_bytes AS sizeBytes,m.ingress_source_id AS ingressSourceId,m.received_at AS receivedAt
 FROM main.content_messages m JOIN main.content_conversations c ON c.id=m.conversation_id WHERE m.id=?`,
				[messageId],
			);
			const bytes = sql.get<{ sha256: string; size: number }>(
				"SELECT sha256,byte_count AS size FROM main.rawcontent_objects WHERE id=?",
				[raw.ref],
			);
			const checkpoint = sql.get<{ cursor: string; revision: number }>(
				"SELECT cursor,revision FROM main.content_checkpoints",
			);
			if (!message || !bytes || !checkpoint) throw new Error("DYTEST older row unavailable");
			sql.run(
				`INSERT INTO main.content_parsed_messages(message_id,account_id,generation,user_id,plugin_instance_id,mode,provider_id,thread_id,account_digest,metadata_digest,source_cursor,source_revision,raw_ref,raw_sha256,raw_bytes,parsed_json,parsed_digest,scope_token,cleaned_body,association)
 VALUES(?,?,1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'unverified')`,
				[
					messageId,
					accountId,
					userId,
					pluginInstanceId,
					mode,
					message.providerId,
					message.threadId,
					accountDigest,
					sha(JSON.stringify(message)),
					checkpoint.cursor,
					checkpoint.revision,
					raw.ref,
					bytes.sha256,
					bytes.size,
					json,
					sha(json),
					[...token, accountDigest].join("z"),
					mail.body.text,
				],
			);
		});
	}
	const readNow = ({ messageId }: Received) =>
		old.database.write((scope) => old.model.read(scope, old.ref(), messageId));
	const deliver = (names: readonly string[]): void => {
		for (const name of names)
			copyFileSync(path.join(CONTENT_MIGRATIONS, name), path.join(dir, name));
	};
	/** More than a page shows of a subject, of a name and of a list, and names of every kind. */
	const unusual = (received: Received): Received => ({
		...received,
		mail: {
			...received.mail,
			subject: `Older subject "\u{1F9A9}"\n${"\u{1F9A9}".repeat(2000)} cutsubject`,
			from: [{ address: "older@example.invalid", name: 'Ona "O" Older, \\ [link]' }],
			replyTo: [{ address: "reply@example.invalid", name: "" }],
			to: Array.from({ length: 101 }, (_, index) => ({
				address: `person${index}@example.invalid`,
				...(index % 2 === 0 && { name: `${"\u{1F9A9}".repeat(250)} name cutname` }),
			})),
			bcc: [{ address: "blind@example.invalid", name: "Zo\u00eb" }],
		},
	});

	beforeAll(async () => {
		deliver(files.filter((name) => name < FILE));
		expect(readdirSync(dir)).toHaveLength(6);
		old = await fixture(dir);
		// Today's pages look for removed texts, which had no table then.
		old.changeSchema(
			"CREATE TABLE content_parsed_removed(seq,account_id,subject,addresses,cleaned_body)",
		);
		mails = [
			await receive(old),
			await receive(old),
			await receive(old),
			unusual(await receive(old)),
		];
		for (const mail of mails) storeThen(mail);
		old.changeSchema("DROP TABLE content_parsed_removed");
		deliver(later);
		expect(await old.store.migrate("content")).toEqual(
			later.map((name) => path.basename(name, ".sql")),
		);
	}, 60_000);
	afterAll(async () => {
		await old?.cleanup();
		rmSync(dir, { recursive: true, force: true });
	});

	it("survives the migration and every later label change", () => {
		for (const mail of mails) {
			const record = readNow(mail) ?? expect.unreachable("the older text is hidden");
			expect(record).toMatchObject({ raw: mail.raw, mail: mail.mail });
			expect(reads(old, mail, mail.change.threadId)).toEqual(kept(record));
			for (const labelIds of [[], ["STARRED"], ["INBOX", "UNREAD"]]) {
				old.apply([relabel(mail, labelIds)]);
				expect(labels(old, mail)).toEqual(labelIds);
				expect(reads(old, mail, mail.change.threadId)).toEqual(kept(record));
			}
			expect(storedRaw(old, mail.messageId)).toEqual(mail.raw);
		}
		expect(staleRows(old)).toBe(0);
	});

	it("is found by the header that a page shows, like a mail that is parsed now", () => {
		const mail = mails[3] as Received;
		const found = (query: string) =>
			old.database
				.write((scope) => old.model.search(scope, old.ref(), query))
				.records.map(({ messageId }) => messageId);
		const header = () =>
			old.store.read((sql) =>
				sql.get("SELECT subject,addresses FROM main.content_parsed_messages WHERE message_id=?", [
					mail.messageId,
				]),
			);
		const upgraded = header();
		for (const parsedAgain of [false, true]) {
			if (parsedAgain) parse(old, mail, mail.mail);
			for (const query of [
				"older subject",
				"ona older@example.invalid",
				"reply@example.invalid",
				"person0@example.invalid name",
				"person99@example.invalid",
				"zoe blind@example.invalid",
			])
				expect(found(query), query).toEqual([mail.messageId]);
			for (const query of ["cutsubject", "cutname", "person100@example.invalid"])
				expect(found(query), query).toEqual([]);
		}
		expect(header()).toEqual(upgraded);
	});

	it("goes with another date, and is a new text once it is parsed again", () => {
		const [first, second] = mails as [Received, Received];
		old.apply([{ ...first.change, internalDate: first.change.internalDate + 1 }]);
		expect(readNow(first)).toBeUndefined();
		const record = parse(old, second, second.mail);
		old.apply([relabel(second, ["INBOX"])]);
		expect(reads(old, second, second.change.threadId)).toEqual(kept(record));
	});

	it("is hidden and cleaned up when it no longer fits its message", () => {
		const third = mails[2] as Received;
		old.store.write((sql) =>
			sql.run("UPDATE main.content_parsed_messages SET digest_labels='[]' WHERE message_id=?", [
				third.messageId,
			]),
		);
		expect(readNow(third)).toBeUndefined();
		expect(staleRows(old)).toBe(1);
	});

	it("leaves only the search index's triggers on the table", () => {
		const triggers = old.store.read((sql) =>
			sql.all<{ name: string }>(
				"SELECT name FROM main.sqlite_schema WHERE type='trigger' AND tbl_name='content_parsed_messages' ORDER BY name",
			),
		);
		expect(triggers.map(({ name }) => name)).toEqual([
			"content_parsed_fts_ad",
			"content_parsed_fts_ai",
			"content_parsed_fts_au",
		]);
	});
});
