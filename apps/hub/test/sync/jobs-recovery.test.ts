import { afterEach, describe, expect, it } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { Harness } from "./jobs-fixture.ts";

requireLoopbackNetworkGuard();
const [
	{ MINUTE, SECOND, SINCE, cleanup, harness, mail, mails, page, restore },
	{ SYNC_ATTEMPTS, SYNC_PRUNE_ROWS },
	{ JOB_MAX_ATTEMPTS },
	{ finishBootstrap },
] = await Promise.all([
	import("./jobs-fixture.ts"),
	import("../../src/sync/jobs.ts"),
	import("../../src/jobs/queue.ts"),
	import("../../src/identity/devices-rows.ts"),
]);

afterEach(cleanup);

const EXPIRED = { kind: "expired" };
const PLUGIN = { kind: "permanent", reason: "plugin" };
const TABLES = [
	"jobs",
	"sync_scans",
	"sync_scan_anchors",
	"sync_scan_pages",
	"sync_page_observations",
	"content_pages",
];

const id = (h: Harness): string => h.f.account.id;
const request = (h: Harness) => h.last().call.request;
const messages = (h: Harness) =>
	h.all<{ id: string }>("SELECT id,provider_id FROM main.content_messages ORDER BY provider_id");
const rows = (h: Harness): number[] =>
	TABLES.map((table) => h.all<{ n: number }>(`SELECT count(*) AS n FROM main.${table}`)[0]?.n ?? 0);
/** Until the next page is asked for; false when that takes longer than `minutes`. */
async function next(h: Harness, minutes = 20): Promise<boolean> {
	const { length } = h.calls;
	for (let n = 0; n < minutes && h.calls.length === length; n++) await h.pass(MINUTE);
	return h.calls.length > length;
}
/**
 * The next page is asked for in the last of so many minutes. The clock jumps to that one, since every
 * round in between would write to the disk.
 */
async function rests(h: Harness, minutes: number): Promise<void> {
	const { length } = h.calls;
	h.clock.advance((minutes - 1) * MINUTE);
	await h.idle();
	expect(h.calls).toHaveLength(length);
	await h.pass(MINUTE);
	expect(h.calls).toHaveLength(length + 1);
}
/** The connection is away for so many attempts. */
async function away(h: Harness, attempts: number): Promise<void> {
	for (let n = 1; n <= attempts; n++) {
		await h.last().fail();
		if (n < attempts) expect(await next(h)).toBe(true);
	}
}

/**
 * Four messages, listed one to a page. Every listing hands out the same page cursors, but each is
 * good only for the listing that it came from, and none of them for a delta.
 */
function mailbox(h: Harness, refusal: unknown) {
	let open: { readonly mode: string; readonly cursor: string } | undefined;
	let refused = 0;
	const refuse = (): Promise<void> => {
		refused++;
		return h.last().answer(refusal);
	};
	return {
		refused: () => refused,
		/** The provider forgets the listing under way. */
		forget: () => {
			open = undefined;
		},
		answer: async (): Promise<void> => {
			const { mode, cursor } = request(h);
			if (mode === "delta") {
				if (cursor === "DYTEST-end") await h.last().answer(page("end"));
				else await refuse();
				return;
			}
			if (cursor !== undefined && (open?.mode !== mode || open.cursor !== cursor)) {
				await refuse();
				return;
			}
			const n = cursor === undefined ? 1 : Number(cursor.at(-1)) + 1;
			open = { mode, cursor: `DYTEST-p${n}` };
			await h.last().answer(n < 4 ? page(`p${n}`, [mail(n)], true) : page("end", [mail(4)]));
		},
	};
}

describe("a listing that breaks off", () => {
	const refusals: readonly (readonly [string, unknown])[] = [
		["lets its old page cursors expire", EXPIRED],
		["refuses its old page cursors for good", PLUGIN],
	];
	const listings = refusals.flatMap(([name, refusal]) =>
		["initial", "resync"].map((mode) => [mode, name, refusal] as const),
	);

	it.each(listings)(
		"starts over after a restart and gets every message once: %s, and the plugin %s",
		async (mode, _name, refusal) => {
			const h = await harness();
			await h.launch();
			const provider = mailbox(h, refusal);
			if (mode === "resync") {
				await h.last().answer(page("p2", [mail(2)]));
				await h.pass(MINUTE);
				await h.last().answer(EXPIRED);
			}
			expect(request(h).mode).toBe(mode);
			await provider.answer();
			await provider.answer();
			expect(request(h)).toMatchObject({ mode, cursor: "DYTEST-p2" });
			const stored = messages(h);
			expect(h.stored()).toEqual(mails(1, 2));
			await h.last().answer(PLUGIN);
			provider.forget();
			await h.crash();
			const { sync } = await h.launch();
			expect(request(h)).toEqual({ mode: "initial", since: expect.any(Number) });
			for (let n = 1; n <= 4; n++) {
				expect(messages(h).slice(0, 2)).toEqual(stored);
				await provider.answer();
			}
			expect(h.stored()).toEqual(mails(1, 2, 3, 4));
			expect(messages(h).slice(0, 2)).toEqual(stored);
			await h.pass(MINUTE);
			expect(request(h)).toEqual({ mode: "delta", cursor: "DYTEST-end" });
			await provider.answer();
			expect(h.scans().at(-1)).toEqual({ mode: "delta", status: "waiting", resyncs: 0 });
			expect([sync.failure(id(h)), provider.refused()]).toEqual([null, 0]);
		},
	);

	it("starts over at once when the plugin lets it expire and then repeats its page cursors", async () => {
		const h = await harness();
		const { sync } = await h.launch();
		const provider = mailbox(h, EXPIRED);
		await provider.answer();
		await provider.answer();
		provider.forget();
		await provider.answer();
		expect(request(h)).toEqual({ mode: "resync", since: SINCE });
		for (let n = 1; n <= 4; n++) await provider.answer();
		expect(h.scans()).toEqual([{ mode: "resync", status: "waiting", resyncs: 1 }]);
		expect(h.stored()).toEqual(mails(1, 2, 3, 4));
		expect([sync.failure(id(h)), provider.refused()]).toEqual([null, 1]);
	});

	const breaks: readonly (readonly [string, (h: Harness) => Promise<void>])[] = [
		["its attempts are used up", (h) => away(h, JOB_MAX_ATTEMPTS)],
		["a page repeats its cursor", (h) => h.last().answer(page("p2", [], true))],
		[
			"its cursor expires and the resync fails before a page",
			async (h) => {
				await h.last().answer(EXPIRED);
				expect(request(h)).toEqual({ mode: "resync", since: SINCE });
				await h.last().answer(PLUGIN);
			},
		],
		[
			"the owner's epoch changes",
			async (h) => {
				const epoch = restore(h);
				h.f.store.write((tx) => finishBootstrap(h.f.store, tx, epoch));
				await h.last().answer(page("p3", [mail(3)], true));
			},
		],
	];
	it.each(breaks)("starts over without a restart when %s", async (_name, breakOff) => {
		const h = await harness();
		const { sync } = await h.launch();
		const provider = mailbox(h, PLUGIN);
		await provider.answer();
		await provider.answer();
		await breakOff(h);
		expect(h.stored()).toEqual(mails(1, 2));
		expect(await next(h)).toBe(true);
		expect(request(h)).toEqual({ mode: "initial", since: expect.any(Number) });
		// Breaking off again before its first page changes nothing.
		await h.last().answer(PLUGIN);
		expect(await next(h)).toBe(true);
		expect(request(h)).toEqual({ mode: "initial", since: expect.any(Number) });
		for (let n = 1; n <= 4; n++) await provider.answer();
		expect(h.stored()).toEqual(mails(1, 2, 3, 4));
		expect([h.scans().at(-1)?.status, sync.failure(id(h))]).toEqual(["waiting", null]);
	});

	it("goes on at the same page when the connection is back within half an hour", async () => {
		const h = await harness();
		const { sync } = await h.launch();
		const provider = mailbox(h, PLUGIN);
		await provider.answer();
		await provider.answer();
		const asked = request(h);
		const from = h.clock.wall;
		for (let n = 1; n < JOB_MAX_ATTEMPTS; n++) {
			await h.last().fail();
			expect(sync.failure(id(h))).toBe(n < SYNC_ATTEMPTS ? null : "SYNC_UNREACHABLE");
			expect(await next(h)).toBe(true);
			expect(request(h)).toEqual(asked);
		}
		expect(h.clock.wall - from).toBeGreaterThan(30 * MINUTE);
		await provider.answer();
		// The provider answers again, which is all that was wrong.
		expect(sync.failure(id(h))).toBeNull();
		await provider.answer();
		expect(h.scans()).toEqual([{ mode: "initial", status: "waiting", resyncs: 0 }]);
		expect([h.stored(), provider.refused()]).toEqual([mails(1, 2, 3, 4), 0]);
	});

	it("rests up to an hour if a late page fails every time, unless the owner asks", async () => {
		const h = await harness();
		const { sync } = await h.launch();
		const fails = async (): Promise<void> => {
			expect(request(h)).toEqual({ mode: "initial", since: expect.any(Number) });
			await h.last().answer(page("p1", [mail(1)], true));
			await h.last().answer(PLUGIN);
		};
		await fails();
		for (const minutes of [1, 2, 4, 8, 16, 32, 60, 60]) {
			await rests(h, minutes);
			await fails();
		}
		expect(sync.failure(id(h))).toBe("SYNC_PLUGIN");
		sync.wake();
		await h.idle();
		expect(request(h)).toEqual({ mode: "initial", since: expect.any(Number) });
	});

	it("is no delta: that one goes on where it stopped", async () => {
		const h = await harness();
		await h.launch();
		await h.last().answer(page("c1"));
		await h.pass(MINUTE);
		await h.last().answer(page("d1", [mail(1)], true));
		await away(h, SYNC_ATTEMPTS);
		expect(h.scans().at(-1)).toEqual({ mode: "delta", status: "failed", resyncs: 0 });
		await h.crash();
		await h.launch();
		expect(request(h)).toEqual({ mode: "delta", cursor: "DYTEST-d1" });
		await h.last().answer(page("c2", [mail(2)]));
		expect(h.stored()).toEqual(mails(1, 2));
	});
});

describe("a clock that is set back", () => {
	it.each([
		["is under way", "PENDING", ["JOBS_HANDLER"]],
		["is answered right afterwards", "PENDING", ["JOBS_HANDLER"]],
		["waits for its next try", "SUCCEEDED", []],
	])(
		"by an hour ends a listing whose page %s, and the next round starts it over",
		async (when, draftState, troubles) => {
			const h = await harness();
			const { sync, runner } = await h.launch();
			const provider = mailbox(h, PLUGIN);
			await provider.answer();
			await provider.answer();
			const cut = h.last();
			const stored = messages(h);
			if (when === "waits for its next try") await cut.fail();
			h.clock.wall -= 60 * MINUTE;
			if (when === "is answered right afterwards") await provider.answer();
			// The rounds notice the jump within 15 seconds. Until then a page that has begun keeps
			// every other job of the account waiting.
			const draft = h.add({ kind: "draft" });
			runner.wake();
			await h.pass(15 * SECOND - 1);
			expect([h.calls.length, h.stored(), h.state(draft)]).toEqual([3, mails(1, 2), draftState]);
			await h.pass(1);
			expect([cut.signal.aborted, cut.open]).toEqual([true, false]);
			expect(h.scans().map(({ status }) => status)).toEqual(["cancelled", "active"]);
			expect(request(h)).toEqual({ mode: "initial", since: SINCE - 60 * MINUTE + 15 * SECOND });
			for (let n = 1; n <= 4; n++) {
				expect(messages(h).slice(0, 2)).toEqual(stored);
				await provider.answer();
			}
			expect([h.stored(), h.state(draft)]).toEqual([mails(1, 2, 3, 4), "SUCCEEDED"]);
			expect(messages(h).slice(0, 2)).toEqual(stored);
			await h.pass(MINUTE);
			expect(request(h)).toEqual({ mode: "delta", cursor: "DYTEST-end" });
			await provider.answer();
			expect(h.scans().at(-1)).toEqual({ mode: "delta", status: "waiting", resyncs: 0 });
			expect([sync.failure(id(h)), provider.refused()]).toEqual([null, 0]);
			expect(h.troubles).toEqual(troubles);
		},
	);

	it("by a few milliseconds again and again starts no listing over", async () => {
		const h = await harness();
		const { sync } = await h.launch();
		const provider = mailbox(h, PLUGIN);
		for (let n = 1; n <= 4; n++) {
			for (let correction = 0; correction < 5; correction++) {
				await h.pass(10);
				h.clock.wall -= 9;
				sync.wake();
				await h.idle();
			}
			expect(h.calls).toHaveLength(n);
			await provider.answer();
			await h.pass(9);
		}
		expect(h.scans()).toEqual([{ mode: "initial", status: "waiting", resyncs: 0 }]);
		expect([h.stored(), provider.refused()]).toEqual([mails(1, 2, 3, 4), 0]);
		expect(h.troubles).toEqual([]);
	});
});

describe("a scan of several pages", () => {
	it.each(["initial", "resync", "delta"])(
		"may end with an empty page that repeats the last cursor: %s",
		async (mode) => {
			const h = await harness();
			const { sync } = await h.launch();
			if (mode !== "initial") {
				await h.last().answer(page("u1", [mail(1)]));
				await h.pass(MINUTE);
			}
			if (mode === "resync") await h.last().answer(EXPIRED);
			expect(request(h).mode).toBe(mode);
			// The cursor is the place behind the last message, and only the empty page shows the end.
			await h.last().answer(page("u2", [mail(1), mail(2)], true));
			await h.last().answer(page("u4", [mail(3), mail(4)], true));
			await h.last().answer(page("u4"));
			expect(h.scans().at(-1)).toMatchObject({ mode, status: "waiting" });
			expect([h.stored(), sync.failure(id(h))]).toEqual([mails(1, 2, 3, 4), null]);
			await h.pass(MINUTE);
			expect(request(h)).toEqual({ mode: "delta", cursor: "DYTEST-u4" });
		},
	);

	it("may end where it began when nothing changed", async () => {
		const h = await harness();
		const { sync } = await h.launch();
		await h.last().answer(page("c1", [mail(1)]));
		for (const status of ["waiting", "waiting", "failed"]) {
			await h.pass(MINUTE);
			expect(request(h)).toEqual({ mode: "delta", cursor: "DYTEST-c1" });
			const news = status === "failed" ? [mail(2)] : [];
			await h.last().answer(page("d1", [], true));
			await h.last().answer(page("d2", news, true));
			await h.last().answer(page("c1"));
			expect(h.scans().at(-1)).toEqual({ mode: "delta", status, resyncs: 0 });
		}
		// With a change that would bring the same change again and again.
		expect(sync.failure(id(h))).toBe("SYNC_PAGE");
	});

	it("may end where it began when it is a resync", async () => {
		const h = await harness();
		await h.launch();
		await h.last().answer(page("c1", [mail(1)]));
		await h.pass(MINUTE);
		await h.last().answer(EXPIRED);
		await h.last().answer(page("c1", [mail(1)], true));
		expect(request(h)).toMatchObject({ mode: "resync", cursor: "DYTEST-c1" });
		await h.last().answer(page("p2", [mail(2)], true));
		await h.last().answer(page("c2", [mail(3)]));
		await h.pass(MINUTE);
		await h.last().answer(EXPIRED);
		await h.last().answer(page("p2", [mail(1), mail(2)], true));
		await h.last().answer(page("c2", [mail(3), mail(4)]));
		expect(h.scans().at(-1)).toEqual({ mode: "resync", status: "waiting", resyncs: 1 });
		expect(h.stored()).toEqual(mails(1, 2, 3, 4));
	});
});

describe("a mailbox whose cursors expire every time", () => {
	it("is listed again after a rest that grows to an hour, until a delta gets through", async () => {
		const h = await harness();
		const { sync } = await h.launch();
		const list = () => h.last().answer(page("c1", [mail(1)]));
		await list();
		expect(sync.failure(id(h))).toBeNull();
		for (const minutes of [1, 1, 2, 4, 8, 16, 32, 60, 60]) {
			await rests(h, minutes);
			expect(request(h)).toEqual({ mode: "delta", cursor: "DYTEST-c1" });
			await h.last().answer(EXPIRED);
			expect(request(h).mode).toBe("resync");
			await list();
			expect(sync.failure(id(h))).toBe("SYNC_CURSOR");
		}
		// The owner may ask at any time.
		sync.wake();
		await h.idle();
		expect(request(h)).toEqual({ mode: "delta", cursor: "DYTEST-c1" });
		await h.last().answer(page("d1", [], true));
		await h.last().answer(page("c2"));
		expect(sync.failure(id(h))).toBeNull();
		await h.pass(MINUTE);
		await h.last().answer(EXPIRED);
		await h.last().answer(page("c3"));
		expect(sync.failure(id(h))).toBeNull();
		await h.pass(MINUTE);
		expect(request(h)).toEqual({ mode: "delta", cursor: "DYTEST-c3" });
	});

	it("rests for the listings that ended, not for those that failed before their first page", async () => {
		const h = await harness();
		const { sync } = await h.launch();
		await h.last().answer(page("c1"));
		await h.pass(MINUTE);
		for (let n = 0; n < 6; n++) {
			expect(request(h)).toEqual({ mode: "delta", cursor: "DYTEST-c1" });
			await h.last().answer(EXPIRED);
			await h.last().answer(PLUGIN);
			expect(await next(h)).toBe(true);
		}
		await h.last().answer(EXPIRED);
		await h.last().answer(page("c2", [mail(1)]));
		// Nobody has tried the new cursor yet.
		expect(sync.failure(id(h))).toBeNull();
		await h.pass(MINUTE);
		expect(request(h)).toEqual({ mode: "delta", cursor: "DYTEST-c2" });
	});

	it("rests up to an hour as well if every other listing breaks off", async () => {
		const h = await harness();
		await h.launch();
		await h.last().answer(page("c0"));
		let listed = 0;
		// The first one that ended counts as a success, since its cursor is new.
		for (const minutes of [1, 1, 2, 4, 8, 16, 32, 60, 60]) {
			await rests(h, minutes);
			await h.last().answer(EXPIRED);
			await h.last().answer(page("p1", [mail(1)], true));
			await h.last().answer(PLUGIN);
			await rests(h, minutes);
			expect(request(h).mode).toBe("initial");
			await h.last().answer(page(`c${++listed}`));
		}
	});

	it("rests even if every listing ends at a new cursor or breaks off on its way", async () => {
		const h = await harness();
		const { sync } = await h.launch();
		await h.last().answer(page("c1"));
		await h.pass(MINUTE);
		await h.last().answer(EXPIRED);
		await h.last().answer(page("c2"));
		// One expired cursor is nothing unusual.
		expect(sync.failure(id(h))).toBeNull();
		await h.pass(MINUTE);
		await h.last().answer(EXPIRED);
		await h.last().answer(page("p1", [mail(1)], true));
		await h.last().answer(PLUGIN);
		expect(sync.failure(id(h))).toBe("SYNC_PLUGIN");
		await h.pass(MINUTE);
		expect(request(h).mode).toBe("initial");
		await h.last().answer(page("c3", [mail(1)]));
		expect(sync.failure(id(h))).toBe("SYNC_CURSOR");
		const { length } = h.calls;
		await h.pass(2 * MINUTE - 1);
		expect(h.calls).toHaveLength(length);
		await h.pass(1);
		expect(request(h)).toEqual({ mode: "delta", cursor: "DYTEST-c3" });
	});
});

describe("the wait that a provider asks for", () => {
	it.each([
		["during the call", 0, false],
		["during the call, which is cut off", 0, true],
		["later", 5, false],
	])("holds from the first answer on, also when the account changes %s", async (...row) => {
		const [, minutes, cut] = row;
		const h = await harness();
		h.switches.deaf = cut;
		const { sync } = await h.launch();
		if (minutes === 0) h.change({ alias: "dytest-renamed" });
		if (cut) sync.wake();
		await h.idle();
		expect(h.last().signal.aborted).toBe(cut);
		await h.last().answer({ kind: "temporary", retryAfterMs: 60 * MINUTE });
		expect(sync.failure(id(h))).toBeNull();
		await h.pass(5 * MINUTE);
		if (minutes > 0) h.change({ alias: "dytest-renamed" });
		sync.wake();
		await h.pass(55 * MINUTE - 1);
		expect(h.calls).toHaveLength(1);
		expect(await next(h, 5)).toBe(true);
		expect(h.last().call).toEqual({
			account: h.f.ref(),
			request: { mode: "initial", since: expect.any(Number) },
		});
		await h.last().answer(page("c1", [mail(1)]));
		expect([h.stored(), h.troubles]).toEqual([mails(1), []]);
	});

	it("says nothing about how the last scan failed", async () => {
		const h = await harness();
		const { sync } = await h.launch();
		await h.last().answer(PLUGIN);
		await h.pass(MINUTE);
		await h.last().answer({ kind: "temporary", retryAfterMs: 10 * SECOND });
		expect(sync.failure(id(h))).toBe("SYNC_PLUGIN");
		await h.pass(10 * SECOND);
		await h.last().answer(PLUGIN);
		const { length } = h.calls;
		// The second failure in a row, so the rest is two minutes.
		await h.pass(2 * MINUTE - 1);
		expect(h.calls).toHaveLength(length);
		await h.pass(MINUTE);
		expect(h.calls).toHaveLength(length + 1);
	});

	it("is none when the hub chose the time itself", async () => {
		const h = await harness();
		await h.launch();
		await h.last().answer({ kind: "temporary", retryAfterMs: null });
		h.change({ alias: "dytest-renamed" });
		await h.pass(MINUTE);
		expect(h.calls).toHaveLength(2);
		expect(h.last().call.account).toEqual(h.f.ref());
	});
});

describe("the rounds clear away what ended scans leave", () => {
	it("so the rows don't grow with the rounds, whatever happens to a scan", async () => {
		const h = await harness();
		const { sync } = await h.launch();
		await h.last().answer(page("c0", [mail(0)]));
		const quiet = async (from: number): Promise<number[]> => {
			for (let n = from; n < from + 3; n++) {
				expect(await next(h)).toBe(true);
				await h.last().answer(page(`c${n}`, [mail(n)]));
			}
			return rows(h);
		};
		// The scan that has just ended and the one before it, each with one of everything.
		expect(await quiet(1)).toEqual([2, 2, 2, 2, 2, 2]);
		await next(h);
		await h.last().answer(EXPIRED);
		await h.last().answer(page("p1", [mail(1)], true));
		await h.last().answer(page("c10", [mail(2)]));
		expect(await quiet(11)).toEqual([2, 2, 2, 2, 2, 2]);
		await next(h);
		await h.last().answer(page("d1", [mail(5)], true));
		await h.last().answer(PLUGIN);
		await next(h);
		await h.last().answer(PLUGIN);
		h.change({ alias: "dytest-renamed" });
		expect(await quiet(21)).toEqual([2, 2, 2, 2, 2, 2]);
		expect([sync.failure(id(h)), h.troubles]).toEqual([null, []]);
	});

	it("a bounded number at a time, also while the account rests", async () => {
		const h = await harness();
		await h.launch();
		const many = Array.from({ length: 400 }, (_, n) => mail(n));
		await h.last().answer(page("p1", many, true));
		await h.last().answer(page("p2", many, true));
		await h.last().answer(page("p3", many));
		const total = () => rows(h).reduce((sum, n) => sum + n, 0);
		await h.pass(MINUTE);
		await h.last().answer(page("c1"));
		const before = total();
		expect(before).toBeGreaterThan(2 * SYNC_PRUNE_ROWS);
		await h.pass(MINUTE);
		// The round has also stored the next scan with its anchor and its job.
		expect(total()).toBe(before - SYNC_PRUNE_ROWS + 3);
		await h.last().answer({ kind: "temporary", retryAfterMs: 10 * MINUTE });
		const { length } = h.calls;
		await h.pass(MINUTE);
		expect(total()).toBe(before - 2 * SYNC_PRUNE_ROWS + 3);
		await h.pass(MINUTE);
		expect(rows(h)).toEqual([2, 2, 2, 1, 0, 1]);
		expect(h.calls).toHaveLength(length);
	});

	it("and tell once when that fails, but go on with the scans", async () => {
		const h = await harness();
		await h.launch();
		await h.last().answer(page("c1"));
		const job = h.add({ kind: "sync" });
		// No ULID, so the clean-up refuses the whole step.
		h.f.store.write((tx) =>
			tx.run("UPDATE main.jobs SET state='CANCELLED',id=? WHERE id=?", ["U".repeat(26), job]),
		);
		for (let n = 2; n < 5; n++) {
			await h.pass(MINUTE);
			await h.last().answer(page(`c${n}`, [mail(n)]));
		}
		expect(h.stored()).toEqual(mails(2, 3, 4));
		expect(h.scans()).toHaveLength(4);
		expect(h.troubles).toEqual(["SYNC_STORE"]);
		// A scan that can't be stored is another trouble, and it is told as well.
		const early = h.f.email({ createdAt: h.clock.wall + 10 * MINUTE });
		h.f.database.write((scope) => h.f.accounts.create(scope, early));
		await h.pass(3 * MINUTE);
		expect(h.troubles).toEqual(["SYNC_STORE", "SYNC_STORE"]);
	});
});
