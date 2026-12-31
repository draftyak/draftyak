import type { NormalizedChange } from "@draftyak/protocol/normalized-change";
import { afterEach, describe, expect, it } from "vitest";
import {
	GMAIL_CHANGES_UNITS,
	GMAIL_LISTING_UNITS,
	GmailSync,
} from "../../src/channels/gmail/sync.ts";
import { newId } from "../../src/kernel/ids.ts";
import { settle } from "../kernel/fake-clock.ts";
import type { NativeApplyFixture } from "../sync/apply-fixture.ts";
import { DAY_MS, held, mail, mailbox, NOW, page, refusal, reply } from "./sync-fixture.ts";

const opened: NativeApplyFixture[] = [];
afterEach(async () => {
	for (const f of opened.splice(0)) await f.cleanup();
});

const DONE = (changes: number) => ({ kind: "page", more: false, changes });
const MORE = (changes: number) => ({ kind: "page", more: true, changes });
const FAILED = { kind: "failed", error: { code: "TRANSIENT" } };
const STALE = { kind: "stale" };

async function setup(options?: { historyLimitDays?: number }) {
	const box = await mailbox(opened, options);
	const stop = new AbortController();
	const step = (ref = box.ref()) => new GmailSync(box.services).step(ref, stop.signal);
	/** Finishes the first pass, so the mailbox stands at history ID 100. */
	const caughtUp = async (changes: NormalizedChange[] = []) => {
		box.answers.push(reply(page("gh1.p.100", changes)));
		expect(await step()).toEqual(DONE(changes.length));
		box.calls.length = 0;
	};
	const jobs = () =>
		box.rows<{ state: string; attempts: number }>("SELECT state,attempts FROM jobs ORDER BY seq");
	const scans = () => box.rows<{ status: string }>("SELECT status FROM sync_scans ORDER BY rowid");
	return { box, stop, step, caughtUp, jobs, scans };
}

describe("a pass over the mailbox", () => {
	it.each([7, 30, 90])("starts the configured %i days back", async (historyLimitDays) => {
		const { box, step } = await setup({ historyLimitDays });
		box.answers.push(reply(page("gh1.p.100")));
		expect(await step()).toEqual(DONE(0));
		expect(box.calls[0]?.request).toEqual({
			mode: "initial",
			since: NOW - historyLimitDays * DAY_MS,
		});
		expect(box.calls[0]?.account).toEqual(box.ref());
	});

	it("takes in no mail from before these days, but labels what it has of it", async () => {
		const { box, step } = await setup({ historyLimitDays: 7 });
		const past = (id: number, labelIds: string[]) =>
			mail(id, { internalDate: NOW - 7 * DAY_MS - 1, labelIds });
		box.answers.push(
			reply(page("gi1.w.one", [mail(1), past(2, ["INBOX"])], true)),
			reply(page("gh1.p.100", [mail(3, { internalDate: NOW - 7 * DAY_MS })])),
			reply(page("gh1.p.110", [past(2, ["INBOX"]), past(3, ["INBOX", "STARRED"])])),
		);
		for (let pages = 3; pages > 0; pages--) await step();
		expect(box.messages()).toMatchObject([
			{ providerId: "DYTEST-m1" },
			{ providerId: "DYTEST-m3", labelIds: ["INBOX", "STARRED"] },
		]);
		expect(box.rows("SELECT internal_date AS at FROM content_messages ORDER BY id")).toEqual([
			{ at: NOW - 60_000 },
			{ at: NOW - 7 * DAY_MS },
		]);
	});

	it("stores each page with its position and moves the mailbox position at the end", async () => {
		const { box, step, jobs, scans } = await setup();
		box.answers.push(
			reply(page("gi1.c.one", [mail(1), mail(2)], true)),
			reply(page("gh1.p.100", [mail(3)])),
			reply(page("gh1.p.105", [{ kind: "email.deleted", providerId: "DYTEST-m2" }])),
		);
		expect(await step()).toEqual(MORE(2));
		expect(box.checkpoint()).toEqual({ cursor: "gi1.c.one", revision: 1 });
		expect(box.state().historyId).toBeNull();
		expect(await step()).toEqual(DONE(1));
		expect(box.checkpoint()).toEqual({ cursor: "gh1.p.100", revision: 2 });
		expect(box.state()).toEqual({ historyId: "100", syncedAt: NOW, stopCode: null });
		box.clock.advance(30_000);
		expect(await step()).toEqual(DONE(1));
		expect(box.state()).toEqual({ historyId: "105", syncedAt: NOW + 30_000, stopCode: null });
		expect(box.calls.map(({ request }) => request)).toEqual([
			{ mode: "initial", since: NOW - 30 * DAY_MS },
			{ mode: "initial", since: NOW - 30 * DAY_MS, cursor: "gi1.c.one" },
			{ mode: "delta", cursor: "gh1.p.100" },
		]);
		expect(box.messages().map(({ providerId }) => providerId)).toEqual(["DYTEST-m1", "DYTEST-m3"]);
		expect(jobs().every(({ state }) => state === "SUCCEEDED")).toBe(true);
		expect(scans()).toEqual([{ status: "waiting" }, { status: "waiting" }]);
	});

	it("ends in the same mailbox when pages repeat and reorder changes", async () => {
		const { box, step } = await setup();
		const labels = (labelIds: string[]): NormalizedChange => ({
			kind: "email.labels",
			providerId: "DYTEST-m1",
			threadId: "DYTEST-t1",
			labelIds,
		});
		box.answers.push(
			reply(page("gi1.c.one", [mail(1), mail(2), mail(1)], true)),
			reply(page("gi1.c.two", [mail(2), mail(1)], true)),
			reply(page("gh1.p.100", [mail(2)])),
		);
		for (let left = 3; left > 0; left--) await step();
		const before = box.messages();
		expect(before.map(({ providerId }) => providerId).sort()).toEqual(["DYTEST-m1", "DYTEST-m2"]);
		box.answers.push(
			reply(
				page(
					"gh1.c.100.110.dG9r",
					[labels(["INBOX"]), { kind: "email.deleted", providerId: "DYTEST-m2" }, mail(2)],
					true,
				),
			),
			reply(
				page("gh1.p.110", [
					labels(["STARRED"]),
					{ kind: "email.deleted", providerId: "DYTEST-m2" },
					{ kind: "email.deleted", providerId: "DYTEST-m2" },
					{ kind: "email.deleted", providerId: "DYTEST-never-seen" },
				]),
			),
		);
		expect(await step()).toEqual(MORE(3));
		expect(await step()).toEqual(DONE(4));
		expect(box.messages()).toEqual([
			expect.objectContaining({
				id: before.find(({ providerId }) => providerId === "DYTEST-m1")?.id,
				providerId: "DYTEST-m1",
				labelIds: ["STARRED"],
			}),
		]);
	});

	it("goes on in another pass once one has as many pages of changes as it may", async () => {
		const { box, step, caughtUp, scans } = await setup();
		await caughtUp();
		box.answers.push(
			reply(page("gh1.n.101", [mail(1)], true)),
			reply(page("gh1.n.102", [mail(2)], true)),
			reply(page("gh1.n.102", [mail(2)], true)),
			reply(page("gh1.p.103", [mail(3)])),
		);
		expect(await step()).toEqual(MORE(1));
		box.f.store.write((sql) => sql.run("UPDATE sync_scans SET ordinal=4095 WHERE status='active'"));
		expect(await step()).toEqual(MORE(0));
		expect(await step()).toEqual(MORE(1));
		expect(await step()).toEqual(DONE(1));
		const asked = ["gh1.p.100", "gh1.n.101", "gh1.n.101", "gh1.n.102"];
		expect(box.calls.map(({ request }) => request)).toEqual(
			asked.map((cursor) => ({ mode: "delta", cursor })),
		);
		expect(scans().map(({ status }) => status)).toEqual(["waiting", "cancelled", "waiting"]);
		expect(box.messages()).toHaveLength(3);
		expect(box.state().historyId).toBe("103");
	});

	it("reuses one job for an unchanged mailbox and closes it after fifteen polls", async () => {
		const { box, step, caughtUp, jobs, scans } = await setup();
		await caughtUp();
		for (let poll = 1; poll <= 14; poll++) {
			box.clock.advance(30_000);
			box.answers.push(reply(page("gh1.p.100")));
			expect(await step()).toEqual(DONE(0));
		}
		expect(jobs()).toEqual([
			{ state: "SUCCEEDED", attempts: 1 },
			{ state: "PENDING", attempts: 14 },
		]);
		expect(box.state().syncedAt).toBe(NOW + 14 * 30_000);
		expect(box.checkpoint().revision).toBe(1);
		box.answers.push(reply(page("gh1.p.100")), reply(page("gh1.p.101", [mail(1)])));
		expect(await step()).toEqual(DONE(0));
		expect(scans()).toEqual([{ status: "waiting" }, { status: "waiting" }]);
		expect(await step()).toEqual(DONE(1));
		expect(box.messages()).toHaveLength(1);
		expect(box.state().historyId).toBe("101");
	});
});

describe("a page that cannot be accepted", () => {
	const heavy = Array.from({ length: 100 }, (_, index) =>
		mail(index, {
			labelIds: Array.from({ length: 256 }, (_, n) => `L${n}-`.padEnd(200, "x")),
		}),
	);
	it.each([
		["an unknown field", { ...page("gh1.p.120", [mail(1)]), extra: true }],
		[
			"too many changes",
			page(
				"gh1.p.120",
				Array.from({ length: 501 }, (_, n) => mail(n)),
			),
		],
		["too many bytes", page("gh1.p.120", heavy)],
		["a finished pass without a position", page("gh1.c.100.120.dG9r", [mail(1)])],
		["an unfinished pass that repeats its request", page("gh1.p.100", [mail(1)], true)],
		[
			"another channel's change",
			page("gh1.p.120", [mail(1), { kind: "chat.deleted", channelId: "C1", ts: "1.2" }]),
		],
		["a change that is not one", { ...page("gh1.p.120"), changes: [{ kind: "email.message" }] }],
		["a proxy", new Proxy(page("gh1.p.120", [mail(1)]), {})],
		[
			"a getter",
			Object.defineProperty(page("gh1.p.120"), "changes", {
				enumerable: true,
				get: () => [mail(1)],
			}),
		],
		["nothing", undefined],
	])("stores nothing of %s and asks again", async (_name, value) => {
		const { box, step, caughtUp, jobs } = await setup();
		await caughtUp();
		box.answers.push(reply(value), reply(page("gh1.p.120", [mail(1)])));
		expect(await step()).toEqual(FAILED);
		expect(box.messages()).toEqual([]);
		expect(box.checkpoint()).toEqual({ cursor: "gh1.p.100", revision: 1 });
		expect(box.state().historyId).toBe("100");
		expect(jobs().at(-1)?.state).toBe("PENDING");
		expect(await step()).toEqual(DONE(1));
		expect(box.calls[1]?.request).toEqual(box.calls[0]?.request);
		expect(box.state().historyId).toBe("120");
	});

	it("refuses pages that go round in a circle", async () => {
		const { box, step } = await setup();
		box.answers.push(
			reply(page("gi1.c.one", [mail(1)], true)),
			reply(page("gi1.c.two", [mail(2)], true)),
			reply(page("gi1.c.one", [mail(3)], true)),
		);
		expect(await step()).toEqual(MORE(1));
		expect(await step()).toEqual(MORE(1));
		expect(await step()).toEqual(FAILED);
		expect(box.checkpoint()).toEqual({ cursor: "gi1.c.two", revision: 2 });
		expect(box.messages()).toHaveLength(2);
	});

	it("never moves back: an answer below the stored position starts a rescan", async () => {
		const { box, step, caughtUp } = await setup();
		await caughtUp([mail(1)]);
		box.answers.push(
			reply(page("gh1.p.99", [{ kind: "email.deleted", providerId: "DYTEST-m1" }])),
			reply(page("gh1.p.42", [mail(1), mail(2)])),
		);
		expect(await step()).toEqual({ kind: "rescan" });
		expect(box.state().historyId).toBe("100");
		expect(box.checkpoint()).toEqual({ cursor: "gh1.p.100", revision: 1 });
		expect(box.messages()).toHaveLength(1);
		expect(await step()).toEqual(DONE(2));
		expect(box.calls[1]?.request).toEqual({ mode: "resync", since: NOW - 30 * DAY_MS });
		expect(box.state().historyId).toBe("42");
		expect(box.messages()).toHaveLength(2);
	});
});

describe("a clock that was ahead by more than the chosen days", () => {
	const AHEAD_MS = 8 * DAY_MS;

	it.each([
		["with mail", [mail(5)], false],
		["without any mail", [], false],
		["with mail that was signed in again", [mail(5)], true],
		["without any mail that was signed in again", [], true],
	])("keeps nothing back that arrives in a mailbox %s", async (_name, had, again) => {
		const { box, step, caughtUp } = await setup({ historyLimitDays: 7 });
		await caughtUp(had);
		const { f } = box;
		if (again)
			({ generation: f.generation } = f.database.write((scope) =>
				f.accounts.replace(scope, f.account, f.generation),
			));
		box.clock.setWall(NOW + AHEAD_MS);
		const past = mail(3, { internalDate: NOW - 7 * DAY_MS - 1 });
		box.answers.push(reply(page("gh1.p.110", [mail(1), mail(2), past])));
		expect(await step()).toEqual(DONE(3));
		const wanted = [mail(1), mail(2), ...had].map(({ providerId }) => providerId);
		expect(
			box
				.messages()
				.map(({ providerId }) => providerId)
				.toSorted(),
		).toEqual(wanted);
	});

	it("lists once more what a listing left out, after all changes that wait", async () => {
		const { box, step, caughtUp } = await setup({ historyLimitDays: 7 });
		box.clock.setWall(NOW + AHEAD_MS);
		await caughtUp();
		box.clock.setWall(NOW);
		box.answers.push(
			reply(page("gh1.p.110", [mail(1)])),
			reply(page("gh1.p.110")),
			reply(page("gh1.p.110", [mail(1), mail(2)])),
			reply(page("gh1.p.110")),
		);
		expect(await step()).toEqual(DONE(1));
		expect(await step()).toEqual({ kind: "rescan" });
		expect(await step()).toEqual(DONE(2));
		expect(await step()).toEqual(DONE(0));
		expect(box.calls.map(({ request }) => request)).toEqual([
			{ mode: "delta", cursor: "gh1.p.100" },
			{ mode: "delta", cursor: "gh1.p.110" },
			{ mode: "resync", since: NOW - 7 * DAY_MS },
			{ mode: "delta", cursor: "gh1.p.110" },
		]);
		expect(box.messages()).toHaveLength(2);
	});

	it("lists nothing more while the clock is behind the mail", async () => {
		const { box, step, caughtUp } = await setup({ historyLimitDays: 7 });
		await caughtUp([mail(1)]);
		for (const wall of [NOW - 3 * DAY_MS, NOW]) {
			box.clock.setWall(wall);
			box.answers.push(reply(page("gh1.p.100")));
			expect(await step()).toEqual(DONE(0));
		}
	});
});

describe("an expired position", () => {
	it("rescans from the configured limit, once per pass, and starts over if that expires too", async () => {
		const { box, step, caughtUp, scans } = await setup({ historyLimitDays: 10 });
		await caughtUp();
		box.clock.advance(3 * DAY_MS);
		box.answers.push(
			refusal("CURSOR_EXPIRED"),
			reply(page("gi1.c.one", [mail(1)], true)),
			refusal("CURSOR_EXPIRED"),
			reply(page("gh1.p.300", [mail(1)])),
		);
		expect(await step()).toEqual({ kind: "rescan" });
		expect(await step()).toEqual(MORE(1));
		expect(await step()).toEqual(FAILED);
		expect(await step()).toEqual(DONE(1));
		const since = NOW + 3 * DAY_MS - 10 * DAY_MS;
		expect(box.calls.map(({ request }) => request)).toEqual([
			{ mode: "delta", cursor: "gh1.p.100" },
			{ mode: "resync", since },
			{ mode: "resync", since, cursor: "gi1.c.one" },
			{ mode: "initial", since },
		]);
		expect(scans().map(({ status }) => status)).toEqual(["waiting", "cancelled", "waiting"]);
		expect(box.state().historyId).toBe("300");
		expect(box.messages()).toHaveLength(1);
	});

	it("lists the mailbox anew once a page has failed as often as its job may", async () => {
		const { box, step, scans } = await setup();
		box.answers.push(reply(page("gi1.c.one", [mail(1)], true)));
		expect(await step()).toEqual(MORE(1));
		for (let attempt = 0; attempt < 20; attempt++) {
			box.answers.push(refusal("TRANSIENT"));
			expect(await step()).toEqual(FAILED);
			box.clock.advance(60_000);
		}
		expect(scans()).toEqual([{ status: "failed" }]);
		box.calls.length = 0;
		box.answers.push(reply(page("gh1.p.100", [mail(1), mail(2)])));
		expect(await step()).toEqual(DONE(2));
		const since = NOW + 20 * 60_000 - 30 * DAY_MS;
		expect(box.calls.map(({ request }) => request)).toEqual([{ mode: "initial", since }]);
		expect(box.messages()).toHaveLength(2);
		expect(box.state().historyId).toBe("100");
	});
});

describe("a listing", () => {
	it("cannot delete stored mail, neither on its first page nor on its last", async () => {
		const { box, step, caughtUp } = await setup();
		await caughtUp([mail(1), mail(2)]);
		const gone: NormalizedChange = { kind: "email.deleted", providerId: "DYTEST-m2" };
		box.answers.push(
			refusal("CURSOR_EXPIRED"),
			reply(page("gi1.c.one", [mail(1), gone], true)),
			reply(page("gi1.c.one", [mail(1)], true)),
			reply(page("gh1.p.300", [gone])),
		);
		expect(await step()).toEqual({ kind: "rescan" });
		expect(await step()).toEqual(FAILED);
		expect(await step()).toEqual(MORE(1));
		expect(await step()).toEqual(FAILED);
		expect(box.messages()).toHaveLength(2);
		expect(box.state().historyId).toBe("100");
		expect(box.checkpoint().cursor).toBe("gi1.c.one");
	});
});

describe("crashes and restarts", () => {
	it("undoes the whole page when the process fails between the data and the position", async () => {
		const { box, step, jobs } = await setup();
		const { f } = box;
		// A position of a later generation refuses this one, after the page's data was written.
		f.store.write((sql) =>
			sql.run(
				"INSERT INTO gmail_sync_state(account_id,user_id,generation,history_id,synced_at,stop_code) VALUES(?,?,?,'900',?,NULL)",
				[f.account.id, f.account.userId, f.generation + 1, NOW],
			),
		);
		box.answers.push(reply(page("gh1.p.100", [mail(1)])), reply(page("gh1.p.100", [mail(1)])));
		expect(await step()).toEqual(FAILED);
		expect(box.messages()).toEqual([]);
		expect(box.checkpoint()).toEqual({ cursor: null, revision: 0 });
		expect(box.rows("SELECT * FROM sync_scan_pages")).toEqual([]);
		expect(jobs()).toEqual([{ state: "RUNNING", attempts: 1 }]);
		f.store.write((sql) => sql.run("DELETE FROM gmail_sync_state"));
		expect(await step()).toEqual({ kind: "wait", waitMs: 1_000 });
		box.clock.advance(30_000);
		expect(await step()).toEqual(DONE(1));
		expect(box.calls[1]?.request).toEqual(box.calls[0]?.request);
		expect(box.messages()).toHaveLength(1);
		expect(box.state().historyId).toBe("100");
	});

	it("asks for the interrupted page again in the next process and stores it once", async () => {
		const { box, step } = await setup();
		const call = held();
		box.answers.push(
			reply(page("gi1.c.one", [mail(1)], true)),
			call.answer,
			reply(page("gh1.p.100", [mail(1), mail(2)])),
		);
		expect(await step()).toEqual(MORE(1));
		const lost = step();
		await settle();
		expect(box.calls).toHaveLength(2);
		await box.restart();
		call.end(reply(page("gh1.p.100", [mail(1), mail(2)])));
		expect(await lost).toEqual(STALE);
		expect(box.messages()).toHaveLength(1);
		expect(await step()).toEqual({ kind: "wait", waitMs: 1_000 });
		box.clock.advance(30_000);
		expect(await step()).toEqual(DONE(2));
		expect(box.calls[2]?.request).toEqual(box.calls[1]?.request);
		expect(box.messages()).toHaveLength(2);
		expect(box.state().historyId).toBe("100");
	});
});

describe("fences around a running page", () => {
	it("does nothing for an account reference that is not the current one", async () => {
		const { box, step } = await setup();
		for (const ref of [
			box.ref({ generation: 2 }),
			box.ref({ mode: "read_only" }),
			box.ref({ ownerEpoch: box.ref().ownerEpoch + 1 }),
			box.ref({ pluginInstanceId: newId() }),
			box.ref({ accountId: newId() }),
		])
			expect(await step(ref)).toEqual(STALE);
		expect(box.calls).toEqual([]);
		expect(box.rows("SELECT * FROM jobs")).toEqual([]);
	});

	it.each(["before", "after"] as const)(
		"stores nothing once the account is removed, %s the lease is renewed",
		async (when) => {
			const { box, step, caughtUp } = await setup();
			await caughtUp([mail(1)]);
			const { f } = box;
			const call = held();
			box.answers.push(call.answer);
			const running = step();
			await settle();
			f.database.write((scope) =>
				f.accounts.replace(scope, { ...f.account, status: "disconnecting" }, f.generation),
			);
			if (when === "after") {
				box.clock.advance(10_000);
				await settle();
				expect(call.signal()?.aborted).toBe(true);
			}
			call.end(reply(page("gh1.p.200", [mail(2)])));
			expect(await running).toEqual(STALE);
			expect(box.rows("SELECT provider_id FROM content_messages")).toEqual([
				{ provider_id: "DYTEST-m1" },
			]);
			expect(box.rows("SELECT history_id FROM gmail_sync_state")).toEqual([{ history_id: "100" }]);
			expect(await step()).toEqual(STALE);
			expect(box.calls).toHaveLength(1);
		},
	);

	it("drops the page of a cancelled job and goes on with a new one", async () => {
		const { box, step, caughtUp, scans } = await setup();
		await caughtUp();
		const { f } = box;
		const call = held();
		box.answers.push(call.answer, reply(page("gh1.p.200", [mail(2)])));
		const running = step();
		await settle();
		const jobId = box.calls[0]?.jobId ?? "";
		expect(f.database.write((scope) => f.jobs.cancel(scope, jobId))).toBe(true);
		call.end(reply(page("gh1.p.200", [mail(1)])));
		expect((await running).kind).toBe("failed");
		expect(box.messages()).toEqual([]);
		expect(box.state().historyId).toBe("100");
		expect(await step()).toEqual(DONE(1));
		expect(scans().map(({ status }) => status)).toEqual(["waiting", "cancelled", "waiting"]);
		expect(box.messages().map(({ providerId }) => providerId)).toEqual(["DYTEST-m2"]);
	});

	it("starts from the new checkpoint when another writer moved it between two pages", async () => {
		const { box, step, caughtUp, scans } = await setup();
		await caughtUp();
		const { f } = box;
		box.answers.push(reply(page("gh1.p.100")), reply(page("gh1.p.101")));
		expect(await step()).toEqual(DONE(0));
		const lease = f.lease();
		f.database.write((scope) =>
			f.model.applyPage(
				scope,
				lease,
				f.page([mail(9)], {
					expectedCursor: "gh1.p.100",
					expectedRevision: 1,
					cursor: "gh1.p.100",
				}),
			),
		);
		expect(await step()).toEqual(DONE(0));
		expect(box.calls.at(-1)?.request).toEqual({ mode: "delta", cursor: "gh1.p.100" });
		expect(box.checkpoint()).toEqual({ cursor: "gh1.p.101", revision: 3 });
		expect(scans().map(({ status }) => status)).toEqual(["waiting", "cancelled", "waiting"]);
	});

	it("goes on after the clock was set back behind an open pass", async () => {
		const { box, step, caughtUp, scans } = await setup();
		await caughtUp();
		box.clock.setWall(NOW + 400 * DAY_MS);
		box.answers.push(reply(page("gh1.p.100")), reply(page("gh1.p.101")));
		expect(await step()).toEqual(DONE(0));
		box.clock.setWall(NOW + DAY_MS);
		expect(await step()).toEqual(DONE(0));
		expect(scans().map(({ status }) => status)).toEqual(["waiting", "cancelled", "waiting"]);
	});

	it("gives the page back when the worker stops, without storing a late answer", async () => {
		const { box, stop, step, caughtUp, jobs } = await setup();
		await caughtUp();
		const call = held();
		box.answers.push(call.answer);
		const running = step();
		await settle();
		stop.abort();
		await settle();
		expect(call.signal()?.aborted).toBe(true);
		call.end(reply(page("gh1.p.200", [mail(1)])));
		expect(await running).toEqual({ kind: "cancelled" });
		expect(box.messages()).toEqual([]);
		expect(jobs().at(-1)).toEqual({ state: "PENDING", attempts: 1 });
		expect(await step()).toEqual({ kind: "cancelled" });
		expect(box.calls).toHaveLength(1);
	});

	it("holds its job through a slow page", async () => {
		const { box, step, caughtUp } = await setup();
		await caughtUp();
		const call = held();
		box.answers.push(call.answer);
		const running = step();
		for (let tick = 0; tick < 9; tick++) {
			await settle();
			box.clock.advance(10_000);
		}
		await settle();
		call.end(reply(page("gh1.p.200", [mail(1)])));
		expect(await running).toEqual(DONE(1));
		expect(box.state()).toEqual({ historyId: "200", syncedAt: NOW + 90_000, stopCode: null });
	});
});

describe("quota and provider refusals", () => {
	it("waits instead of calling when the minute's quota is used", async () => {
		const { box, step, caughtUp, jobs } = await setup();
		await caughtUp();
		box.services.budget.reserve(box.f.account.id, "sync", 2_380);
		expect(await step()).toEqual({ kind: "wait", waitMs: 60_000 });
		expect(box.calls).toEqual([]);
		expect(jobs().at(-1)).toEqual({ state: "PENDING", attempts: 0 });
		box.clock.advance(60_000);
		box.answers.push(reply(page("gh1.p.101"), 1_000), reply(page("gh1.p.102")));
		expect(await step()).toEqual(DONE(0));
		expect(box.services.budget.waitMs(box.f.account.id, "sync", 1_401)).toBe(60_000);
		expect(box.services.budget.waitMs(box.f.account.id, "sync", 1_400)).toBe(0);
	});

	it("asks for a page only once the minute has room for all that it may cost", async () => {
		const { box, step } = await setup();
		const { budget } = box.services;
		const accountId = box.f.account.id;
		const more = (cursor: string) => reply(page(cursor, [], true), 0);
		/** The units that may be used already when the next page is asked for. */
		const room = async (units: number, answer: ReturnType<typeof reply>) => {
			const used = budget.reserve(accountId, "sync", 2_400 - units + 1);
			expect((await step()).kind).toBe("wait");
			used?.settle(2_400 - units);
			box.answers.push(answer);
			expect((await step()).kind).toBe("page");
			box.clock.advance(60_000);
		};
		await room(GMAIL_LISTING_UNITS, more("gi1.w.one"));
		await room(GMAIL_LISTING_UNITS, reply(page("gh1.p.100"), 0));
		await room(GMAIL_CHANGES_UNITS, more("gh1.n.105"));
		await room(GMAIL_CHANGES_UNITS, more("gh1.c.105.110.dG9r"));
		await room(GMAIL_CHANGES_UNITS, more("gh1.s.DYTEST.DYTEST.7"));
		await room(GMAIL_CHANGES_UNITS, reply(page("gh1.p.110"), 0));
	});

	it("waits with the rest of a page only when it may have to be read again", async () => {
		const { box, caughtUp } = await setup();
		await caughtUp();
		const { signal } = new AbortController();
		const run = new GmailSync(box.services);
		const rest = (offset: number, units = 0) =>
			reply(page(`gh1.s.DYTEST.DYTEST.${offset}.gh1.p.100`, [mail(offset)], true), units);
		box.answers.push(rest(7, GMAIL_CHANGES_UNITS), rest(14), rest(21), refusal("TRANSIENT"));
		expect(await run.step(box.ref(), signal)).toEqual(MORE(1));
		// One unit of the minute is left.
		const used = 2 + GMAIL_CHANGES_UNITS;
		box.services.budget.reserve(box.f.account.id, "sync", 2_399 - used);
		expect(await run.step(box.ref(), signal)).toEqual(MORE(1));
		// The next run of the hub has another process for its plugin.
		expect((await new GmailSync(box.services).step(box.ref(), signal)).kind).toBe("wait");
		expect(await run.step(box.ref(), signal)).toEqual(MORE(1));
		expect(await run.step(box.ref(), signal)).toEqual(FAILED);
		expect((await run.step(box.ref(), signal)).kind).toBe("wait");
	});

	it("asks for changes in a minute in which bodies were fetched ahead", async () => {
		const { box, step, caughtUp } = await setup();
		await caughtUp();
		const { budget } = box.services;
		while (budget.reserve(box.f.account.id, "background", 80));
		box.answers.push(reply(page("gh1.p.101", [mail(1)])));
		expect(await step()).toEqual(DONE(1));
	});

	it("reports a refusal, keeps what is stored and hands the page back", async () => {
		const { box, step, caughtUp, jobs } = await setup();
		await caughtUp([mail(1)]);
		box.answers.push(refusal("AUTH_REVOKED"), refusal("RATE_LIMITED", 90_000));
		expect(await step()).toEqual({ kind: "failed", error: { code: "AUTH_REVOKED" } });
		expect(await step()).toEqual({
			kind: "failed",
			error: { code: "RATE_LIMITED", retryAfterMs: 90_000 },
		});
		expect(box.messages()).toHaveLength(1);
		expect(box.state().historyId).toBe("100");
		expect(jobs().at(-1)?.state).toBe("PENDING");
	});
});
