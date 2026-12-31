import type { ParsedMail } from "@draftyak/content";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newId } from "../../src/kernel/ids.ts";
import { MAX_THREAD_PROJECTION_SCANS } from "../../src/sync/thread.ts";
import { type Mailbox, type MailFixture, openMailApi, parsedMail } from "../api/mail-fixture.ts";
import { closeNativeApis } from "../api/native-api-fixture.ts";
import { bootstrap } from "../authz/native-fixture.ts";

let f: MailFixture;
beforeAll(async () => {
	f = await openMailApi();
	await bootstrap(f.native);
}, 60_000);
afterAll(closeNativeApis);

const text = (value: string): Partial<ParsedMail> => ({
	body: { ...parsedMail().body, text: value },
});
/** The query itself leaves out what isn't shown, so that a page isn't filled with nothing. */
function found(box: Mailbox, query = "needle"): string[] {
	const { records, scanned } = box.search(query);
	expect(scanned).toBe(records.length);
	return records.map(({ messageId }) => messageId);
}
const prompted = (box: Mailbox, threadId: string, answeredId?: string): string[] =>
	box.thread(threadId, answeredId).messages.map(({ messageId }) => messageId);

describe("a search", () => {
	it("finds a mail by its subject, by every mailbox of its header and by its text", async () => {
		const box = await f.mailbox();
		const [id] = box.seed([
			{
				thread: "a",
				at: 1,
				mail: {
					subject: "Quarterly invoice",
					from: [{ address: "anna.berg@mail.invalid", name: 'Anna "AB" Berg' }],
					replyTo: [{ address: "desk@mail.invalid" }],
					to: [{ address: "first@mail.invalid" }, { address: "second@mail.invalid", name: "Zoë" }],
					cc: [{ address: "copy@mail.invalid", name: "Carl Copy" }],
					bcc: [{ address: "blind@mail.invalid", name: "Bea Blind" }],
					...text("The parcel arrived on 24 December."),
				},
			},
			{ thread: "b", at: 2, mail: text("Another mail") },
		]);
		for (const query of [
			"invoice",
			"QUARTERLY",
			"Anna",
			"ab",
			"anna.berg@mail.invalid",
			"berg@mail",
			"desk@mail.invalid",
			"second@mail.invalid",
			"zoe",
			"carl",
			"copy@mail.invalid",
			"bea",
			"blind@mail.invalid",
			"parcel",
			"24",
			"parcel anna invoice",
		])
			expect(found(box, query), query).toEqual([id]);
		for (const query of [
			"invoic",
			"anna.berg@mail.example",
			"mail.berg",
			"parcel another",
			"parcel anna invoices",
		])
			expect(found(box, query), query).toEqual([]);
	});

	it("reads operators, quotes and column names as text", async () => {
		const box = await f.mailbox();
		const [plain, operator] = box.seed([
			{ thread: "a", at: 1, mail: text("alpha beta") },
			{ thread: "b", at: 2, mail: text("alpha OR beta") },
		]);
		for (const query of ["alpha", '"alpha', "(alpha) -beta", "^alpha* + beta", "{alpha} : beta"])
			expect(found(box, query), query).toEqual([operator, plain]);
		expect(found(box, "alpha OR beta")).toEqual([operator]);
		expect(found(box, "alpha OR missing")).toEqual([]);
		for (const query of [
			"alpha NOT missing",
			"alpha AND beta",
			"NEAR(alpha beta)",
			"alph*",
			"cleaned_body:alpha",
			"scope_token : dyparsedv1",
			'missing" OR "alpha',
			'alpha") OR scope_token : ("',
			"alpha'; DROP TABLE content_parsed_messages; --",
		])
			expect(found(box, query), query).toEqual([]);
	});

	it("takes at most 32 words, or 16 parts of words such as addresses", async () => {
		const box = await f.mailbox();
		const letters = (count: number, between: string): string =>
			Array(count).fill("o").join(between);
		const [id] = box.seed([{ thread: "a", at: 1, mail: text(letters(200, " ")) }]);
		for (const query of [
			letters(32, " "),
			letters(16, "."),
			`${letters(8, "-")} ${letters(8, "@")}`,
			`${letters(16, " ")} ${letters(8, ".")}`,
		])
			expect(found(box, query), query).toEqual([id]);
		for (const query of [
			letters(33, " "),
			letters(17, "."),
			`${letters(16, ".")} o`,
			letters(128, "."),
		])
			expect(() => box.search(query), query).toThrow("Parsed content unavailable");
	});

	it("finds the words on both sides of a NUL in a header", async () => {
		const box = await f.mailbox();
		const [id] = box.seed([
			{
				thread: "a",
				at: 1,
				mail: {
					subject: "alpha\0beta",
					from: [{ address: "sender@mail.invalid", name: "\0gamma\0delta" }],
				},
			},
		]) as [string];
		for (const query of ["alpha", "beta", "gamma", "delta"])
			expect(found(box, query), query).toEqual([id]);
		// Where the text goes on after a NUL, SQLite no longer counts it.
		expect(
			f.session.store.read((sql) =>
				sql.get(
					"SELECT instr(subject,char(0)) AS subject,instr(addresses,char(0)) AS addresses FROM main.content_parsed_messages WHERE message_id=?",
					[id],
				),
			),
		).toEqual({ subject: 0, addresses: 0 });
	});

	it("leaves out a mail without a record of what delivered it, like every list", async () => {
		const box = await f.mailbox();
		const [id] = box.seed([{ thread: "a", at: 1, mail: text("needle") }]) as [string];
		const old = newId();
		f.session.store.write((tx) => {
			const row = (table: string, key: string): Record<string, string | number | null> =>
				tx.get(`SELECT * FROM main.${table} WHERE ${key}=?`, [id]) ?? {};
			const { seq: _, ...parsed } = row("content_parsed_messages", "message_id");
			const mail = row("content_messages", "id");
			for (const [table, values] of [
				[
					"content_messages",
					{
						...mail,
						id: old,
						provider_id: "DYTEST-old",
						received_at: null,
						ingress_source_id: null,
					},
				],
				["content_parsed_messages", { ...parsed, message_id: old, provider_id: "DYTEST-old" }],
			] as const)
				tx.run(
					`INSERT INTO main.${table}(${Object.keys(values).join()}) VALUES(${Object.keys(values)
						.map(() => "?")
						.join()})`,
					Object.values(values),
				);
		});
		expect(found(box)).toEqual([id]);
	});

	it("finds nothing for a word in which the index knows no letter", async () => {
		const box = await f.mailbox();
		box.seed([{ thread: "a", at: 1, mail: text("needle \u19b0") }]);
		expect(found(box, "\u19b0")).toEqual([]);
		expect(found(box, "needle \u19b0")).toEqual([]);
	});

	it("shows the newest first and pages through mails of one time without a gap", async () => {
		const box = await f.mailbox();
		const times = [5, 3, 5, 9, 5, 5, 3, 5];
		const ids = box.seed(
			times.map((at, index) => ({ thread: `t${index}`, at, mail: text("needle") })),
		);
		box.seed([{ thread: "t0", at: 4, mail: text("hay") }]);
		const cursors = ids
			.map((id, index) => ({ id, at: times[index] as number }))
			.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1))
			.map(({ id, at }) => `${at}.${id}`);
		for (const limit of [1, 2, 3, 7, 8, 100]) {
			const seen: string[] = [];
			for (let before: string | null = null, more = true; more; more = before !== null) {
				const page = box.search("needle", before, limit);
				seen.push(
					...page.records.map(
						({ messageId }) => cursors.find((cursor) => cursor.endsWith(messageId)) ?? "",
					),
				);
				expect(page.records.length).toBe(page.scanned);
				before = page.nextBefore;
				expect(before).toBe(
					seen.length < cursors.length ? (cursors[seen.length - 1] as string) : null,
				);
				if (before !== null) expect(page.records).toHaveLength(limit);
			}
			expect(seen).toEqual(cursors);
		}
	});

	it("stays inside the account, its owner and the current copy of its mailbox", async () => {
		const [mine, other] = [await f.mailbox(), await f.mailbox()];
		const seed = { thread: "a", mail: text("needle") };
		const own = mine.seed([{ ...seed, at: 1 }]);
		const others = other.seed([{ ...seed, at: 2 }]);
		expect([found(mine), found(other)]).toEqual([own, others]);
		other.give(newId());
		expect(() => other.search("needle")).toThrow("Parsed content unavailable");
		expect(found(mine)).toEqual(own);
		await mine.renew();
		expect(found(mine)).toEqual(own);
		await mine.renewEmpty();
		const next = mine.seed([{ ...seed, at: 0 }]);
		expect(found(mine)).toEqual(next);
		const stored = f.session.store.read((sql) =>
			sql.all("SELECT message_id FROM main.content_parsed_messages WHERE account_id=?", [mine.id]),
		);
		expect(stored).toHaveLength(2);
	});
});

describe("mail in the trash or marked as spam", () => {
	it.each(["TRASH", "SPAM"])(
		"is found and goes into a prompt again as soon as %s is taken off",
		async (label) => {
			const box = await f.mailbox();
			const [older, newer] = box.seed([
				{ thread: "a", at: 1, mail: text("needle") },
				{ thread: "a", at: 2, mail: text("needle") },
			]) as [string, string];
			const page = box.search("needle");
			const thread = box.thread("a").messages;
			expect(page.records.map(({ messageId }) => messageId)).toEqual([newer, older]);
			expect(thread.map(({ messageId }) => messageId).sort()).toEqual([older, newer].sort());
			box.relabel(newer, ["INBOX", "UNREAD", label]);
			expect(found(box)).toEqual([older]);
			expect(prompted(box, "a")).toEqual([older]);
			box.relabel(older, [label]);
			expect(found(box)).toEqual([]);
			expect(prompted(box, "a")).toEqual([]);
			for (const id of [older, newer]) box.relabel(id, ["INBOX"]);
			expect(box.search("needle").records).toMatchObject(
				page.records.map(({ messageId, mail }) => ({ messageId, mail })),
			);
			expect(box.thread("a").messages).toMatchObject(
				thread.map(({ messageId, mail }) => ({ messageId, mail })),
			);
		},
	);

	it("stays in a prompt when it is the message that is being answered", async () => {
		const box = await f.mailbox();
		const [spam, trash, kept, elsewhere] = box.seed([
			{ thread: "a", at: 1, labels: ["SPAM"] },
			{ thread: "a", at: 2, labels: ["TRASH"] },
			{ thread: "a", at: 3 },
			{ thread: "b", at: 4, labels: ["TRASH"] },
		]) as [string, string, string, string];
		expect(prompted(box, "a")).toEqual([kept]);
		expect(prompted(box, "a", trash)).toEqual([trash, kept].sort());
		expect(prompted(box, "a", spam)).toEqual([spam, kept].sort());
		expect(prompted(box, "a", kept)).toEqual([kept]);
		expect(prompted(box, "a", elsewhere)).toEqual([kept]);
		expect(() => box.thread("a", "not-an-id")).toThrow("Thread projection unavailable");
	});

	it("doesn't use up what a prompt may look at", async () => {
		const box = await f.mailbox();
		box.seed(
			Array.from({ length: MAX_THREAD_PROJECTION_SCANS }, () => ({
				thread: "a",
				at: 1,
				labels: ["SPAM"],
			})),
		);
		const [last] = box.seed([{ thread: "a", at: 2 }]);
		expect(box.thread("a")).toMatchObject({ messages: [{ messageId: last }], nextAfterId: null });
	});

	it("isn't mail under another label that only looks like these", async () => {
		const box = await f.mailbox();
		const labels = ["trash", "Trash", "SPAMMY", "NOTTRASH", "TRASH/2026", '","TRASH', '\\"SPAM'];
		const ids = box.seed(
			labels.map((label, index) => ({
				thread: "a",
				at: index,
				labels: [label],
				mail: text("needle"),
			})),
		);
		expect(found(box)).toEqual(ids.toReversed());
		expect(prompted(box, "a")).toEqual(ids.toSorted());
	});
});
