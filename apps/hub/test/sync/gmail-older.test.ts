import { afterEach, describe, expect, it } from "vitest";
import { GmailSync } from "../../src/channels/gmail/sync.ts";
import { GmailOlderMail } from "../../src/sync/gmail-older.ts";
import { GmailRescanCheck, readGmailRescan } from "../../src/sync/gmail-rescan.ts";
import {
	body,
	DAY_MS,
	gmailBodies,
	held,
	mail,
	mailbox,
	NOW,
	page,
	refusal,
	reply,
} from "../channels-gmail/sync-fixture.ts";
import { settle } from "../kernel/fake-clock.ts";
import type { NativeApplyFixture } from "./apply-fixture.ts";

const opened: NativeApplyFixture[] = [];
afterEach(async () => {
	for (const f of opened.splice(0)) await f.cleanup();
});

const DONE = { worked: true, waitMs: 0 };
const GONE = refusal("NOT_FOUND");
/** Ten days later mail 21 to 24 is older than the thirty days that the owner chose. */
const old = (days: number, labelIds = ["INBOX", "UNREAD"]) =>
	mail(days, { internalDate: NOW - days * DAY_MS, labelIds });
const OLDEST = NOW - 24 * DAY_MS;

async function setup() {
	const box = await mailbox(opened, { bodies: true });
	const { signal } = new AbortController();
	const bodies = gmailBodies(box);
	const sync = () => new GmailSync(box.services).step(box.ref(), signal);
	const check = () => new GmailRescanCheck(box.services).step(box.ref(), signal);
	const older = (ref = box.ref()) => new GmailOlderMail(box.services, bodies).step(ref, signal);
	const journal = () => box.f.store.read((sql) => readGmailRescan(sql, box.f.account.id));
	const ids = () =>
		box
			.messages()
			.map(({ providerId }) => providerId.replace("DYTEST-m", ""))
			.toSorted();
	const labels = (id: number) =>
		box.messages().find(({ providerId }) => providerId === `DYTEST-m${id}`)?.labelIds;
	const asked = () =>
		box.calls.map(({ request }) => request).filter(({ mode }) => mode !== "delta");
	const noted = () => box.rows("SELECT 1 FROM gmail_rescan_checks").length;
	/** Ends the checks of the pass itself, and notes the mail from before it. */
	const begin = async () => {
		await check();
		await older();
	};
	/** What a finished sign-in writes for a mailbox that the hub has. */
	const signIn = () => {
		const { f } = box;
		({ generation: f.generation } = f.database.write((scope) =>
			f.accounts.replace(scope, f.account, f.generation),
		));
	};
	/** Lets time pass, in which the mailbox goes on answering its polls. */
	const later = async (ms = 60_000, cursor = "gh1.p.300") => {
		box.clock.advance(ms);
		box.answers.push(reply(page(cursor)));
		await sync();
	};
	box.answers.push(reply(page("gh1.p.100", [mail(1), old(21), old(22), old(23), old(24)])));
	await sync();
	box.clock.advance(10 * DAY_MS);
	box.answers.push(refusal("CURSOR_EXPIRED"), reply(page("gh1.p.300", [mail(1)])));
	await sync();
	await sync();
	box.calls.length = 0;
	return {
		box,
		bodies,
		sync,
		check,
		older,
		begin,
		journal,
		ids,
		labels,
		asked,
		noted,
		signIn,
		later,
	};
}

describe("stored mail from before a pass", () => {
	it("is listed once the pass is done, and what the listing leaves out is asked about", async () => {
		const { box, check, older, journal, ids, labels, asked, later } = await setup();
		expect(journal()).toMatchObject({ since: NOW - 20 * DAY_MS, completedAt: null });
		expect((await older()).worked).toBe(false);
		expect(await check()).toEqual(DONE);
		expect((await check()).worked).toBe(false);
		expect(await older()).toEqual(DONE);
		const unknown = mail(99, { internalDate: NOW - 22 * DAY_MS });
		box.answers.push(reply(page("gi1.w.one", [mail(1), old(21, ["INBOX"]), unknown], true)));
		expect(await older()).toEqual(DONE);
		expect(labels(21)).toEqual(["INBOX"]);
		await later();
		box.answers.push(reply(page("gh1.p.999", [old(24)])));
		expect(await older()).toEqual(DONE);
		expect(asked()).toEqual([
			{ mode: "resync", since: OLDEST },
			{ mode: "resync", since: OLDEST, cursor: "gi1.w.one" },
		]);
		expect(ids()).toEqual(["1", "21", "22", "23", "24"]);
		expect(box.bodyCalls).toEqual([]);
		const trashed = body(old(23, ["TRASH"]));
		const answer = (call: Parameters<typeof trashed>[0]) =>
			call.message.providerId === "DYTEST-m22" ? GONE : trashed(call);
		box.bodyAnswers.push(answer, answer);
		for (let step = 0; step < 3; step++) expect(await older()).toEqual(DONE);
		expect((await older()).worked).toBe(false);
		expect(ids()).toEqual(["1", "21", "23", "24"]);
		expect(labels(23)).toEqual(["TRASH"]);
		expect(journal()).toMatchObject({
			since: OLDEST,
			completedAt: box.clock.wallMs(),
			removed: 1,
			kept: 1,
		});
		// The changes go on from where they were.
		expect(box.checkpoint().cursor).toBe("gh1.p.300");
		expect(box.state().historyId).toBe("300");
	});

	it("is not listed any further once all of it was named", async () => {
		const { box, begin, older, journal, asked } = await setup();
		await begin();
		box.answers.push(reply(page("gi1.w.one", [old(21), old(22), old(23), old(24)], true)));
		expect(await older()).toEqual(DONE);
		expect(await older()).toEqual(DONE);
		expect((await older()).worked).toBe(false);
		expect(asked()).toHaveLength(1);
		expect(box.bodyCalls).toEqual([]);
		expect(journal()).toMatchObject({ completedAt: box.clock.wallMs(), removed: 0, kept: 0 });
	});

	it("is noted in pieces first, also when a restart comes between them", async () => {
		const { box, check, older, asked, noted, later } = await setup();
		box.f.store.write((sql) =>
			sql.run(
				`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<5000)
 INSERT INTO content_messages(id,user_id,account_id,generation,provider_id,conversation_id,internal_date,label_json,state,direction)
 SELECT printf('01HF7YAT00%016d',i),user_id,account_id,generation,'DYTEST-n'||i,conversation_id,internal_date,label_json,state,direction
 FROM n JOIN content_messages WHERE provider_id='DYTEST-m22'`,
			),
		);
		await check();
		expect(await older()).toEqual(DONE);
		expect(noted()).toBe(5_000);
		await box.restart();
		await later(0);
		expect(await older()).toEqual(DONE);
		expect(noted()).toBe(5_004);
		expect(asked()).toEqual([]);
		box.answers.push(reply(page("gh1.p.999", [old(21)])));
		expect(await older()).toEqual(DONE);
		expect(noted()).toBe(5_003);
	});

	it("goes on after a restart with the page that was next", async () => {
		const { box, begin, older, ids, asked, later } = await setup();
		await begin();
		box.answers.push(reply(page("gi1.w.one", [old(21), old(22)], true)));
		await older();
		await box.restart();
		await later();
		box.answers.push(reply(page("gh1.p.999", [old(23)])));
		expect(await older()).toEqual(DONE);
		expect(asked().at(-1)).toEqual({ mode: "resync", since: OLDEST, cursor: "gi1.w.one" });
		await box.restart();
		box.bodyAnswers.push(GONE);
		expect(await older()).toEqual(DONE);
		expect(await older()).toEqual(DONE);
		expect(ids()).toEqual(["1", "21", "22", "23"]);
		expect(box.bodyCalls).toHaveLength(1);
	});

	it("goes on when Gmail is signed in again, before it is noted and while it is listed", async () => {
		const { box, begin, older, ids, labels, asked, noted, signIn, later } = await setup();
		signIn();
		await later(0);
		await begin();
		expect(noted()).toBe(4);
		box.answers.push(reply(page("gi1.w.one", [old(21, ["INBOX"]), old(23)], true)));
		expect(await older()).toEqual(DONE);
		expect(labels(21)).toEqual(["INBOX"]);
		expect(noted()).toBe(2);
		signIn();
		expect((await older()).worked).toBe(false);
		await later();
		box.answers.push(reply(page("gh1.p.999", [old(24)])));
		expect(await older()).toEqual(DONE);
		expect(asked().at(-1)).toEqual({ mode: "resync", since: OLDEST, cursor: "gi1.w.one" });
		box.bodyAnswers.push(GONE);
		expect(await older()).toEqual(DONE);
		expect(ids()).toEqual(["1", "21", "23", "24"]);
	});

	it("is listed from the start again when the plugin no longer knows the place", async () => {
		const { box, begin, older, ids, asked, later } = await setup();
		await begin();
		box.answers.push(reply(page("gi1.w.one", [old(21), old(22)], true)));
		await older();
		await later();
		box.answers.push(refusal("CURSOR_EXPIRED"));
		expect(await older()).toEqual({ worked: false, waitMs: 30_000 });
		await later(29_999);
		expect(await older()).toEqual({ worked: false, waitMs: 1 });
		await later(30_001);
		box.answers.push(reply(page("gh1.p.999", [old(23), old(24)])));
		expect(await older()).toEqual(DONE);
		expect(asked().map((request) => ("cursor" in request ? request.cursor : null))).toEqual([
			null,
			"gi1.w.one",
			null,
		]);
		expect(await older()).toEqual(DONE);
		expect(box.bodyCalls).toEqual([]);
		expect(ids()).toHaveLength(5);
	});

	it.each([
		["a failure", refusal("TRANSIENT")],
		["a change of labels", reply(page("gi1.w.two", [{ ...old(21), kind: "email.labels" }], true))],
		["the end of a message", reply(page("gh1.p.9", [{ kind: "email.deleted", providerId: "x" }]))],
		["the same place", reply(page("gi1.w.one", [old(21, [])], true))],
		["no mailbox position at its end", reply(page("gi1.w.two", [old(21, [])]))],
		["no page", reply({ changes: "none" })],
	])("is asked for again, slower and slower, after %s", async (_name, answer) => {
		const { box, begin, older, labels, asked, noted, later } = await setup();
		await begin();
		box.answers.push(reply(page("gi1.w.one", [], true)));
		await older();
		for (const waitMs of [30_000, 60_000, 120_000]) {
			await later();
			box.answers.push(answer);
			expect(await older()).toEqual({ worked: false, waitMs });
			await later(waitMs - 1);
			expect(await older()).toEqual({ worked: false, waitMs: 1 });
		}
		expect(asked().slice(1)).toEqual(
			Array(3).fill({ mode: "resync", since: OLDEST, cursor: "gi1.w.one" }),
		);
		expect(labels(21)).toEqual(["INBOX", "UNREAD"]);
		expect(noted()).toBe(4);
		expect(box.rows("SELECT 1 FROM jobs WHERE state='RUNNING'")).toEqual([]);
	});

	it("takes one page a minute, and only when changes would find room beside it", async () => {
		const { box, begin, older, asked, later } = await setup();
		await begin();
		box.services.budget.reserve(box.f.account.id, "body", 258);
		const { waitMs, worked } = await older();
		expect(worked).toBe(false);
		expect(waitMs).toBeGreaterThan(50_000);
		await later();
		box.answers.push(reply(page("gi1.w.one", [old(21)], true), 41));
		expect(await older()).toEqual(DONE);
		const second = await older();
		expect(second.worked).toBe(false);
		expect(asked()).toHaveLength(1);
		await later(second.waitMs);
		box.answers.push(reply(page("gi1.w.two", [old(22)], true), 41));
		expect(await older()).toEqual(DONE);
		expect(box.services.budget.reserve(box.f.account.id, "sync", 1_002)).toBeDefined();
	});

	it("is asked about one by one when its listing never ends", async () => {
		const { box, begin, older, asked, later } = await setup();
		await begin();
		box.f.store.write((sql) => sql.run("UPDATE gmail_rescans SET older_pages=4094"));
		box.answers.push(reply(page("gi1.w.one", [], true)));
		await older();
		await later();
		box.answers.push(reply(page("gi1.w.two", [], true)));
		await older();
		expect(asked()).toHaveLength(2);
		box.bodyAnswers.push(GONE);
		expect(await older()).toEqual(DONE);
		expect(box.bodyCalls).toHaveLength(1);
	});

	it("gives way to the next pass, and waits while that one is under way", async () => {
		const { box, begin, check, sync, older, journal, labels, asked, noted, later } = await setup();
		await begin();
		box.answers.push(reply(page("gi1.w.one", [old(21)], true)));
		await older();
		await later();
		box.answers.push(refusal("CURSOR_EXPIRED"), reply(page("gi1.w.new", [mail(1)], true)));
		await sync();
		await sync();
		box.calls.length = 0;
		expect((await older()).worked).toBe(false);
		box.answers.push(reply(page("gh1.p.400", [mail(2)])));
		await sync();
		expect((await older()).worked).toBe(false);
		expect(await check()).toEqual(DONE);
		expect(await older()).toEqual(DONE);
		box.clock.advance(60_000);
		box.answers.push(reply(page("gh1.p.400")), reply(page("gh1.p.999", [old(21, ["INBOX"])])));
		await sync();
		expect(await older()).toEqual(DONE);
		expect(asked().at(-1)).toEqual({ mode: "resync", since: OLDEST });
		expect(labels(21)).toEqual(["INBOX"]);
		expect(noted()).toBe(3);
		expect(journal()).toMatchObject({ completedAt: null });
	});

	it("rests while the mailbox itself gives no answer", async () => {
		const { box, begin, older, asked, later } = await setup();
		await begin();
		box.clock.advance(120_001);
		expect((await older()).worked).toBe(false);
		expect(asked()).toEqual([]);
		await later(0);
		box.answers.push(reply(page("gh1.p.999")));
		expect(await older()).toEqual(DONE);
	});

	it("keeps nothing of a page that comes after the account was replaced", async () => {
		const { box, begin, older } = await setup();
		await begin();
		const call = held();
		box.answers.push(call.answer);
		const before = box.ref();
		const running = older();
		await settle();
		box.f.database.write((scope) =>
			box.f.accounts.replace(scope, { ...box.f.account, alias: "dytest-new" }, 1),
		);
		call.end(reply(page("gh1.p.999", [old(21, ["INBOX"])])));
		expect((await running).worked).toBe(false);
		expect((await older(before)).worked).toBe(false);
		const stored = box.rows<{ labels: string }>(
			"SELECT label_json AS labels FROM content_messages WHERE provider_id='DYTEST-m21'",
		);
		expect(stored).toEqual([{ labels: '["INBOX","UNREAD"]' }]);
		expect((await older(box.ref({ generation: 2 }))).worked).toBe(false);
		// What is noted stays for the new connection.
		expect(box.rows("SELECT 1 FROM gmail_rescans")).toHaveLength(1);
	});

	it("breaks its page off for a message that is opened, and asks for it again", async () => {
		const { box, bodies, begin, older, asked, later } = await setup();
		await begin();
		const call = held();
		box.answers.push(call.answer);
		const running = older();
		await settle();
		const message = box.messages().find(({ providerId }) => providerId === "DYTEST-m22");
		const opening = bodies.open(box.ref(), message?.id ?? "");
		await settle();
		expect(call.signal()?.aborted).toBe(true);
		call.end(refusal("TRANSIENT"));
		expect(await running).toEqual({ worked: false, waitMs: 0 });
		// Until the message is there, no other page begins.
		expect(await older()).toEqual({ worked: false, waitMs: 1_000 });
		box.bodyAnswers.push(GONE);
		await bodies.step(box.ref(), new AbortController().signal);
		expect(await opening).toEqual({ kind: "unavailable", reason: "missing" });
		await later();
		box.answers.push(reply(page("gh1.p.999", [old(21)])));
		expect(await older()).toEqual(DONE);
		expect(asked()).toEqual(Array(2).fill({ mode: "resync", since: OLDEST }));
	});
});
