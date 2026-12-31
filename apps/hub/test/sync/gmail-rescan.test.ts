import { afterEach, describe, expect, it } from "vitest";
import { setGmailSyncStop } from "../../src/channels/gmail/cursor.ts";
import { GmailPolling } from "../../src/channels/gmail/job.ts";
import { GmailSync } from "../../src/channels/gmail/sync.ts";
import { type GmailBodyCall, transact } from "../../src/channels/gmail/sync-binding.ts";
import {
	deleteGmailRescan,
	GmailRescanCheck,
	readGmailRescan,
	recordGmailRescan,
} from "../../src/sync/gmail-rescan.ts";
import {
	body,
	DAY_MS,
	held,
	type Mailbox,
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

async function setup() {
	const box = await mailbox(opened);
	const stop = new AbortController();
	const sync = () => new GmailSync(box.services).step(box.ref(), stop.signal);
	const check = (ref = box.ref()) => new GmailRescanCheck(box.services).step(ref, stop.signal);
	const journal = () => box.f.store.read((sql) => readGmailRescan(sql, box.f.account.id));
	const ids = () => box.messages().map(({ providerId }) => providerId);
	/** Lets time pass, in which the mailbox goes on answering its polls. */
	const later = async (ms: number, cursor = "gh1.p.300") => {
		box.clock.advance(ms);
		box.answers.push(reply(page(cursor)));
		await sync();
	};
	/** A mailbox holding messages 1 to 4 whose position expired, up to its last rescan page. */
	const expired = async (...changes: ReturnType<typeof mail>[]) => {
		box.answers.push(
			reply(page("gh1.p.100", [mail(1), mail(2), mail(3), mail(4)])),
			refusal("CURSOR_EXPIRED"),
			reply(page("gi1.c.two", changes.slice(0, 1), true)),
			reply(page("gh1.p.300", changes.slice(1))),
		);
		for (let call = 0; call < 3; call++) await sync();
	};
	return { box, stop, sync, check, journal, ids, later, expired };
}

function hold(box: Mailbox) {
	const call = held();
	box.bodyAnswers.push(call.answer);
	return call;
}

describe("a complete pass", () => {
	it("is journalled as complete at once when it filled an empty mailbox", async () => {
		const { box, sync, check, journal } = await setup();
		box.answers.push(
			reply(page("gi1.c.one", [mail(1)], true)),
			reply(page("gh1.p.100", [mail(2)])),
		);
		await sync();
		expect(journal()).toBeUndefined();
		await sync();
		expect(journal()).toMatchObject({
			since: NOW - 30 * DAY_MS,
			scannedAt: NOW,
			completedAt: NOW,
			removed: 0,
			kept: 0,
		});
		expect(await check()).toMatchObject({ worked: false });
		expect(box.bodyCalls).toEqual([]);
	});

	it("removes an unlisted message only once Gmail says that it is gone", async () => {
		const { box, sync, check, journal, ids, expired } = await setup();
		await expired(mail(1), mail(3));
		expect(await check()).toMatchObject({ worked: false });
		await sync();
		expect(journal()).toMatchObject({ completedAt: null, removed: 0, kept: 0 });
		expect(ids()).toHaveLength(4);
		const trashed = body({ ...mail(4), labelIds: ["TRASH"] });
		const answer = (call: GmailBodyCall) =>
			call.message.providerId === "DYTEST-m2" ? GONE : trashed(call);
		box.bodyAnswers.push(answer, answer);
		for (let step = 0; step < 3; step++) expect(await check()).toEqual(DONE);
		expect(ids().toSorted()).toEqual(["DYTEST-m1", "DYTEST-m3", "DYTEST-m4"]);
		expect(journal()).toMatchObject({ completedAt: NOW, removed: 1, kept: 1 });
		expect(box.bodyCalls.map(({ message }) => message.providerId).toSorted()).toEqual([
			"DYTEST-m2",
			"DYTEST-m4",
		]);
		expect(box.messages().find(({ providerId }) => providerId === "DYTEST-m4")?.labelIds).toEqual([
			"TRASH",
		]);
		expect(box.checkpoint().cursor).toBe("gh1.p.300");
		expect(box.state().historyId).toBe("300");
		expect(await check()).toMatchObject({ worked: false });
	});

	it("goes on syncing from the same position between two checks", async () => {
		const { box, sync, check, ids, expired } = await setup();
		await expired(mail(1), mail(3));
		await sync();
		box.answers.push(reply(page("gh1.p.300")), reply(page("gh1.p.301", [mail(5)])));
		await sync();
		box.bodyAnswers.push(GONE);
		expect(await check()).toEqual(DONE);
		box.clock.advance(30_000);
		expect(await sync()).toEqual({ kind: "page", more: false, changes: 1 });
		expect(box.calls.at(-1)?.request).toEqual({ mode: "delta", cursor: "gh1.p.300" });
		expect(ids()).toContain("DYTEST-m5");
		expect(ids()).toHaveLength(4);
	});

	it("asks neither about mail stored after it, nor about older mail before that has its turn", async () => {
		const { box, sync, check, journal, expired } = await setup();
		await expired(mail(1), mail(2));
		box.f.store.write((sql) =>
			sql.run("UPDATE content_messages SET internal_date=? WHERE provider_id='DYTEST-m4'", [
				NOW - 30 * DAY_MS - 1,
			]),
		);
		await sync();
		box.answers.push(reply(page("gh1.p.301", [mail(5)])));
		await sync();
		box.bodyAnswers.push(GONE);
		expect(await check()).toEqual(DONE);
		expect(await check()).toEqual(DONE);
		expect(await check()).toMatchObject({ worked: false });
		expect(box.bodyCalls.map(({ message }) => message.providerId)).toEqual(["DYTEST-m3"]);
		expect(box.messages()).toHaveLength(4);
		expect(journal()).toMatchObject({ completedAt: null });
	});

	it("asks about a message as well that has grown older than the history since", async () => {
		const { box, sync, check, journal, later, expired } = await setup();
		await expired(mail(1), mail(2), mail(3));
		await sync();
		await later(31 * DAY_MS);
		box.bodyAnswers.push(GONE);
		expect(await check()).toEqual(DONE);
		expect(await check()).toEqual(DONE);
		expect(journal()).toMatchObject({ completedAt: box.clock.wallMs(), removed: 1, kept: 0 });
	});
});

describe("the notes of a pass", () => {
	it("hold what it did not list, also once its journal has been cleaned up", async () => {
		const { box, sync, check, journal, ids, expired } = await setup();
		await expired(mail(1), mail(3));
		await sync();
		box.f.store.write((sql) => {
			for (const table of ["sync_page_observations", "sync_scan_pages", "sync_scans"])
				sql.run(`DELETE FROM main.${table}`);
		});
		box.bodyAnswers.push(GONE, GONE);
		for (let step = 0; step < 3; step++) expect(await check()).toEqual(DONE);
		expect(await check()).toMatchObject({ worked: false });
		expect(ids().toSorted()).toEqual(["DYTEST-m1", "DYTEST-m3"]);
		expect(journal()).toMatchObject({ completedAt: NOW, removed: 2, kept: 0 });
		expect(box.rows("SELECT 1 FROM gmail_rescan_checks")).toEqual([]);
	});

	it("are made for a first listing too, as an earlier one may have broken off", async () => {
		const { box, sync, check, journal, expired } = await setup();
		await expired(mail(1), mail(3));
		await sync();
		const [pass] = box.rows<{ id: string; mode: string }>(
			"SELECT id,request_mode AS mode FROM sync_scans WHERE request_mode='resync'",
		);
		const scan = box.f.database.write((scope) =>
			box.services.cursors.get(scope, box.ref(), pass?.id ?? ""),
		);
		if (!scan) throw new Error("DYTEST scan is missing");
		transact(box.f.database, (_scope, sql) =>
			recordGmailRescan(sql, {
				account: box.ref(),
				userId: box.f.account.userId,
				scan: { ...scan, requestMode: "initial" },
				now: NOW,
			}),
		);
		expect(journal()).toMatchObject({ completedAt: null });
		expect(box.rows("SELECT 1 FROM gmail_rescan_checks")).toHaveLength(2);
		box.bodyAnswers.push(GONE);
		expect(await check()).toEqual(DONE);
	});

	it("do not count a message that the mailbox's own changes removed first", async () => {
		const { box, sync, check, journal, expired } = await setup();
		await expired(mail(1), mail(2), mail(3));
		await sync();
		box.answers.push(
			reply(page("gh1.p.301", [{ kind: "email.deleted", providerId: "DYTEST-m4" }])),
		);
		await sync();
		expect(await check()).toEqual(DONE);
		expect(await check()).toEqual(DONE);
		expect(await check()).toMatchObject({ worked: false });
		expect(box.bodyCalls).toEqual([]);
		expect(journal()).toMatchObject({ completedAt: NOW, removed: 0, kept: 0 });
	});

	it("wait while the mailbox is listed again, and give way to those of that listing", async () => {
		const { box, sync, check, journal, expired } = await setup();
		await expired(mail(1), mail(3));
		await sync();
		box.answers.push(
			refusal("CURSOR_EXPIRED"),
			reply(page("gi1.w.one", [mail(4)], true)),
			reply(page("gh1.p.400", [mail(1), mail(3)])),
		);
		await sync();
		await sync();
		expect(await check()).toMatchObject({ worked: false });
		expect(box.bodyCalls).toEqual([]);
		expect(await sync()).toEqual({ kind: "page", more: false, changes: 2 });
		expect(box.calls.at(-1)?.request).toMatchObject({ mode: "resync", cursor: "gi1.w.one" });
		box.bodyAnswers.push(GONE);
		expect(await check()).toEqual(DONE);
		expect(await check()).toEqual(DONE);
		expect(box.bodyCalls.map(({ message }) => message.providerId)).toEqual(["DYTEST-m2"]);
		expect(journal()).toMatchObject({ completedAt: NOW, removed: 1 });
	});
});

describe("an unfinished pass", () => {
	it("proves nothing, however long it stays unfinished", async () => {
		const { box, check, journal, ids, expired } = await setup();
		await expired(mail(1));
		const [open] = box.rows<{ id: string }>("SELECT id FROM sync_scans WHERE status='active'");
		const first = journal();
		expect(first?.completedAt).toBe(NOW);
		expect(first?.scanId).not.toBe(open?.id);
		expect(await check()).toMatchObject({ worked: false });
		await box.restart();
		box.clock.advance(DAY_MS);
		expect(await check()).toMatchObject({ worked: false });
		expect(journal()).toEqual(first);
		expect(box.bodyCalls).toEqual([]);
		expect(ids()).toHaveLength(4);
	});

	it("continues after a restart with the first message that is not settled yet", async () => {
		const { box, sync, check, journal, ids, expired } = await setup();
		await expired(mail(1));
		await sync();
		box.bodyAnswers.push(GONE);
		await check();
		await box.restart();
		box.bodyAnswers.push(GONE, GONE);
		expect(await check()).toEqual(DONE);
		expect(await check()).toEqual(DONE);
		expect(await check()).toEqual(DONE);
		expect(new Set(box.bodyCalls.map(({ message }) => message.providerId)).size).toBe(3);
		expect(journal()).toMatchObject({ completedAt: NOW, removed: 3 });
		expect(ids()).toEqual(["DYTEST-m1"]);
	});

	it("asks about a message until Gmail answers, slower and slower", async () => {
		const { box, sync, check, journal, ids, later, expired } = await setup();
		await expired(mail(1), mail(2), mail(3));
		await sync();
		const waits: number[] = [];
		for (let tries = 0; tries < 102; tries++) {
			box.bodyAnswers.push(refusal("TRANSIENT"));
			const { waitMs } = await check();
			waits.push(waitMs / 1_000);
			await later(waitMs - 1);
			expect(await check()).toEqual({ worked: false, waitMs: 1 });
			await later(1);
		}
		expect(waits.slice(0, 7)).toEqual([30, 60, 120, 240, 480, 960, 1_920]);
		expect(new Set(waits.slice(7))).toEqual(new Set([3_600]));
		expect(journal()).toMatchObject({ completedAt: null, removed: 0, kept: 0 });
		expect(ids()).toHaveLength(4);
		box.bodyAnswers.push(GONE);
		expect(await check()).toEqual(DONE);
		expect(await check()).toEqual(DONE);
		expect(box.bodyCalls).toHaveLength(103);
		expect(journal()).toMatchObject({ completedAt: box.clock.wallMs(), removed: 1, kept: 0 });
		expect(ids()).toHaveLength(3);
	});

	it("waits as long as Gmail says, also when another pass ends meanwhile", async () => {
		const { box, sync, check, later, expired } = await setup();
		await expired(mail(1), mail(2), mail(3));
		await sync();
		box.bodyAnswers.push(refusal("RATE_LIMITED", 3_600_000));
		expect(await check()).toEqual({ worked: false, waitMs: 3_600_000 });
		await later(1_800_000);
		box.answers.push(
			refusal("CURSOR_EXPIRED"),
			reply(page("gh1.p.400", [mail(1), mail(2), mail(3)])),
		);
		await sync();
		await sync();
		expect((await check()).worked).toBe(false);
		await later(1_799_999, "gh1.p.400");
		expect((await check()).worked).toBe(false);
		expect(box.bodyCalls).toHaveLength(1);
		await later(1, "gh1.p.400");
		// The hub's own pause counts when it is the longer one.
		box.bodyAnswers.push(refusal("RATE_LIMITED", 1_000));
		expect(await check()).toEqual({ worked: false, waitMs: 30_000 });
	});

	it("asks about the others first when one message never gets an answer", async () => {
		const { box, sync, check, journal, later, expired } = await setup();
		await expired(mail(1));
		await sync();
		let stuck: string | undefined;
		const answer = ({ message: { providerId } }: GmailBodyCall) => {
			stuck ??= providerId;
			return providerId === stuck ? refusal("TRANSIENT") : GONE;
		};
		box.bodyAnswers.push(answer, answer, answer, answer);
		expect(await check()).toEqual({ worked: false, waitMs: 30_000 });
		await later(30_000);
		expect(await check()).toEqual(DONE);
		expect(await check()).toEqual(DONE);
		expect(await check()).toEqual({ worked: false, waitMs: 30_000 });
		expect(box.bodyCalls.map(({ message }) => message.providerId === stuck)).toEqual([
			true,
			false,
			false,
			true,
		]);
		expect(journal()).toMatchObject({ completedAt: null, removed: 2, kept: 0 });
	});

	it("keeps a message whose answer is too large to take", async () => {
		const { box, sync, check, journal, ids, expired } = await setup();
		await expired(mail(1), mail(2), mail(3));
		await sync();
		box.bodyAnswers.push(refusal("QUOTA_EXCEEDED"));
		expect(await check()).toEqual(DONE);
		expect(await check()).toEqual(DONE);
		expect(journal()).toMatchObject({ completedAt: NOW, removed: 0, kept: 1 });
		expect(ids()).toHaveLength(4);
	});

	it("asks no more once the sign-in has ended", async () => {
		const { box, stop, sync, check, journal, expired } = await setup();
		await expired(mail(1));
		await sync();
		const polling = new GmailPolling(box.services);
		box.bodyAnswers.push(refusal("AUTH_EXPIRED"), refusal("AUTH_EXPIRED"));
		expect(await check()).toEqual({ worked: false, waitMs: 30_000 });
		box.answers.push(refusal("AUTH_REVOKED"));
		for (let quarter = 0; quarter < 96; quarter++) {
			await polling.step(box.ref(), stop.signal);
			await check();
			box.clock.advance(900_000);
		}
		expect(box.state().stopCode).toBe("AUTH_REVOKED");
		expect(box.bodyCalls).toHaveLength(1);
		expect(journal()).toMatchObject({ completedAt: null });
	});

	it("rests while the mailbox itself gives no answer", async () => {
		const { box, sync, check, later, expired } = await setup();
		await expired(mail(1), mail(2), mail(3));
		await sync();
		box.clock.advance(120_001);
		expect((await check()).worked).toBe(false);
		expect(box.bodyCalls).toEqual([]);
		await later(0);
		box.bodyAnswers.push(GONE);
		expect(await check()).toEqual(DONE);
	});

	it("does not wait for a time that a clock set back has moved far away", async () => {
		const { box, sync, check, later, expired } = await setup();
		await expired(mail(1), mail(2), mail(3));
		await sync();
		box.bodyAnswers.push(refusal("TRANSIENT"));
		await check();
		box.clock.setWall(NOW - 2 * DAY_MS);
		await later(0);
		box.bodyAnswers.push(GONE);
		expect(await check()).toEqual(DONE);
	});

	it("waits while polling is stopped", async () => {
		const { box, sync, check, expired } = await setup();
		await expired(mail(1));
		await sync();
		const { id: accountId, userId } = box.f.account;
		const key = { accountId, userId, generation: box.f.generation };
		const stop = (code: "AUTH_EXPIRED" | null) =>
			transact(box.f.database, (_scope, sql) => setGmailSyncStop(sql, key, code));
		stop("AUTH_EXPIRED");
		expect(await check()).toMatchObject({ worked: false });
		expect(box.bodyCalls).toEqual([]);
		stop(null);
		box.bodyAnswers.push(GONE);
		expect(await check()).toEqual(DONE);
	});
});

describe("fences around a check", () => {
	it("removes nothing when the account is replaced while Gmail is being asked", async () => {
		const { box, sync, check, journal, ids, later, expired } = await setup();
		await expired(mail(1));
		await sync();
		const call = hold(box);
		const running = check();
		await settle();
		const before = box.ref();
		box.f.database.write((scope) =>
			box.f.accounts.replace(scope, { ...box.f.account, alias: "dytest-new" }, 1),
		);
		call.end(GONE);
		expect((await running).worked).toBe(false);
		expect(box.rows("SELECT id FROM content_messages")).toHaveLength(4);
		expect((await check(before)).worked).toBe(false);
		expect(box.bodyCalls).toHaveLength(1);
		// The new connection goes on with the same stored mail, once it has caught up.
		box.f.generation = 2;
		expect((await check()).worked).toBe(false);
		await later(60_000);
		box.bodyAnswers.push(GONE, GONE, GONE);
		for (let step = 0; step < 4; step++) expect(await check()).toEqual(DONE);
		expect(ids()).toEqual(["DYTEST-m1"]);
		expect(journal()).toMatchObject({ completedAt: expect.any(Number), removed: 3, kept: 0 });
	});

	it("removes nothing once the process has been replaced", async () => {
		const { box, sync, check, expired } = await setup();
		await expired(mail(1));
		await sync();
		const call = hold(box);
		const lost = check();
		await settle();
		await box.restart();
		call.end(GONE);
		await lost;
		expect(box.messages()).toHaveLength(4);
	});

	it.each([
		["another message", { providerId: "DYTEST-other" }],
		["no raw message", { raw: undefined }],
	])("refuses an answer with %s", async (_name, overrides) => {
		const { box, sync, check, ids, expired } = await setup();
		await expired(mail(1), mail(2), mail(3));
		await sync();
		box.bodyAnswers.push(async (call) => {
			const answer = await body(mail(4))(call);
			if (answer.kind !== "result") throw new Error("DYTEST answer");
			const { message } = answer.value as { message: object };
			return reply({ message: { ...message, ...overrides } });
		});
		expect(await check()).toEqual({ worked: false, waitMs: 30_000 });
		expect(ids()).toHaveLength(4);
	});

	it("leaves most of the read budget to syncing and to bodies", async () => {
		const { box, sync, check, expired } = await setup();
		await expired(mail(1));
		await sync();
		box.services.budget.reserve(box.f.account.id, "sync", 1_330);
		const { worked, waitMs } = await check();
		expect(worked).toBe(false);
		expect(waitMs).toBeGreaterThan(0);
		expect(box.bodyCalls).toEqual([]);
	});

	it("can be removed with the account", async () => {
		const { box, sync, journal, expired } = await setup();
		await expired(mail(1));
		await sync();
		const remove = () => box.f.store.write((sql) => deleteGmailRescan(sql, box.f.account.id));
		expect(remove()).toBe(1);
		expect(remove()).toBe(0);
		expect(journal()).toBeUndefined();
	});
});
