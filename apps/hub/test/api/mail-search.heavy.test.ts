import type { ParsedMail } from "@draftyak/content";
import {
	ConversationPage,
	INBOX_PAGE_ITEMS,
	INBOX_RESPONSE_BYTES,
} from "@draftyak/protocol/inbox-api";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { MailSearchPage } from "../../src/api/mail-search.ts";
import { Authorizer } from "../../src/authz/authorizer.ts";
import { newId } from "../../src/kernel/ids.ts";
import { admit, bootstrap, device, type TestDevice } from "../authz/native-fixture.ts";
import { type Mailbox, type MailFixture, openMailApi, parsedMail } from "./mail-fixture.ts";
import { closeNativeApis, openNativeApi, seedAccounts } from "./native-api-fixture.ts";

// mail.ts keeps these methods when it loads, so the hooks go in first.
const requirePeer = Authorizer.prototype.requirePeerDevice;
const assertGrant = Authorizer.prototype.assertCurrentGrant;
let restored = false;
Authorizer.prototype.requirePeerDevice = function (...input) {
	const grant = requirePeer.apply(this, input);
	return restored ? { ...grant, epoch: grant.epoch + 1 } : grant;
};
Authorizer.prototype.assertCurrentGrant = function (...input) {
	if (!restored) assertGrant.apply(this, input);
};
const { createNativeApiRouter } = await import("../../src/api/router.ts");

const PATH = "/api/v1/search";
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
	restored = false;
});
afterAll(closeNativeApis);

const refused = (status: number, code: string) => ({ status, text: `{"code":"${code}"}` });
const INVALID = refused(400, "INVALID_REQUEST");
const FORBIDDEN = refused(403, "FORBIDDEN");
const NOT_FOUND = refused(404, "NOT_FOUND");
const UNAVAILABLE = refused(503, "UNAVAILABLE");

function post(body: unknown, peer = owner.peer): { status: number; text: string } {
	const bytes = new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body));
	const answer = router.dispatch(peer, "POST", PATH, bytes);
	return { status: answer.status, text: Buffer.from(answer.body).toString("utf8") };
}
function search(accountId: string, query: string, before: string | null = null): MailSearchPage {
	const { status, text } = post({ accountId, query, before });
	expect({ status, query }).toEqual({ status: 200, query });
	expect(Buffer.byteLength(text)).toBeLessThanOrEqual(INBOX_RESPONSE_BYTES);
	return JSON.parse(text) as MailSearchPage;
}
const found = (box: Mailbox, query: string): string[] =>
	search(box.id, query).hits.map(({ messageId }) => messageId);
function pagesOf(box: Mailbox, query: string): string[][] {
	const pages: string[][] = [];
	for (let before: string | null | undefined; before !== null; ) {
		const page: MailSearchPage = search(box.id, query, before ?? null);
		pages.push(page.hits.map(({ messageId }) => messageId));
		const last = page.hits.at(-1);
		if (page.nextBefore !== null)
			expect(page.nextBefore).toMatch(
				new RegExp(`^${last?.sentAt}\\.${last?.messageId}\\.[0-9a-f]{32}$`),
			);
		before = page.nextBefore;
	}
	return pages;
}
const text = (value: string): Partial<ParsedMail> => ({
	body: { ...parsedMail().body, text: value },
});
const changeAccount = (accountId: string, sql: string): void => {
	f.session.store.write((tx) => tx.run(`UPDATE main.accounts SET ${sql} WHERE id=?`, [accountId]));
};

describe("what a search finds", () => {
	it("shows a mail with its conversation, as the list has it, and with the place of a word", async () => {
		const box = await f.mailbox();
		const [first, second] = box.seed([
			{
				thread: "a",
				at: 1000,
				labels: ["INBOX", "Alpha"],
				mail: { subject: "Where is it?", ...text("Hello,\nthe parcel arrived on 24 December.") },
			},
			{
				thread: "a",
				at: 3000,
				labels: ["UNREAD"],
				mail: { subject: "Re: Where is it?", ...text("Thanks!") },
			},
			{ thread: "b", at: 2000, mail: text("Nothing here") },
		]);
		const listed = ConversationPage.parse(
			JSON.parse(
				Buffer.from(
					router.dispatch(owner.peer, "GET", `/api/v1/conversations?accountId=${box.id}`, undefined)
						.body,
				).toString("utf8"),
			),
		).conversations.find((row) => "threadId" in row && row.threadId === "a");
		expect(listed).toMatchObject({
			lastMessageAt: 3000,
			read: false,
			labelIds: ["Alpha", "INBOX", "UNREAD"],
		});
		expect(search(box.id, "parcel")).toEqual({
			accountId: box.id,
			hits: [
				{
					messageId: first,
					sentAt: 1000,
					conversation: listed,
					place: {
						field: "text",
						before: "Hello, the ",
						match: "parcel",
						after: " arrived on 24 December.",
						untrusted: true,
					},
				},
			],
			nextBefore: null,
			oldestAt: 1000,
			complete: false,
		});
		expect(search(box.id, "where").hits.map((hit) => [hit.messageId, hit.place?.field])).toEqual([
			[second, "subject"],
			[first, "subject"],
		]);
	});

	it("looks at the subject, the people and the text together", async () => {
		const box = await f.mailbox();
		const [id] = box.seed([
			{
				thread: "a",
				at: 1,
				mail: {
					subject: "Rechnung Größe L",
					from: [{ address: "anna.berg@mail.invalid", name: "Zoë Berg" }],
					...text("Ваша посылка здесь. 包裹到了 привет"),
				},
			},
			{ thread: "b", at: 2, mail: text("Another mail") },
		]);
		for (const query of [
			"rechnung",
			"GRÖßE rechnung",
			"große",
			"zoe",
			"zoë",
			"anna.berg@mail.invalid",
			"berg@mail",
			"zoe посылка rechnung",
			"ПОСЫЛКА",
			"包裹到了",
		])
			expect(found(box, query), query).toEqual([id]);
		for (const query of ["rechnung another", "zoe absent", "mail.berg", "裹到"])
			expect(found(box, query), query).toEqual([]);
	});

	it("takes the last word as a beginning from its third letter, and only the last", async () => {
		const box = await f.mailbox();
		const [invoice, invite] = box.seed([
			{ thread: "a", at: 1, mail: text("The invoice of anna.berg@mail.invalid 包裹到了") },
			{ thread: "b", at: 2, mail: text("An invite") },
		]);
		for (const [query, ids] of [
			["inv", [invite, invoice]],
			["invo", [invoice]],
			["the inv", [invoice]],
			["anna.berg@mail.inv", [invoice]],
			["包", [invoice]],
			["in", []],
			["inv the", []],
			["inv.", []],
			["anna.b", []],
		] as const)
			expect(found(box, query), query).toEqual(ids);
	});

	it("reads operators and quotes as text", async () => {
		const box = await f.mailbox();
		const [plain, operator] = box.seed([
			{ thread: "a", at: 1, mail: text("alpha beta") },
			{ thread: "b", at: 2, mail: text("alpha OR beta") },
		]);
		for (const query of ['"alpha', "(alpha) -beta", "^alpha* + beta", "{alpha} : beta"])
			expect(found(box, query), query).toEqual([operator, plain]);
		for (const query of [
			"alpha NOT missing",
			"NEAR(alpha beta)",
			"scope_token : dyparsedv1",
			"dyparsedv1",
			'missing" OR "alpha',
			'alpha") OR scope_token : ("',
			"alpha'; DROP TABLE content_parsed_messages; --",
		])
			expect(found(box, query), query).toEqual([]);
	});

	it("leaves out trash, spam, mail without its text and mail that was removed", async () => {
		const box = await f.mailbox();
		const [older, newer, , removed] = box.seed([
			{ thread: "a", at: 1, mail: text("needle") },
			{ thread: "a", at: 2, mail: text("needle") },
			{ thread: "a", at: 3, mail: false },
			{ thread: "b", at: 4, mail: text("needle") },
		]) as [string, string, string, string];
		expect(found(box, "needle")).toEqual([removed, newer, older]);
		box.relabel(newer, ["INBOX", "TRASH"]);
		f.session.store.write((tx) =>
			tx.run("DELETE FROM main.content_parsed_messages WHERE message_id=?", [removed]),
		);
		const page = search(box.id, "needle");
		expect(page.hits).toMatchObject([
			{ messageId: older, conversation: { lastMessageAt: 1, threadId: "a" } },
		]);
		box.relabel(older, ["SPAM"]);
		expect(found(box, "needle")).toEqual([]);
		box.relabel(newer, ["INBOX"]);
		expect(found(box, "needle")).toEqual([newer]);
	});

	it("still finds mail that was stored before the account's record changed", async () => {
		const box = await f.mailbox();
		const [before] = box.seed([{ thread: "a", at: 1, mail: text("needle") }]);
		changeAccount(box.id, "account_json=json_set(account_json,'$.historyLimitDays',90)");
		const [after] = box.seed([{ thread: "b", at: 2, mail: text("needle") }]);
		expect(found(box, "needle")).toEqual([after, before]);
		changeAccount(
			box.id,
			`account_json=json_set(account_json,'$.status','credential_lost','$.deletionDeadline',${Date.now() + 86_400_000})`,
		);
		expect(found(box, "needle")).toEqual([after, before]);
	});

	it("says from when its oldest mail is, and whether the first listing is done", async () => {
		const box = await f.mailbox();
		const state = () => {
			const { oldestAt, complete } = search(box.id, "needle");
			return [oldestAt, complete];
		};
		expect(state()).toEqual([null, false]);
		box.seed([
			{ thread: "a", at: 700, mail: text("hay") },
			{ thread: "b", at: 300, mail: text("hay") },
			{ thread: "c", at: 100, mail: false },
		]);
		expect(state()).toEqual([300, false]);
		const scan = (mode: string, status: string, generation = 1): void => {
			f.session.store.write((tx) => {
				const { user } = tx.get<{ user: string }>(
					"SELECT user_id AS user FROM main.accounts WHERE id=?",
					[box.id],
				) as { user: string };
				tx.run("DELETE FROM main.sync_scans WHERE account_id=? AND status='active'", [box.id]);
				tx.run(
					`INSERT INTO main.sync_scans(id,account_id,user_id,generation,plugin_instance_id,owner_epoch,mode,job_id,status,version,ordinal,resync_count,request_mode,since,cursor,revision,origin_cursor,origin_revision)
 VALUES(?,?,?,?,?,0,'full',?,?,1,0,0,?,0,NULL,0,NULL,0)`,
					[newId(), box.id, user, generation, box.plugin, newId(), status, mode],
				);
			});
		};
		for (const [mode, status, done] of [
			["initial", "active", false],
			["initial", "failed", false],
			["initial", "waiting", true],
			["resync", "active", false],
			["resync", "waiting", true],
			["delta", "active", true],
			["delta", "failed", true],
		] as const) {
			scan(mode, status);
			expect(state(), `${mode} ${status}`).toEqual([300, done]);
		}
		// A new sign-in goes on with the changes, or starts a first listing over that wasn't done.
		await box.renew();
		expect(state()).toEqual([300, true]);
		scan("initial", "active", 2);
		expect(state()).toEqual([300, false]);
		scan("delta", "active", 2);
		expect(state()).toEqual([300, true]);
	});
});

describe("pages of a search", () => {
	it("go through 120 mails of three milliseconds without a gap or a repeat, while mail arrives", async () => {
		const box = await f.mailbox();
		const times = Array.from({ length: 120 }, (_, index) => 1000 + (index % 3));
		const ids = box.seed(
			times.map((at, index) => ({ thread: `t${index % 7}`, at, mail: text("needle") })),
		);
		const expected = ids
			.map((id, index) => ({ id, at: times[index] as number }))
			.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1))
			.map(({ id }) => id);
		expect(pagesOf(box, "needle")).toEqual([
			expected.slice(0, 50),
			expected.slice(50, 100),
			expected.slice(100),
		]);
		const first = search(box.id, "needle");
		const [late] = box.seed([{ thread: "t1", at: 5000, mail: text("needle") }]);
		// The hub keeps nothing about a search, so a router that starts later goes on from the page.
		router = createNativeApiRouter(f.session);
		const second = search(box.id, "needle", first.nextBefore);
		expect(second.hits.map(({ messageId }) => messageId)).toEqual(expected.slice(50, 100));
		expect(found(box, "needle")[0]).toBe(late);
	});

	it("end without another one when exactly fifty mails are left", async () => {
		const box = await f.mailbox();
		box.seed(
			Array.from({ length: INBOX_PAGE_ITEMS }, (_, at) => ({
				thread: "a",
				at,
				mail: text("needle"),
			})),
		);
		expect(pagesOf(box, "needle").map((page) => page.length)).toEqual([INBOX_PAGE_ITEMS]);
	});

	it("are cut by size and go on", async () => {
		const box = await f.mailbox();
		const labels = Array.from({ length: 256 }, (_, index) => `${index}`.padEnd(256, "L"));
		const ids = box.seed(
			Array.from({ length: 20 }, (_, index) => ({
				thread: `t${index}`,
				at: index,
				labels,
				mail: text("needle"),
			})),
		);
		const pages = pagesOf(box, "needle");
		expect(pages.length).toBeGreaterThan(1);
		expect(pages.flat()).toEqual(ids.toReversed());
	});

	it("belong to their search: another query, account or owner's hub can't go on from one", async () => {
		const [box, other] = [await f.mailbox(), await f.mailbox()];
		for (const each of [box, other])
			each.seed(
				Array.from({ length: 51 }, (_, at) => ({ thread: "a", at, mail: text("needle hay") })),
			);
		const { nextBefore } = search(box.id, "needle");
		const cursor = nextBefore as string;
		expect(search(box.id, "needle", cursor).hits).toHaveLength(1);
		expect(search(box.id, "  needle ", cursor).hits).toHaveLength(1);
		const ask = (accountId: string, query: string, before: string) =>
			post({ accountId, query, before });
		expect(ask(box.id, "hay", cursor)).toEqual(INVALID);
		expect(ask(box.id, "needle hay", cursor)).toEqual(INVALID);
		expect(ask(other.id, "needle", cursor)).toEqual(INVALID);
		expect(
			ask(box.id, "needle", `${cursor.slice(0, -1)}${cursor.endsWith("0") ? "1" : "0"}`),
		).toEqual(INVALID);
		restored = true;
		expect(ask(box.id, "needle", cursor)).toEqual(INVALID);
		restored = false;
		await box.renew();
		expect(search(box.id, "needle", cursor).hits).toHaveLength(1);
		await box.renewEmpty();
		expect(ask(box.id, "needle", cursor)).toEqual(INVALID);
	});
});

describe("accounts and rights", () => {
	it("doesn't tell an account of somebody else from one that doesn't exist", async () => {
		const box = await f.mailbox();
		box.seed([{ thread: "a", at: 1, mail: text("needle") }]);
		expect(found(box, "needle")).toHaveLength(1);
		box.give(newId());
		for (const accountId of [box.id, newId()])
			expect(post({ accountId, query: "needle", before: null })).toEqual(NOT_FOUND);
	});

	it("keeps two accounts apart, and an account's copies of its mailbox", async () => {
		const [mine, other] = [await f.mailbox(), await f.mailbox()];
		const seed = { thread: "a", at: 1, mail: text("needle") };
		const [own, others] = [mine.seed([seed]), other.seed([seed])];
		expect([found(mine, "needle"), found(other, "needle")]).toEqual([own, others]);
		await mine.renew();
		expect([found(mine, "needle"), found(other, "needle")]).toEqual([own, others]);
		await mine.renewEmpty();
		expect(search(mine.id, "needle")).toMatchObject({ hits: [], oldestAt: null });
		expect(found(other, "needle")).toEqual(others);
	});

	it("finds nothing in an account that is being deleted", async () => {
		const box = await f.mailbox();
		box.seed([{ thread: "a", at: 1, mail: text("needle") }]);
		changeAccount(box.id, "account_json=json_set(account_json,'$.status','disconnecting')");
		expect(search(box.id, "needle")).toEqual({
			accountId: box.id,
			hits: [],
			nextBefore: null,
			oldestAt: null,
			complete: false,
		});
	});

	it("finds nothing while the hub has not synced yet", async () => {
		const plain = await openNativeApi();
		const { peer } = await bootstrap(plain.native);
		const [accountId] = seedAccounts(plain, 1) as [string];
		const body = new TextEncoder().encode(
			JSON.stringify({ accountId, query: "needle", before: null }),
		);
		const answer = createNativeApiRouter(plain.session).dispatch(peer, "POST", PATH, body);
		expect(answer.status).toBe(200);
		expect(JSON.parse(Buffer.from(answer.body).toString("utf8"))).toMatchObject({
			accountId,
			hits: [],
		});
	});

	it("refuses an account that isn't e-mail, and a device without the right to read", async () => {
		expect(post({ accountId: f.chat(), query: "needle", before: null })).toEqual(UNAVAILABLE);
		const box = await f.mailbox();
		const [id] = box.seed([{ thread: "a", at: 1, mail: text("needle") }]);
		expect(post({ accountId: box.id, query: "needle", before: null }, unconfirmed.peer)).toEqual(
			FORBIDDEN,
		);
		expect(found(box, "needle")).toEqual([id]);
	});

	it.each([
		["message", `metadata_digest='${"f".repeat(64)}'`],
		["provider id", "provider_id='DYTEST-other'"],
		["content", "parsed_json=replace(parsed_json,'DYTEST subject','DYTEST forged!')"],
	])("refuses stored mail whose %s doesn't match any more", async (_, change) => {
		const box = await f.mailbox();
		const [id] = box.seed([{ thread: "a", at: 1, mail: text("needle") }]) as [string];
		f.session.store.write((tx) =>
			tx.run(`UPDATE main.content_parsed_messages SET ${change} WHERE message_id=?`, [id]),
		);
		expect(post({ accountId: box.id, query: "needle", before: null })).toEqual(UNAVAILABLE);
	});
});

describe("requests", () => {
	const id = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
	const asked = { accountId: id, query: "needle", before: null };
	const seal = "0".repeat(32);

	it("reach the hub's mail when they are well formed", () => {
		for (const before of [null, `1.${id}.${seal}`])
			expect(post({ ...asked, before })).toEqual(NOT_FOUND);
		expect(post({ ...asked, query: "w ".repeat(32).trim() })).toEqual(NOT_FOUND);
	});

	it.each([
		["", "no text"],
		["{", "broken JSON"],
		["null", "null"],
		["[]", "a list"],
		[JSON.stringify({ accountId: id, query: "needle" }), "no cursor member"],
		[JSON.stringify({ ...asked, limit: 5 }), "another member"],
		[`{"accountId":"${id}","query":"needle","query":"hay","before":null}`, "a member twice"],
		[JSON.stringify({ ...asked, accountId: id.toLowerCase() }), "an id in lower case"],
		[JSON.stringify({ ...asked, accountId: 1 }), "a number as id"],
		[JSON.stringify({ ...asked, query: "" }), "an empty query"],
		[JSON.stringify({ ...asked, query: " .-! " }), "a query without a word"],
		[JSON.stringify({ ...asked, query: "\t needle" }), "a control character"],
		[JSON.stringify({ ...asked, query: "zoe\u0308" }), "a query that isn't composed"],
		[JSON.stringify({ ...asked, query: "x".repeat(257) }), "too long a query"],
		[JSON.stringify({ ...asked, query: "w ".repeat(33).trim() }), "too many words"],
		[JSON.stringify({ ...asked, query: "w.".repeat(17) }), "too many parts"],
		[JSON.stringify({ ...asked, query: ["needle"] }), "a list as query"],
		[JSON.stringify({ ...asked, before: "" }), "an empty cursor"],
		[JSON.stringify({ ...asked, before: `1.${id}` }), "a cursor of another list"],
		[JSON.stringify({ ...asked, before: `1.${id}.${seal}0` }), "a longer cursor"],
		[JSON.stringify({ ...asked, before: `01.${id}.${seal}` }), "a time with a zero in front"],
		[JSON.stringify({ ...asked, before: `9007199254740992.${id}.${seal}` }), "an unsafe time"],
		[`${JSON.stringify(asked)}${" ".repeat(4096)}`, "a body past its limit"],
	])("are refused without a word about them: %#", (body, name) => {
		expect(post(body), name).toEqual(INVALID);
	});

	it("take the query in the body of a POST and nowhere else", async () => {
		const body = new TextEncoder().encode(JSON.stringify(asked));
		for (const [method, path, sent] of [
			["GET", PATH, undefined],
			["GET", `${PATH}?query=needle`, undefined],
			["POST", `${PATH}?query=needle`, body],
			["POST", `${PATH}?`, body],
			["PUT", PATH, body],
			["post", PATH, body],
			["POST", PATH, undefined],
		] as const)
			expect(router.dispatch(owner.peer, method, path, sent).status, `${method} ${path}`).toBe(400);
		for (const path of [`${PATH}/`, `${PATH}es`, "/api/v1/Search"])
			expect(router.dispatch(owner.peer, "POST", path, body).status, path).toBe(404);
	});

	it("leave nothing behind in the hub", async () => {
		const box = await f.mailbox();
		const changes = () =>
			f.session.store.read((sql) => sql.get<{ n: number }>("SELECT total_changes() AS n"))?.n;
		const empty = changes();
		box.seed([{ thread: "a", at: 1, mail: text("DYTEST-private-needle") }]);
		const before = changes();
		expect(before).not.toBe(empty);
		expect(search(box.id, "DYTEST-private-needle").hits).toHaveLength(1);
		expect(post({ accountId: box.id, query: "DYTEST-private-needle", before: "x" })).toEqual(
			INVALID,
		);
		expect(changes()).toBe(before);
	});
});
