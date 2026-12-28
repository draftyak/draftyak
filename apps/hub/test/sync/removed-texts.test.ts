import type { ParsedMail } from "@draftyak/content";
import type { EmailMessageChange } from "@draftyak/protocol/normalized-change";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { emailMessage, fixture, type NativeParsedFixture } from "./parsed-fixture.ts";

const [{ parseMail }, { newId }, { HubStore }, { clearRemovedTexts }, { nativeBinding }] =
	await Promise.all([
		import("@draftyak/content"),
		import("../../src/kernel/ids.ts"),
		import("../../src/store/store.ts"),
		import("../../src/sync/removed-texts.ts"),
		import("../store/helpers.ts"),
	]);

const LONGEST = 40_000;
/** So many of the longest texts leave the index in one step. */
const IN_ONE_STEP = 3;

let f: NativeParsedFixture;
beforeEach(async () => {
	f = await fixture();
}, 60_000);
afterEach(async () => {
	await f?.cleanup();
});

/** Receives a mail with the longest text, in which the word is the only one of its kind. */
async function receive(
	word: string,
	header: Partial<ParsedMail> = {},
): Promise<EmailMessageChange> {
	const change = { ...emailMessage(`DYTEST-${word}`), threadId: `DYTEST-thread-${word}` };
	f.apply([change]);
	const messageId = f.store.read((sql) =>
		sql.get<{ id: string }>("SELECT id FROM main.content_messages WHERE provider_id=?", [
			change.providerId,
		]),
	)?.id;
	if (messageId === undefined) throw new Error("DYTEST received message missing");
	const text = `${word} `.padEnd(LONGEST, "lorem ipsum ");
	const bytes = new TextEncoder().encode(
		`From: sender@example.invalid\r\nTo: ${f.account.address}\r\nSubject: DYTEST long\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${text.replace(/(.{1,900}) /g, "$1\r\n")}`,
	);
	const source = f.capture(messageId, await f.project(bytes));
	for (let pass = 0; pass < 2; pass++) f.scan(source).fill(0);
	const mail = await parseMail(bytes, { provider: "generic", ownerAddresses: [f.account.address] });
	f.database.write((scope) => f.model.commit(scope, source, { ...mail, ...header }));
	return change;
}
async function receiveMany(count: number): Promise<readonly EmailMessageChange[]> {
	const changes: EmailMessageChange[] = [];
	for (let index = 0; index < count; index++) changes.push(await receive(`longword${index}`));
	return changes;
}
const deleted = ({ providerId }: EmailMessageChange) =>
	({ kind: "email.deleted", providerId }) as const;
const found = (word: string): number =>
	f.database.write((scope) => f.model.search(scope, f.ref(), word)).records.length;
const count = (table: string): number =>
	f.store.read((sql) => sql.get<{ n: number }>(`SELECT count(*) AS n FROM main.${table}`))?.n ?? -1;
const waiting = (): number => count("content_parsed_removed");
const indexed = (): number => count("content_parsed_fts_docsize");
/** Refuses an index that holds anything else than the stored texts and the waiting ones. */
const check = (): void =>
	f.store.write((sql) => {
		sql.run(
			"INSERT INTO main.content_parsed_fts(content_parsed_fts,rank) VALUES('integrity-check',1)",
		);
	});

describe("the texts of deleted mails", () => {
	it("are found no more at once, and leave the search index in short steps", async () => {
		const mails = await receiveMany(IN_ONE_STEP + 2);
		expect([found("longword0"), found("longword4"), indexed()]).toEqual([1, 1, 5]);

		f.apply(mails.map(deleted));
		expect([waiting(), indexed()]).toEqual([2, 2]);
		for (const index of mails.keys()) expect(found(`longword${index}`)).toBe(0);
		check();

		f.apply([]);
		expect([waiting(), indexed()]).toEqual([0, 0]);
		check();
	});

	it("leave no word behind in the index's own pages", async () => {
		const held = (word: string): boolean =>
			f.store
				.read((sql) =>
					sql.all<{ block: Uint8Array }>("SELECT block FROM main.content_parsed_fts_data"),
				)
				.some(({ block }) => Buffer.from(block).includes(word));
		await receive("aardvark");
		const mail = await receive("zebrafinch", { subject: "quokkasubject" });
		expect(["aardvark", "zebrafinch", "quokkasubject"].map(held)).toEqual([true, true, true]);
		f.apply([deleted(mail)]);
		expect([waiting(), indexed()]).toEqual([0, 1]);
		expect(["aardvark", "zebrafinch", "quokkasubject"].map(held)).toEqual([true, false, false]);
		check();
	});

	it("are short steps too when a name begins with a NUL", async () => {
		const names = Array.from({ length: 100 }, () => ({
			address: "somebody@example.invalid",
			name: "\0".padEnd(256, "n"),
		}));
		const mails: EmailMessageChange[] = [];
		for (const word of ["first", "second", "third", "fourth"])
			mails.push(await receive(word, { from: names, to: names, cc: names }));
		f.apply(mails.map(deleted));
		expect([waiting(), indexed()]).toEqual([3, 3]);
		check();
	});

	it("never lend their place in the index to another text", async () => {
		const mails = await receiveMany(IN_ONE_STEP + 3);
		const kept = mails.at(-3);
		f.apply(mails.filter((mail) => mail !== kept).map(deleted));
		expect(waiting()).toBe(2);

		await receive("newword");
		expect([found("newword"), found("longword3"), found("longword4")]).toEqual([1, 1, 0]);
		check();
		f.apply([]);
		expect([waiting(), indexed()]).toEqual([0, 2]);
		expect([found("newword"), found("longword3"), found("longword4")]).toEqual([1, 1, 0]);
		check();
	});

	it("wait through a restart, a new build of the index and a step that fails", async () => {
		const mails = await receiveMany(IN_ONE_STEP + 2);
		f.apply(mails.map(deleted));
		expect(() =>
			f.store.write((sql) => {
				expect(clearRemovedTexts(sql)).toEqual({ count: 2, more: false });
				throw new Error("DYTEST crash");
			}),
		).toThrow("DYTEST crash");
		expect([waiting(), indexed()]).toEqual([2, 2]);

		f.store.write((sql) => {
			sql.run("INSERT INTO main.content_parsed_fts(content_parsed_fts) VALUES('rebuild')");
		});
		check();
		f.store.close();
		const again = new HubStore({
			filename: f.native.filename,
			nativeBinding,
			masterKey: f.native.key,
			create: false,
		});
		f.native.store = again;
		expect(again.write((sql) => clearRemovedTexts(sql, newId()))).toEqual({
			count: 0,
			more: false,
		});
		expect(again.write((sql) => clearRemovedTexts(sql, f.account.id))).toEqual({
			count: 2,
			more: false,
		});
		again.write((sql) => {
			sql.run(
				"INSERT INTO main.content_parsed_fts(content_parsed_fts,rank) VALUES('integrity-check',1)",
			);
			expect(sql.get("SELECT 1 FROM main.content_parsed_fts_docsize LIMIT 1")).toBeUndefined();
		});
	});

	it("all go with the account's data, before any of its raw mail does", async () => {
		await receiveMany(2 * IN_ONE_STEP + 1);
		f.database.write((scope) =>
			f.accounts.replace(scope, { ...f.account, status: "disconnecting" }, 1),
		);
		const raw = count("rawcontent_objects");
		const steps: (readonly number[])[] = [];
		let lease: ReturnType<typeof f.lease> | null = f.lease(newId(), "retention");
		while (lease !== null && steps.length < 50) {
			const current: ReturnType<typeof f.lease> = lease;
			lease = f.database.write((scope) =>
				f.metadata.purge(scope, current, f.ref({ generation: 2 })),
			).lease;
			steps.push([indexed(), raw - count("rawcontent_objects")]);
		}
		expect(steps[0]).toEqual([1, 0]);
		for (const [left, removed] of steps) if (left !== 0) expect(removed).toBe(0);
		expect([
			indexed(),
			waiting(),
			count("rawcontent_objects"),
			count("content_parsed_messages"),
			count("content_messages"),
		]).toEqual([0, 0, 0, 0, 0]);
	});
});
