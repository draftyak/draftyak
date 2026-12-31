import { afterEach, describe, expect, it } from "vitest";
import type { JobLease } from "../../src/jobs/queue.ts";
import type { SyncScan, SyncScanRef } from "../../src/sync/cursors.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { NativeApplyFixture } from "./apply-fixture.ts";

requireLoopbackNetworkGuard();
const [
	{ emailMessage, fixture },
	{ NativeSyncEngine },
	{ NativeSyncCursors },
	{ NativeSyncPages },
	{ newId },
] = await Promise.all([
	import("./apply-fixture.ts"),
	import("../../src/sync/engine.ts"),
	import("../../src/sync/cursors.ts"),
	import("../../src/sync/pages.ts"),
	import("../../src/kernel/ids.ts"),
]);

const NOW = 1_700_000_000_000;
const TABLES = [
	"jobs",
	"sync_scans",
	"sync_scan_anchors",
	"sync_scan_pages",
	"sync_page_observations",
	"content_pages",
];
const opened: NativeApplyFixture[] = [];
afterEach(async () => {
	for (const f of opened.splice(0)) await f.cleanup();
});

async function setup() {
	const f = await fixture();
	opened.push(f);
	f.clock.wall = NOW;
	const services = () => {
		const { database, model, devices, jobs, accounts, nativeClock } = f;
		const cursors = new NativeSyncCursors(database, model, devices, jobs, accounts, nativeClock);
		return {
			cursors,
			engine: new NativeSyncEngine(database, accounts, jobs, cursors, nativeClock),
			pages: new NativeSyncPages(database, model, cursors, jobs),
		};
	};
	let now = services();
	const prune = (limit = 500, ref = f.ref()): number =>
		f.database.write((scope) => now.cursors.prune(scope, ref, limit));
	const start = (): SyncScan =>
		now.engine.enqueue(f.ref(), { scanId: newId(), jobId: newId(), maxAttempts: 5 });
	const claim = (scan: SyncScan): JobLease => {
		const claimed = now.engine.claim(refOf(scan), scan.version);
		if (claimed === undefined) throw new Error("The page's job was not claimed");
		return claimed.lease;
	};
	const record = (scan: SyncScan, lease: JobLease, cursor: string, ids: number[], more = false) =>
		f.database.write((scope) =>
			now.pages.record(scope, lease, refOf(scan), scan.version, {
				cursor: `DYTEST-${cursor}`,
				changes: ids.map(change),
				more,
			}),
		).scan;
	/** A whole scan: one page for each list of messages. */
	const run = (name: string, ...pages: number[][]): SyncScan =>
		pages.reduce(
			(scan, ids, n) => record(scan, claim(scan), `${name}-${n}`, ids, n + 1 < pages.length),
			start(),
		);
	return {
		f,
		prune,
		start,
		claim,
		record,
		run,
		services: () => now,
		reopen: async () => {
			await f.reopen();
			now = services();
		},
		all: <T>(sql: string): T[] => f.store.read((tx) => tx.all<T>(sql)),
	};
}
type Setup = Awaited<ReturnType<typeof setup>>;

const change = (n: number) =>
	emailMessage(`DYTEST-message-${n}`, { internalDate: NOW - 1_000 - n });
const refOf = ({
	scanId,
	accountId,
	generation,
	pluginInstanceId,
	ownerEpoch,
	mode,
}: SyncScan): SyncScanRef => ({
	scanId,
	accountId,
	generation,
	pluginInstanceId,
	ownerEpoch,
	mode,
});
const counts = (s: Setup): number[] =>
	TABLES.map((table) => s.all<{ n: number }>(`SELECT count(*) AS n FROM main.${table}`)[0]?.n ?? 0);
const total = (s: Setup): number => counts(s).reduce((sum, n) => sum + n, 0);
const scans = (s: Setup): string[] =>
	s.all<{ id: string }>("SELECT id FROM main.sync_scans ORDER BY rowid").map(({ id }) => id);
const messages = (s: Setup) => s.all("SELECT * FROM main.content_messages ORDER BY id");

describe("the clean-up behind ended scans", () => {
	it("keeps the scan that wrote the checkpoint and the active one, and no other", async () => {
		const s = await setup();
		expect(s.prune()).toBe(0);
		s.run("first", [1, 2], [3]);
		s.run("second", []);
		const last = s.run("third", [4], []);
		const active = s.start();
		const stored = messages(s);
		expect(s.prune()).toBeGreaterThan(0);
		expect(scans(s)).toEqual([last.scanId, active.scanId]);
		expect(counts(s)).toEqual([3, 2, 2, 2, 1, 2]);
		expect(s.prune()).toBe(0);
		expect(messages(s)).toEqual(stored);
		// Its last page can still be looked up, which a caller needs whose answer got lost.
		expect(
			s.f.database.write((scope) =>
				s.services().pages.readPageReceipt(scope, refOf(last), last.version, {
					pageJobId: last.jobId,
					pageOrdinal: 1,
				}),
			),
		).toMatchObject({ cursor: "DYTEST-third-1", observationCount: 0 });
		// The active scan goes on, and then it is the one that wrote the checkpoint.
		s.record(active, s.claim(active), "fourth", [5]);
		s.prune();
		expect(scans(s)).toEqual([active.scanId]);
	});

	it("removes no more rows at a time than it may, and leaves no scan that can be read by halves", async () => {
		const s = await setup();
		const old = s.run("old", [1, 2, 3, 4, 5], [6, 7, 8], [9]);
		s.run("new", [10]);
		const kept = 6;
		const steps: number[] = [];
		for (let before = total(s); before > kept; before = total(s)) {
			const removed = s.prune(4);
			expect(before - total(s)).toBe(removed);
			steps.push(removed);
			expect(() =>
				s.f.database.write((scope) =>
					s.services().cursors.check(scope, s.f.ref(), old.scanId, old.version),
				),
			).toThrow();
		}
		expect(Math.max(...steps)).toBeLessThanOrEqual(4);
		expect(Math.min(...steps)).toBeGreaterThan(0);
		expect(steps.reduce((sum, n) => sum + n, 0)).toBe(9 + 3 * 3 + 2);
		expect(s.prune(4)).toBe(0);
	});

	it("removes the scans of an account's earlier generation, but nothing of another account", async () => {
		const s = await setup();
		s.run("first", [1], [2]);
		const last = s.run("second", [3]);
		const other = s.f.email();
		s.f.database.write((scope) => s.f.accounts.create(scope, other));
		const mine = s.f.account;
		const { generation } = s.f;
		s.f.account = other;
		s.f.generation = 1;
		const theirs = [s.run("theirs", [1]), s.run("theirs-too", [2])];
		s.f.account = mine;
		s.f.generation = s.f.database.write((scope) =>
			s.f.accounts.replace(scope, { ...mine, alias: "dytest-renamed" }, generation),
		).generation;
		s.prune();
		// The next scan goes on from where the last one ended, which stays until then.
		expect(scans(s)).toEqual([last, ...theirs].map(({ scanId }) => scanId));
		const next = s.run("third", [4]);
		s.prune();
		expect(scans(s)).toEqual([...theirs, next].map(({ scanId }) => scanId));
		expect(counts(s)).toEqual([3, 3, 3, 3, 3, 3]);
	});

	it("removes ended jobs that lead nowhere, but none that is open or belongs to a message", async () => {
		const s = await setup();
		s.run("first", [1]);
		const [message] = s.all<{ id: string }>("SELECT id FROM main.content_messages");
		if (message === undefined) throw new Error("No message was stored");
		const { id: accountId, userId: ownerId } = s.f.account;
		const add = (kind: "sync" | "draft", refId: string, end: boolean): string =>
			s.f.database.write((scope) => {
				const { id } = s.f.jobs.enqueue(scope, { id: newId(), accountId, ownerId, kind, refId });
				if (end) s.f.jobs.cancel(scope, id);
				return id;
			});
		const lost = [add("sync", newId(), true), add("sync", newId(), true)];
		const kept = [
			add("sync", newId(), false),
			add("sync", message.id, true),
			add("draft", newId(), true),
		];
		expect(s.prune()).toBe(2);
		const left = s.all<{ id: string }>("SELECT id FROM main.jobs").map(({ id }) => id);
		for (const id of lost) expect(left).not.toContain(id);
		for (const id of kept) expect(left).toContain(id);
	});

	it("removes the job that a resync has replaced together with its scan", async () => {
		const s = await setup();
		s.run("first", [1]);
		const scan = s.start();
		const resync = s.services().engine.resync(refOf(scan), scan.version, s.claim(scan), newId());
		s.prune();
		expect(counts(s)[0]).toBe(3);
		s.record(resync, s.claim(resync), "listed", [1, 2]);
		s.run("next", []);
		s.prune();
		expect(counts(s)).toEqual([1, 1, 1, 1, 0, 1]);
	});

	it("still lets a listing that broke off start over", async () => {
		const s = await setup();
		s.run("first", [1]);
		const listing = s.start();
		const { engine } = s.services();
		const resync = engine.resync(refOf(listing), listing.version, s.claim(listing), newId());
		const half = s.record(resync, s.claim(resync), "p1", [1, 2], true);
		engine.fail(refOf(half), half.version);
		for (let n = 0; n < 3; n++) {
			const again = s.start();
			expect(again.requestMode).toBe("initial");
			engine.fail(refOf(again), again.version);
			s.prune();
			expect(scans(s)).toEqual([half.scanId]);
		}
		expect(s.start().requestMode).toBe("initial");
	});

	it("refuses an account that isn't current and a limit that would never get on", async () => {
		const s = await setup();
		s.run("first", [1]);
		s.run("second", []);
		const before = counts(s);
		for (const limit of [0, 2, 1_001, 1.5]) expect(() => s.prune(limit)).toThrow();
		expect(() => s.prune(500, { ...s.f.ref(), generation: s.f.generation + 1 })).toThrow();
		expect(() => s.prune(500, { ...s.f.ref(), ownerEpoch: 99 })).toThrow();
		expect(counts(s)).toEqual(before);
	});
});

describe("after the clean-up no page can be stored twice", () => {
	it.each([
		["at once", false],
		["after a restart", true],
	])("%s", async (_name, restart) => {
		const s = await setup();
		const first = s.start();
		const firstLease = s.claim(first);
		const half = s.record(first, firstLease, "p1", [1], true);
		const halfLease = s.claim(half);
		s.record(half, halfLease, "p2", [2]);
		const second = s.start();
		const secondLease = s.claim(second);
		s.record(second, secondLease, "d1", [3]);
		s.prune();
		expect(scans(s)).toEqual([second.scanId]);
		if (restart) await s.reopen();
		const before = [counts(s), messages(s)];
		const apply = (lease: JobLease, scan: SyncScan) =>
			s.f.database.write((scope) =>
				s.f.model.applyPage(
					scope,
					lease,
					s.f.page([change(9)], {
						expectedCursor: scan.cursor,
						expectedRevision: scan.revision,
						cursor: "DYTEST-again",
					}),
				),
			);
		// With the lease that stored the page, whether its scan is gone or kept.
		for (const [scan, lease] of [
			[first, firstLease],
			[half, halfLease],
			[second, secondLease],
		] as const) {
			expect(() => s.record(scan, lease, "again", [9])).toThrow();
			expect(() => apply(lease, scan)).toThrow();
		}
		// With a new job that takes the place of the removed one.
		for (const scan of [first, half]) {
			const lease = s.f.database.write((scope) => {
				s.f.jobs.enqueue(scope, {
					id: scan.jobId,
					accountId: scan.accountId,
					ownerId: scan.ownerId,
					kind: "sync",
					refId: scan.scanId,
				});
				return s.f.jobs.claim(scope, scan.accountId, scan.jobId);
			});
			if (lease === undefined) throw new Error("The new job was not claimed");
			expect(() => s.record(scan, lease, "again", [9])).toThrow();
			expect(() => apply(lease, scan)).toThrow();
			s.f.database.write((scope) => {
				s.f.jobs.cancel(scope, scan.jobId);
				s.f.jobs.forget(scope, scan.accountId, "sync", [scan.jobId]);
			});
		}
		expect([counts(s), messages(s)]).toEqual(before);
		expect(s.f.database.write((scope) => s.f.model.checkpoint(scope, s.f.ref()))).toEqual({
			cursor: "DYTEST-d1",
			revision: 3,
		});
	});
});
