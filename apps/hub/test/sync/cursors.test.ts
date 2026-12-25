import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { JobLease } from "../../src/jobs/queue.ts";
import type { SyncScan } from "../../src/sync/cursors.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const [{ newId }, { NativeSyncCursors, NativeSyncCursorError }, { fixture, emailMessage }] =
	await Promise.all([
		import("../../src/kernel/ids.ts"),
		import("../../src/sync/cursors.ts"),
		import("./apply-fixture.ts"),
	]);
type Fixture = Awaited<ReturnType<typeof fixture>>;
const opened: Fixture[] = [];
const DAY_MS = 86_400_000;
const NOW = 1_700_000_000_000;
async function setup() {
	const f = await fixture();
	opened.push(f);
	return {
		f,
		cursors: new NativeSyncCursors(
			f.database,
			f.model,
			f.devices,
			f.jobs,
			f.accounts,
			f.nativeClock,
		),
	};
}
afterEach(async () => {
	await Promise.all(opened.splice(0).map((f) => f.cleanup()));
});
function start(f: Fixture, cursors: InstanceType<typeof NativeSyncCursors>, since = 0) {
	return f.database.write((scope) => {
		const scanId = newId(),
			jobId = newId();
		f.jobs.enqueue(scope, {
			id: jobId,
			accountId: f.account.id,
			ownerId: f.account.userId,
			kind: "sync",
			refId: scanId,
		});
		const scan = cursors.create(scope, f.ref(), {
			scanId,
			jobId,
			requestMode: cursors.nextMode(scope, f.ref()),
			since,
		});
		const lease = f.jobs.claim(scope, f.account.id, jobId);
		if (!lease) throw new Error("Synthetic scan job was not claimed");
		return { scan, lease };
	});
}
function commit(
	f: Fixture,
	cursors: InstanceType<typeof NativeSyncCursors>,
	scan: SyncScan,
	lease: JobLease,
	cursor: string,
	more = false,
	withObservation = false,
) {
	return f.database.write((scope) => {
		cursors.check(scope, f.ref(), scan.scanId, scan.version);
		f.model.applyPage(
			scope,
			lease,
			f.page(withObservation ? [emailMessage()] : [], {
				expectedCursor: scan.cursor,
				expectedRevision: scan.revision,
				cursor,
			}),
		);
		scope.sql.run(
			`INSERT INTO main.sync_scan_pages(scan_id,ordinal,account_id,generation,job_id,previous_cursor,previous_revision,reported_more,resync_count,continuation_digest)
 VALUES(?,?,?,?,?,?,?,?,?,?)`,
			[
				scan.scanId,
				scan.ordinal,
				scan.accountId,
				scan.generation,
				scan.jobId,
				scan.cursor,
				scan.revision,
				more ? 1 : 0,
				scan.resyncCount,
				// The last page of a pass goes on nowhere, and no cursor holds a space.
				createHash("sha256")
					.update(more ? cursor : `end ${cursor}`)
					.digest("hex"),
			],
		);
		if (withObservation) {
			const message = f.model.messages(scope, f.ref())[0];
			if (!message) throw new Error("Synthetic message metadata missing");
			scope.sql.run(
				`INSERT INTO main.sync_page_observations(scan_id,page_ordinal,change_index,account_id,generation,kind,provider_id,thread_id,message_id)
 VALUES(?,?,0,?,?,'email.message',?,?,?)`,
				[
					scan.scanId,
					scan.ordinal,
					scan.accountId,
					scan.generation,
					message.providerId,
					message.threadId,
					message.id,
				],
			);
		}
		let nextJobId: string | null = null;
		if (more) {
			nextJobId = newId();
			f.jobs.enqueue(scope, {
				id: nextJobId,
				accountId: scan.accountId,
				ownerId: scan.ownerId,
				kind: "sync",
				refId: scan.scanId,
			});
		}
		return cursors.advanceApplied(scope, f.ref(), {
			scanId: scan.scanId,
			expectedVersion: scan.version,
			jobId: scan.jobId,
			nextJobId,
			reportedMore: more,
		});
	});
}
function claim(f: Fixture, scan: SyncScan): JobLease {
	const lease = f.database.write((scope) => f.jobs.claim(scope, scan.accountId, scan.jobId));
	if (!lease) throw new Error("Synthetic continuation job was not claimed");
	return lease;
}

function stop(f: Fixture, cursors: InstanceType<typeof NativeSyncCursors>, scan: SyncScan) {
	return f.database.write((scope) => {
		f.jobs.cancel(scope, scan.jobId);
		return cursors.stop(scope, f.ref(), scan.scanId, scan.version, "failed");
	});
}
function replace(f: Fixture, cursors: InstanceType<typeof NativeSyncCursors>, scan: SyncScan) {
	return f.database.write((scope) => {
		f.jobs.cancel(scope, scan.jobId);
		const jobId = newId();
		f.jobs.enqueue(scope, {
			id: jobId,
			accountId: scan.accountId,
			ownerId: scan.ownerId,
			kind: "sync",
			refId: scan.scanId,
		});
		return cursors.resync(scope, f.ref(), scan.scanId, scan.version, jobId);
	});
}

const RESCAN_ORIGIN = "DYTEST-rescan-origin";

function startReplacement(f: Fixture, cursors: InstanceType<typeof NativeSyncCursors>) {
	const initial = start(f, cursors);
	commit(f, cursors, initial.scan, initial.lease, "DYTEST-before-rescan");
	const delta = start(f, cursors);
	const expired = commit(f, cursors, delta.scan, delta.lease, RESCAN_ORIGIN, true);
	const retiredLease = claim(f, expired);
	const scan = replace(f, cursors, expired);
	return { scan, lease: claim(f, scan), retiredLease };
}

function scanRowCounts(f: Fixture, scan: SyncScan) {
	return f.database.write((scope) => ({
		pages: scope.sql.get<{ count: number }>(
			"SELECT COUNT(*) AS count FROM main.sync_scan_pages WHERE scan_id=?",
			[scan.scanId],
		)?.count,
		observations: scope.sql.get<{ count: number }>(
			"SELECT COUNT(*) AS count FROM main.sync_page_observations WHERE scan_id=?",
			[scan.scanId],
		)?.count,
		jobs: scope.sql.get<{ count: number }>("SELECT COUNT(*) AS count FROM main.jobs")?.count,
	}));
}

describe("native sync cursor journal", () => {
	it("derives a direct original creation boundary instead of trusting caller since zero", async () => {
		const { f, cursors } = await setup();
		f.clock.wall = NOW;
		const { scan, lease } = start(f, cursors);
		const expected = NOW - f.account.historyLimitDays * DAY_MS;
		expect(expected).toBeGreaterThan(0);
		expect(scan.since).toBe(expected);
		expect(
			f.database.write((scope) =>
				scope.sql.get(
					"SELECT anchor_version,sampled_at,history_days,anchor_job_id,job_created_at FROM main.sync_scan_anchors WHERE scan_id=?",
					[scan.scanId],
				),
			),
		).toEqual({
			anchor_version: 1,
			sampled_at: NOW,
			history_days: f.account.historyLimitDays,
			anchor_job_id: scan.jobId,
			job_created_at: NOW,
		});
		f.clock.wall += 1;
		f.clock.monotonic += 1;
		expect(
			f.database.write((scope) => cursors.check(scope, f.ref(), scan.scanId, scan.version)).since,
		).toBe(expected);
		f.database.write((scope) => f.jobs.complete(scope, lease));
	});
	it("preserves a seven-day DATA restriction inside a thirty-day native account window", async () => {
		const { f, cursors } = await setup();
		f.clock.wall = NOW;
		expect(f.account.historyLimitDays).toBe(30);
		const requestedSince = NOW - 7 * DAY_MS;
		const { scan, lease } = start(f, cursors, requestedSince);
		expect(scan.since).toBe(requestedSince);
		f.clock.wall += 1;
		expect(
			f.database.write((scope) => cursors.check(scope, f.ref(), scan.scanId, scan.version)).since,
		).toBe(requestedSince);
		f.database.write((scope) => f.jobs.complete(scope, lease));
	});
	it("refuses lowering a native pass restriction and preserves a stricter requested resync bound", async () => {
		const { f, cursors } = await setup();
		f.clock.wall = NOW;
		const requestedSince = NOW - 7 * DAY_MS;
		const first = start(f, cursors, requestedSince);
		const partial = commit(f, cursors, first.scan, first.lease, "DYTEST-narrow-pass", true);
		f.database.write((scope) => f.jobs.cancel(scope, partial.jobId));
		const refusedJob = newId();
		expect(() =>
			f.database.write((scope) => {
				f.jobs.enqueue(scope, {
					id: refusedJob,
					accountId: f.account.id,
					ownerId: f.account.userId,
					kind: "sync",
					refId: partial.scanId,
				});
				cursors.resync(
					scope,
					f.ref(),
					partial.scanId,
					partial.version,
					refusedJob,
					requestedSince - 1,
				);
			}),
		).toThrow(NativeSyncCursorError);
		expect(f.database.write((scope) => f.jobs.get(scope, refusedJob))).toBeUndefined();
		const stricterSince = NOW - 3 * DAY_MS;
		const reset = f.database.write((scope) => {
			const jobId = newId();
			f.jobs.enqueue(scope, {
				id: jobId,
				accountId: f.account.id,
				ownerId: f.account.userId,
				kind: "sync",
				refId: partial.scanId,
			});
			return cursors.resync(scope, f.ref(), partial.scanId, partial.version, jobId, stricterSince);
		});
		expect(reset.since).toBe(stricterSince);
		expect(reset.resyncCount).toBe(1);
		expect(
			f.database.write((scope) => cursors.check(scope, f.ref(), reset.scanId, reset.version)).since,
		).toBe(stricterSince);
		const currentLease = claim(f, reset);
		f.database.write((scope) => f.jobs.complete(scope, currentLease));
	});
	it("derives a direct original resync boundary when its caller omits a restriction", async () => {
		const { f, cursors } = await setup();
		f.clock.wall = NOW;
		const first = start(f, cursors);
		const partial = commit(f, cursors, first.scan, first.lease, "DYTEST-native-anchor", true);
		f.clock.wall += 1_000;
		f.clock.monotonic += 1_000;
		const scan = f.database.write((scope) => {
			f.jobs.cancel(scope, partial.jobId);
			const jobId = newId();
			f.jobs.enqueue(scope, {
				id: jobId,
				accountId: f.account.id,
				ownerId: f.account.userId,
				kind: "sync",
				refId: partial.scanId,
			});
			return cursors.resync(scope, f.ref(), partial.scanId, partial.version, jobId);
		});
		expect(scan.since).toBe(f.clock.wall - f.account.historyLimitDays * DAY_MS);
		expect(scan.since).toBeGreaterThan(first.scan.since ?? 0);
		expect(scan.resyncCount).toBe(1);
		expect(
			f.database.write((scope) => cursors.continuation(scope, f.ref(), scan.scanId, scan.version)),
		).toBeNull();
		const lease = claim(f, scan);
		f.database.write((scope) => f.jobs.complete(scope, lease));
	});
	it("rejects foreign original account binding and rolls back the matching native enqueue", async () => {
		const { f } = await setup();
		const foreign = await setup();
		const cursors = new NativeSyncCursors(
			f.database,
			f.model,
			f.devices,
			f.jobs,
			foreign.f.accounts,
			f.nativeClock,
		);
		const scanId = newId(),
			jobId = newId();
		expect(() =>
			f.database.write((scope) => {
				f.jobs.enqueue(scope, {
					id: jobId,
					accountId: f.account.id,
					ownerId: f.account.userId,
					kind: "sync",
					refId: scanId,
				});
				cursors.create(scope, f.ref(), { scanId, jobId, requestMode: "initial", since: 0 });
			}),
		).toThrow(NativeSyncCursorError);
		expect(f.database.write((scope) => f.jobs.get(scope, jobId))).toBeUndefined();
	});
	it("refuses an anchor sampled before its original native job birth", async () => {
		const { f, cursors } = await setup();
		f.clock.wall = NOW;
		const scanId = newId(),
			jobId = newId();
		try {
			expect(() =>
				f.database.write((scope) => {
					f.jobs.enqueue(scope, {
						id: jobId,
						accountId: f.account.id,
						ownerId: f.account.userId,
						kind: "sync",
						refId: scanId,
					});
					f.clock.wall -= 1;
					cursors.create(scope, f.ref(), { scanId, jobId, requestMode: "initial", since: 0 });
				}),
			).toThrow(NativeSyncCursorError);
		} finally {
			f.clock.wall = NOW;
		}
		expect(f.database.write((scope) => f.jobs.get(scope, jobId))).toBeUndefined();
	});
	it("keeps legacy DATA readable but retires its original active job before fresh work", async () => {
		const { f, cursors } = await setup();
		f.clock.wall = NOW;
		const old = start(f, cursors);
		f.database.write((scope) =>
			scope.sql.run("DELETE FROM main.sync_scan_anchors WHERE scan_id=?", [old.scan.scanId]),
		);
		expect(f.database.write((scope) => cursors.get(scope, f.ref(), old.scan.scanId))?.since).toBe(
			old.scan.since,
		);
		expect(() =>
			f.database.write((scope) => cursors.check(scope, f.ref(), old.scan.scanId, old.scan.version)),
		).toThrow(NativeSyncCursorError);
		expect(() => f.database.write((scope) => cursors.active(scope, f.ref()))).toThrow(
			NativeSyncCursorError,
		);
		expect(f.database.write((scope) => cursors.retireStranded(scope, f.ref()))).toBe(true);
		expect(f.database.write((scope) => cursors.retireStranded(scope, f.ref()))).toBe(false);
		expect(f.database.write((scope) => f.jobs.get(scope, old.scan.jobId))?.state).toBe("CANCELLED");
		expect(() => f.database.write((scope) => f.jobs.renew(scope, old.lease))).toThrow();
		const current = start(f, cursors);
		expect(current.scan.since).toBe(NOW - f.account.historyLimitDays * DAY_MS);
		expect(f.database.write((scope) => f.model.checkpoint(scope, f.ref()))).toEqual({
			cursor: null,
			revision: 0,
		});
		f.database.write((scope) => f.jobs.complete(scope, current.lease));
	});
	it.each(["clock", "days", "job", "job-birth", "since"] as const)(
		"refuses corrupt durable anchor %s without legacy promotion",
		async (changed) => {
			const { f, cursors } = await setup();
			f.clock.wall = NOW;
			const { scan } = start(f, cursors);
			f.database.write((scope) => {
				if (changed === "clock")
					scope.sql.run(
						"UPDATE main.sync_scan_anchors SET sampled_at=sampled_at-1 WHERE scan_id=?",
						[scan.scanId],
					);
				if (changed === "days")
					scope.sql.run(
						"UPDATE main.sync_scan_anchors SET history_days=history_days+1 WHERE scan_id=?",
						[scan.scanId],
					);
				if (changed === "job")
					scope.sql.run("UPDATE main.sync_scan_anchors SET anchor_job_id=? WHERE scan_id=?", [
						newId(),
						scan.scanId,
					]);
				if (changed === "job-birth")
					scope.sql.run(
						"UPDATE main.sync_scan_anchors SET job_created_at=sampled_at+1 WHERE scan_id=?",
						[scan.scanId],
					);
				if (changed === "since")
					scope.sql.run("UPDATE main.sync_scans SET since=0 WHERE id=?", [scan.scanId]);
			});
			expect(() =>
				f.database.write((scope) => cursors.check(scope, f.ref(), scan.scanId, scan.version)),
			).toThrow(NativeSyncCursorError);
			expect(f.database.write((scope) => cursors.retireStranded(scope, f.ref()))).toBe(false);
		},
	);
	it.each([
		["initial", "a call of its own"],
		["initial", "the next scan"],
		["delta", "a call of its own"],
		["delta", "the next scan"],
	])("ends a scan (%s) that began after the clock's time, by %s", async (mode, by) => {
		const { f, cursors } = await setup();
		f.clock.wall = NOW;
		if (mode === "delta") {
			const seed = start(f, cursors);
			commit(f, cursors, seed.scan, seed.lease, "DYTEST-seed");
		}
		const first = start(f, cursors);
		expect(first.scan.requestMode).toBe(mode);
		const paged = commit(f, cursors, first.scan, first.lease, "DYTEST-p1", true, true);
		const lease = claim(f, paged);
		const retire = () => f.database.write((scope) => cursors.retireStranded(scope, f.ref()));
		const checkpoint = () => f.database.write((scope) => f.model.checkpoint(scope, f.ref()));
		const messages = () => f.database.write((scope) => f.model.messages(scope, f.ref()));
		const [before, stored] = [checkpoint(), messages()];
		expect(stored).toHaveLength(1);
		// One that began at this very moment is good.
		expect(retire()).toBe(false);
		f.clock.wall = NOW - 1;
		expect(() => f.database.write((scope) => cursors.active(scope, f.ref()))).toThrow(
			NativeSyncCursorError,
		);
		if (by === "a call of its own") expect([retire(), retire()]).toEqual([true, false]);
		const next = start(f, cursors);
		expect(f.database.write((scope) => cursors.get(scope, f.ref(), paged.scanId))).toEqual({
			...paged,
			status: "cancelled",
			version: paged.version + 1,
		});
		expect(f.database.write((scope) => f.jobs.get(scope, paged.jobId))?.state).toBe("CANCELLED");
		expect(() => f.database.write((scope) => f.jobs.renew(scope, lease))).toThrow();
		expect([checkpoint(), messages()]).toEqual([before, stored]);
		// A listing starts over, a delta goes on behind its last stored page.
		expect(next.scan).toMatchObject({
			requestMode: mode,
			since: NOW - 1 - f.account.historyLimitDays * DAY_MS,
			...before,
		});
		const { scanId, version } = next.scan;
		expect(f.database.write((scope) => cursors.continuation(scope, f.ref(), scanId, version))).toBe(
			mode === "initial" ? null : "DYTEST-p1",
		);
		expect(commit(f, cursors, next.scan, next.lease, "DYTEST-end").status).toBe("waiting");
	});
	it("leaves a scan alone while its account lies ahead of the clock as well", async () => {
		const { f, cursors } = await setup();
		f.clock.wall = NOW;
		const { scan } = start(f, cursors);
		const retire = () => f.database.write((scope) => cursors.retireStranded(scope, f.ref()));
		f.clock.wall = f.account.createdAt - 1;
		expect(retire).toThrow(NativeSyncCursorError);
		expect(() => start(f, cursors)).toThrow(NativeSyncCursorError);
		expect(f.database.write((scope) => cursors.get(scope, f.ref(), scan.scanId))).toEqual(scan);
		expect(f.database.write((scope) => f.jobs.get(scope, scan.jobId))?.state).toBe("RUNNING");
		f.clock.wall = f.account.createdAt;
		expect(retire()).toBe(true);
	});
	it("preserves a native anchor across reopen without retaining the completed anchor job", async () => {
		const { f, cursors } = await setup();
		f.clock.wall = NOW;
		const first = start(f, cursors);
		const partial = commit(f, cursors, first.scan, first.lease, "DYTEST-pruned-anchor-job", true);
		expect(
			f.database.write((scope) =>
				scope.sql.run("DELETE FROM main.jobs WHERE id=? AND state='SUCCEEDED'", [first.scan.jobId]),
			).changes,
		).toBe(1);
		await f.reopen();
		const reopened = new NativeSyncCursors(
			f.database,
			f.model,
			f.devices,
			f.jobs,
			f.accounts,
			f.nativeClock,
		);
		const held = claim(f, partial);
		expect(
			f.database.write((scope) => reopened.check(scope, f.ref(), partial.scanId, partial.version))
				.since,
		).toBe(first.scan.since);
		const finished = commit(f, reopened, partial, held, "DYTEST-after-anchor-job-prune");
		expect(finished.status).toBe("waiting");
		expect(finished.revision).toBe(2);
	});
	it("starts three consecutive successful scans and retains waiting history", async () => {
		const { f, cursors } = await setup();
		for (let i = 0; i < 3; i++) {
			const { scan, lease } = start(f, cursors);
			expect(scan.requestMode).toBe(i === 0 ? "initial" : "delta");
			const result = commit(f, cursors, scan, lease, "DYTEST-idle-cursor");
			expect(result).toMatchObject({ status: "waiting", ordinal: 1, revision: i + 1 });
			expect(result.jobId).toBe(scan.jobId);
		}
		const scans = f.database.write((scope) => cursors.list(scope, f.ref()));
		expect(scans).toHaveLength(3);
		expect(scans.every((scan) => scan.status === "waiting")).toBe(true);
		expect(Object.isFrozen(scans)).toBe(true);
	});
	it("permits a stationary empty first delta page but not a page with observations", async () => {
		const { f, cursors } = await setup();
		let work = start(f, cursors);
		commit(f, cursors, work.scan, work.lease, "DYTEST-idle");
		work = start(f, cursors);
		expect(() => commit(f, cursors, work.scan, work.lease, "DYTEST-idle", false, true)).toThrow(
			NativeSyncCursorError,
		);
		expect(f.database.write((scope) => f.model.checkpoint(scope, f.ref()))).toEqual({
			cursor: "DYTEST-idle",
			revision: 1,
		});
		expect(f.database.write((scope) => f.model.messages(scope, f.ref()))).toEqual([]);
	});
	it("refuses a continuing stationary cursor and rolls back the metadata page", async () => {
		const { f, cursors } = await setup();
		const first = start(f, cursors);
		commit(f, cursors, first.scan, first.lease, "DYTEST-idle");
		const next = start(f, cursors);
		expect(() => commit(f, cursors, next.scan, next.lease, "DYTEST-idle", true)).toThrow(
			NativeSyncCursorError,
		);
		expect(f.database.write((scope) => f.model.checkpoint(scope, f.ref())).revision).toBe(1);
	});
	it("rejects a terminal return to the pass origin after genuine forward progress", async () => {
		const { f, cursors } = await setup();
		const seed = start(f, cursors);
		commit(f, cursors, seed.scan, seed.lease, "DYTEST-a");
		const next = start(f, cursors);
		const advanced = commit(f, cursors, next.scan, next.lease, "DYTEST-b", true, true);
		expect(() => commit(f, cursors, advanced, claim(f, advanced), "DYTEST-a")).toThrow(
			NativeSyncCursorError,
		);
		expect(f.database.write((scope) => f.model.checkpoint(scope, f.ref()))).toEqual({
			cursor: "DYTEST-b",
			revision: 2,
		});
	});
	it("lets a delta of several pages without a change end where it began, but not go on there", async () => {
		const { f, cursors } = await setup();
		const seed = start(f, cursors);
		commit(f, cursors, seed.scan, seed.lease, "DYTEST-a");
		const next = start(f, cursors);
		const advanced = commit(f, cursors, next.scan, next.lease, "DYTEST-b", true);
		const lease = claim(f, advanced);
		expect(() => commit(f, cursors, advanced, lease, "DYTEST-a", true)).toThrow(
			NativeSyncCursorError,
		);
		const again = f.database.write((scope) => f.jobs.get(scope, advanced.jobId));
		expect(again?.state).toBe("RUNNING");
		f.clock.wall += 60_000;
		f.clock.monotonic += 60_000;
		expect(commit(f, cursors, advanced, claim(f, advanced), "DYTEST-a")).toMatchObject({
			status: "waiting",
			ordinal: 2,
			cursor: "DYTEST-a",
			revision: 3,
		});
	});
	it("rejects a terminal cursor already seen earlier in the same pass", async () => {
		const { f, cursors } = await setup();
		const first = start(f, cursors);
		const a = commit(f, cursors, first.scan, first.lease, "DYTEST-a", true);
		const b = commit(f, cursors, a, claim(f, a), "DYTEST-b", true);
		expect(() => commit(f, cursors, b, claim(f, b), "DYTEST-a")).toThrow();
		expect(f.database.write((scope) => f.model.checkpoint(scope, f.ref()))).toEqual({
			cursor: "DYTEST-b",
			revision: 2,
		});
	});
	it("lets a listing end where the page before got to, but not go on there", async () => {
		const { f, cursors } = await setup();
		const first = start(f, cursors);
		const a = commit(f, cursors, first.scan, first.lease, "DYTEST-a", true);
		const b = commit(f, cursors, a, claim(f, a), "DYTEST-b", true);
		expect(() => commit(f, cursors, b, claim(f, b), "DYTEST-b", true)).toThrow();
		expect(f.database.write((scope) => f.model.checkpoint(scope, f.ref()))).toEqual({
			cursor: "DYTEST-b",
			revision: 2,
		});
		f.clock.wall += 60_000;
		f.clock.monotonic += 60_000;
		expect(commit(f, cursors, b, claim(f, b), "DYTEST-b", false, true)).toMatchObject({
			status: "waiting",
			ordinal: 3,
			cursor: "DYTEST-b",
		});
		expect(start(f, cursors).scan).toMatchObject({ requestMode: "delta", cursor: "DYTEST-b" });
	});
	it("lets a delta end where the page before got to only if its last page brings no change", async () => {
		const { f, cursors } = await setup();
		const seed = start(f, cursors);
		commit(f, cursors, seed.scan, seed.lease, "DYTEST-a");
		const next = start(f, cursors);
		const b = commit(f, cursors, next.scan, next.lease, "DYTEST-b", true, true);
		expect(() => commit(f, cursors, b, claim(f, b), "DYTEST-b", false, true)).toThrow(
			NativeSyncCursorError,
		);
		f.clock.wall += 60_000;
		f.clock.monotonic += 60_000;
		expect(commit(f, cursors, b, claim(f, b), "DYTEST-b")).toMatchObject({
			status: "waiting",
			cursor: "DYTEST-b",
			revision: 3,
		});
	});
	it("allows only one active scan per account and rolls back a caught second enqueue", async () => {
		const { f, cursors } = await setup();
		const first = start(f, cursors);
		let attempted = "";
		expect(() =>
			f.database.write((scope) => {
				const scanId = newId();
				attempted = newId();
				f.jobs.enqueue(scope, {
					id: attempted,
					accountId: f.account.id,
					ownerId: f.account.userId,
					kind: "sync",
					refId: scanId,
				});
				try {
					cursors.create(scope, f.ref(), {
						scanId,
						jobId: attempted,
						requestMode: "initial",
						since: 0,
					});
				} catch {}
			}),
		).toThrow();
		expect(f.database.write((scope) => f.jobs.get(scope, attempted))).toBeUndefined();
		expect(
			f.database.write((scope) => cursors.get(scope, f.ref(), first.scan.scanId))?.version,
		).toBe(1);
	});
	it("requires the original matching sync job rather than another native job", async () => {
		const { f, cursors } = await setup();
		const scanId = newId(),
			jobId = newId();
		expect(() =>
			f.database.write((scope) => {
				f.jobs.enqueue(scope, {
					id: jobId,
					accountId: f.account.id,
					ownerId: f.account.userId,
					kind: "draft",
					refId: scanId,
				});
				cursors.create(scope, f.ref(), { scanId, jobId, requestMode: "initial", since: 0 });
			}),
		).toThrow(NativeSyncCursorError);
		expect(f.database.write((scope) => f.jobs.get(scope, jobId))).toBeUndefined();
	});
	it("retires the original running scan after genuine account replacement and keeps the new generation usable", async () => {
		const { f, cursors } = await setup();
		const oldRef = f.ref();
		const old = start(f, cursors);
		expect(old.lease.job.state).toBe("RUNNING");
		const replacement = f.database.write((scope) =>
			f.accounts.replace(
				scope,
				{ ...f.account, mode: "read_only", historyLimitDays: 7 },
				f.generation,
			),
		);
		expect(replacement.generation).toBe(oldRef.generation + 1);
		if (replacement.account.channel !== "email")
			throw new Error("Synthetic replacement account is not email");
		f.account = replacement.account;
		f.generation = replacement.generation;
		expect(() =>
			f.database.write((scope) => cursors.check(scope, oldRef, old.scan.scanId, old.scan.version)),
		).toThrow(NativeSyncCursorError);
		const fresh = start(f, cursors);
		expect(fresh.scan).toMatchObject({
			generation: replacement.generation,
			mode: "read_only",
			status: "active",
		});
		expect(fresh.scan.scanId).not.toBe(old.scan.scanId);
		expect(fresh.lease.job.state).toBe("RUNNING");
		expect(f.database.write((scope) => f.jobs.get(scope, old.scan.jobId))?.state).toBe("CANCELLED");
		expect(
			f.native.store.read((sql) =>
				sql.get<{ status: string; version: number; generation: number }>(
					"SELECT status,version,generation FROM main.sync_scans WHERE id=?",
					[old.scan.scanId],
				),
			),
		).toEqual({
			status: "cancelled",
			version: old.scan.version + 1,
			generation: oldRef.generation,
		});
		expect(() => f.database.write((scope) => f.jobs.renew(scope, old.lease))).toThrow(
			"Durable work lease refused",
		);
		expect(() => commit(f, cursors, fresh.scan, old.lease, "DYTEST-retired-lease")).toThrow();
		expect(f.database.write((scope) => f.model.checkpoint(scope, f.ref()))).toEqual({
			cursor: null,
			revision: 0,
		});
		expect(f.database.write((scope) => f.jobs.get(scope, fresh.scan.jobId))?.state).toBe("RUNNING");
		const applied = commit(f, cursors, fresh.scan, fresh.lease, "DYTEST-replacement-current");
		expect(applied).toMatchObject({
			generation: replacement.generation,
			mode: "read_only",
			status: "waiting",
			cursor: "DYTEST-replacement-current",
			revision: 1,
		});
	});
	it("refuses stale versions without committing a caught surrounding write", async () => {
		const { f, cursors } = await setup();
		const { scan } = start(f, cursors);
		expect(() =>
			f.database.write((scope) => {
				try {
					cursors.check(scope, f.ref(), scan.scanId, 2);
				} catch {}
			}),
		).toThrow();
		expect(f.database.write((scope) => cursors.check(scope, f.ref(), scan.scanId, 1)).version).toBe(
			1,
		);
	});
	it("does not accept success without the native page ledger and original completed job", async () => {
		const { f, cursors } = await setup();
		const { scan } = start(f, cursors);
		expect(() =>
			f.database.write((scope) =>
				cursors.advanceApplied(scope, f.ref(), {
					scanId: scan.scanId,
					expectedVersion: scan.version,
					jobId: scan.jobId,
					nextJobId: null,
					reportedMore: false,
				}),
			),
		).toThrow(NativeSyncCursorError);
		expect(f.database.write((scope) => f.model.checkpoint(scope, f.ref()))).toEqual({
			cursor: null,
			revision: 0,
		});
	});
	it.each([
		["nonempty", true],
		["empty", false],
	] as const)(
		"commits a %s first terminal replacement at the saved origin",
		async (_description, withObservation) => {
			const { f, cursors } = await setup();
			const { scan, lease, retiredLease } = startReplacement(f, cursors);
			expect(scan).toMatchObject({
				requestMode: "resync",
				resyncCount: 1,
				ordinal: 1,
				cursor: RESCAN_ORIGIN,
			});
			expect(
				f.database.write((scope) =>
					cursors.continuation(scope, f.ref(), scan.scanId, scan.version),
				),
			).toBeNull();
			const before = scanRowCounts(f, scan);
			const applied = commit(f, cursors, scan, lease, RESCAN_ORIGIN, false, withObservation);
			expect(applied).toMatchObject({
				jobId: scan.jobId,
				status: "waiting",
				cursor: RESCAN_ORIGIN,
				ordinal: scan.ordinal + 1,
				revision: scan.revision + 1,
				version: scan.version + 1,
			});
			expect(f.database.write((scope) => f.model.checkpoint(scope, f.ref()))).toEqual({
				cursor: RESCAN_ORIGIN,
				revision: scan.revision + 1,
			});
			expect(f.database.write((scope) => f.jobs.get(scope, scan.jobId))?.state).toBe("SUCCEEDED");
			expect(f.database.write((scope) => f.jobs.get(scope, retiredLease.job.id))?.state).toBe(
				"CANCELLED",
			);
			expect(scanRowCounts(f, scan)).toEqual({
				pages: 2,
				observations: withObservation ? 1 : 0,
				jobs: before.jobs,
			});
			expect(f.database.write((scope) => f.model.messages(scope, f.ref()))).toHaveLength(
				withObservation ? 1 : 0,
			);
		},
	);
	it("continues a replacement at the saved origin and rolls back its second page there", async () => {
		const { f, cursors } = await setup();
		const { scan, lease } = startReplacement(f, cursors);
		const advanced = commit(f, cursors, scan, lease, RESCAN_ORIGIN, true);
		expect(advanced).toMatchObject({ status: "active", ordinal: 2, revision: scan.revision + 1 });
		const nextLease = claim(f, advanced);
		expect(
			f.database.write((scope) =>
				cursors.continuation(scope, f.ref(), scan.scanId, advanced.version),
			),
		).toBe(RESCAN_ORIGIN);
		const before = scanRowCounts(f, scan);
		expect(() => commit(f, cursors, advanced, nextLease, RESCAN_ORIGIN, true, true)).toThrow();
		expect(f.database.write((scope) => f.model.checkpoint(scope, f.ref()))).toEqual({
			cursor: RESCAN_ORIGIN,
			revision: advanced.revision,
		});
		expect(f.database.write((scope) => cursors.get(scope, f.ref(), scan.scanId))).toEqual(advanced);
		expect(f.database.write((scope) => f.jobs.get(scope, advanced.jobId))?.state).toBe("RUNNING");
		expect(scanRowCounts(f, scan)).toEqual(before);
		expect(f.database.write((scope) => f.model.messages(scope, f.ref()))).toEqual([]);
	});
	it("refuses a late cancelled lease while the replacement remains active", async () => {
		const { f, cursors } = await setup();
		const { scan, lease, retiredLease } = startReplacement(f, cursors);
		const before = scanRowCounts(f, scan);
		const replacementJob = f.database.write((scope) => f.jobs.get(scope, scan.jobId));
		expect(scan.status).toBe("active");
		expect(replacementJob?.state).toBe("RUNNING");
		expect(f.database.write((scope) => f.jobs.get(scope, retiredLease.job.id))?.state).toBe(
			"CANCELLED",
		);
		expect(
			f.database.write((scope) => cursors.check(scope, f.ref(), scan.scanId, scan.version)),
		).toEqual(scan);

		expect(() =>
			f.database.write((scope) =>
				f.model.applyPage(
					scope,
					retiredLease,
					f.page([emailMessage()], {
						expectedCursor: scan.cursor,
						expectedRevision: scan.revision,
						cursor: RESCAN_ORIGIN,
					}),
				),
			),
		).toThrow();
		expect(f.database.write((scope) => f.model.checkpoint(scope, f.ref()))).toEqual({
			cursor: RESCAN_ORIGIN,
			revision: scan.revision,
		});
		expect(f.database.write((scope) => cursors.get(scope, f.ref(), scan.scanId))).toEqual(scan);
		expect(f.database.write((scope) => f.jobs.get(scope, scan.jobId))).toEqual(replacementJob);
		expect(scanRowCounts(f, scan)).toEqual(before);
		expect(f.database.write((scope) => f.model.messages(scope, f.ref()))).toEqual([]);

		const applied = commit(f, cursors, scan, lease, RESCAN_ORIGIN, false, true);
		expect(applied).toMatchObject({
			jobId: scan.jobId,
			status: "waiting",
			cursor: RESCAN_ORIGIN,
			revision: scan.revision + 1,
		});
		expect(f.database.write((scope) => f.jobs.get(scope, scan.jobId))?.state).toBe("SUCCEEDED");
		expect(scanRowCounts(f, scan)).toEqual({ pages: 2, observations: 1, jobs: before.jobs });
	});
	it("refuses to replay the committed terminal replacement", async () => {
		const { f, cursors } = await setup();
		const { scan, lease } = startReplacement(f, cursors);
		const applied = commit(f, cursors, scan, lease, RESCAN_ORIGIN, false, true);
		const before = scanRowCounts(f, scan);
		expect(() => commit(f, cursors, scan, lease, RESCAN_ORIGIN, false, true)).toThrow(
			NativeSyncCursorError,
		);
		expect(() => f.database.write((scope) => f.jobs.renew(scope, lease))).toThrow(
			"Durable work lease refused",
		);
		expect(f.database.write((scope) => cursors.get(scope, f.ref(), scan.scanId))).toEqual(applied);
		expect(scanRowCounts(f, scan)).toEqual(before);
	});
	it("refuses to return to a page of the replacement but not to the saved origin", async () => {
		const { f, cursors } = await setup();
		const { scan, lease } = startReplacement(f, cursors);
		const forward = commit(f, cursors, scan, lease, "DYTEST-rescan-forward", true, true);
		const advanced = commit(f, cursors, forward, claim(f, forward), "DYTEST-rescan-further", true);
		const nextLease = claim(f, advanced);
		const before = scanRowCounts(f, scan);
		expect(() => commit(f, cursors, advanced, nextLease, "DYTEST-rescan-forward")).toThrow();
		expect(f.database.write((scope) => f.model.checkpoint(scope, f.ref()))).toEqual({
			cursor: "DYTEST-rescan-further",
			revision: advanced.revision,
		});
		expect(f.database.write((scope) => cursors.get(scope, f.ref(), scan.scanId))).toEqual(advanced);
		expect(scanRowCounts(f, scan)).toEqual(before);
		f.clock.wall += 60_000;
		f.clock.monotonic += 60_000;
		expect(commit(f, cursors, advanced, claim(f, advanced), RESCAN_ORIGIN)).toMatchObject({
			status: "waiting",
			cursor: RESCAN_ORIGIN,
			revision: advanced.revision + 1,
		});
	});
	it("starts over after a listing that broke off, however far its resync got", async () => {
		const { f, cursors } = await setup();
		const next = () => f.database.write((scope) => cursors.nextMode(scope, f.ref()));
		const begin = (mode: "initial" | "delta") => {
			expect(next()).toBe(mode);
			const work = start(f, cursors);
			expect(work.scan.requestMode).toBe(mode);
			return work;
		};
		const first = begin("initial");
		stop(f, cursors, first.scan);
		const listing = begin("initial");
		const paged = commit(f, cursors, listing.scan, listing.lease, "DYTEST-p1", true);
		stop(f, cursors, replace(f, cursors, paged));
		const second = begin("initial");
		expect(second.scan).toMatchObject({ cursor: "DYTEST-p1", revision: 1, resyncCount: 0 });
		expect(
			f.database.write((scope) => cursors.continuation(scope, f.ref(), second.scan.scanId, 1)),
		).toBeNull();
		stop(f, cursors, second.scan);
		const third = begin("initial");
		const resync = replace(f, cursors, third.scan);
		stop(f, cursors, commit(f, cursors, resync, claim(f, resync), "DYTEST-p1", true));
		const last = begin("initial");
		commit(f, cursors, last.scan, last.lease, "DYTEST-end");
		stop(f, cursors, begin("delta").scan);
		const delta = begin("delta");
		stop(f, cursors, commit(f, cursors, delta.scan, delta.lease, "DYTEST-d1", true));
		expect(begin("delta").scan.cursor).toBe("DYTEST-d1");
	});
	it("creates a scan in no other mode than the next one", async () => {
		const { f, cursors } = await setup();
		const create = (requestMode: "initial" | "delta") => {
			const scanId = newId();
			const jobId = newId();
			return f.database.write((scope) => {
				f.jobs.enqueue(scope, {
					id: jobId,
					accountId: f.account.id,
					ownerId: f.account.userId,
					kind: "sync",
					refId: scanId,
				});
				return cursors.create(scope, f.ref(), { scanId, jobId, requestMode });
			});
		};
		const listing = start(f, cursors);
		stop(f, cursors, commit(f, cursors, listing.scan, listing.lease, "DYTEST-p1", true));
		expect(() => create("delta")).toThrow(NativeSyncCursorError);
		const again = create("initial");
		commit(f, cursors, again, claim(f, again), "DYTEST-end");
		expect(() => create("initial")).toThrow(NativeSyncCursorError);
		expect(create("delta").cursor).toBe("DYTEST-end");
	});
	it("allows one native cancelled-job resync and retains the total page budget", async () => {
		const { f, cursors } = await setup();
		const first = start(f, cursors);
		const advanced = commit(f, cursors, first.scan, first.lease, "DYTEST-a", true);
		const replacement = f.database.write((scope) => {
			f.jobs.cancel(scope, advanced.jobId);
			const jobId = newId();
			f.jobs.enqueue(scope, {
				id: jobId,
				accountId: f.account.id,
				ownerId: f.account.userId,
				kind: "sync",
				refId: advanced.scanId,
			});
			return cursors.resync(scope, f.ref(), advanced.scanId, advanced.version, jobId, 1);
		});
		expect(replacement).toMatchObject({
			resyncCount: 1,
			requestMode: "resync",
			ordinal: 1,
			since: 1,
			cursor: "DYTEST-a",
		});
		expect(() =>
			f.database.write((scope) => {
				f.jobs.cancel(scope, replacement.jobId);
				const jobId = newId();
				f.jobs.enqueue(scope, {
					id: jobId,
					accountId: f.account.id,
					ownerId: f.account.userId,
					kind: "sync",
					refId: replacement.scanId,
				});
				cursors.resync(scope, f.ref(), replacement.scanId, replacement.version, jobId, 2);
			}),
		).toThrow(NativeSyncCursorError);
		expect(f.database.write((scope) => f.jobs.get(scope, replacement.jobId))?.state).toBe(
			"PENDING",
		);
	});
	it("refuses a fresh resync-mode scan rather than resetting its resync budget", async () => {
		const { f, cursors } = await setup();
		expect(() =>
			f.database.write((scope) => {
				const scanId = newId(),
					jobId = newId();
				f.jobs.enqueue(scope, {
					id: jobId,
					accountId: f.account.id,
					ownerId: f.account.userId,
					kind: "sync",
					refId: scanId,
				});
				cursors.create(scope, f.ref(), { scanId, jobId, requestMode: "resync", since: 0 });
			}),
		).toThrow(NativeSyncCursorError);
	});
	it("requires genuine cancelled state before stopping and permits normal cancellation", async () => {
		const { f, cursors } = await setup();
		const { scan } = start(f, cursors);
		expect(() =>
			f.database.write((scope) =>
				cursors.stop(scope, f.ref(), scan.scanId, scan.version, "cancelled"),
			),
		).toThrow(NativeSyncCursorError);
		const cancelled = f.database.write((scope) => {
			f.jobs.cancel(scope, scan.jobId);
			return cursors.stop(scope, f.ref(), scan.scanId, scan.version, "cancelled");
		});
		expect(cancelled).toMatchObject({ status: "cancelled", version: 2 });
		const next = start(f, cursors);
		expect(next.scan.scanId).not.toBe(scan.scanId);
	});
	it("stops a scan as failed only after its job has failed or was given up", async () => {
		const { f, cursors } = await setup();
		const stop = (scan: SyncScan, status: "cancelled" | "failed") =>
			f.database.write((scope) => cursors.stop(scope, f.ref(), scan.scanId, scan.version, status));
		const first = start(f, cursors);
		expect(() => stop(first.scan, "failed")).toThrow(NativeSyncCursorError);
		f.database.write((scope) => f.jobs.cancel(scope, first.scan.jobId));
		expect(stop(first.scan, "failed")).toMatchObject({ status: "failed", version: 2 });
		const second = start(f, cursors);
		f.store.write((tx) => tx.run("UPDATE main.jobs SET attempts=max_attempts"));
		f.clock.wall += 30_000;
		f.database.write((scope) => f.jobs.recover(scope));
		expect(() => stop(second.scan, "cancelled")).toThrow(NativeSyncCursorError);
		expect(stop(second.scan, "failed")).toMatchObject({ status: "failed", version: 2 });
	});
	it("rejects copied and retired scopes without invoking supplied accessors", async () => {
		const { f, cursors } = await setup();
		let retired: Parameters<typeof cursors.current>[0] | undefined;
		f.database.write((scope) => {
			retired = scope;
		});
		expect(() => cursors.current(retired!, f.ref())).toThrow(NativeSyncCursorError);
		let calls = 0;
		const copied = Object.defineProperty({}, "sql", {
			get() {
				calls++;
				throw new Error("trap");
			},
		});
		expect(() => cursors.current(copied as Parameters<typeof cursors.current>[0], f.ref())).toThrow(
			NativeSyncCursorError,
		);
		expect(calls).toBe(0);
	});
	it("refuses accessor reference input without calling its getter", async () => {
		const { f, cursors } = await setup();
		let calls = 0;
		const ref = Object.defineProperty({ ...f.ref() }, "generation", {
			enumerable: true,
			get() {
				calls++;
				return 1;
			},
		});
		expect(() => f.database.write((scope) => cursors.current(scope, ref))).toThrow(
			NativeSyncCursorError,
		);
		expect(calls).toBe(0);
	});
	it("refuses a foreign native metadata store rather than accepting structural affinity", async () => {
		const { f, cursors } = await setup();
		const second = await setup();
		expect(f.database.write((scope) => cursors.current(scope, f.ref())).ownerId).toBe(
			f.account.userId,
		);
		const foreign = new NativeSyncCursors(
			f.database,
			second.f.model,
			f.devices,
			f.jobs,
			f.accounts,
			f.nativeClock,
		);
		expect(() => f.database.write((scope) => foreign.current(scope, f.ref()))).toThrow(
			NativeSyncCursorError,
		);
	});
	it("bounds list reads and detaches immutable results", async () => {
		const { f, cursors } = await setup();
		const { scan } = start(f, cursors);
		expect(() => f.database.write((scope) => cursors.list(scope, f.ref(), null, 101))).toThrow(
			NativeSyncCursorError,
		);
		const result = f.database.write((scope) => cursors.list(scope, f.ref(), null, 1));
		expect(result).toHaveLength(1);
		expect(result[0]?.scanId).toBe(scan.scanId);
		expect(Object.isFrozen(result[0])).toBe(true);
	});
	it("finds and resumes the current active scan after more than one hundred waiting scans", async () => {
		const { f, cursors } = await setup();
		for (let i = 0; i < 101; i++) {
			const { scan, lease } = start(f, cursors);
			commit(f, cursors, scan, lease, "DYTEST-history-cursor");
		}
		const { scan, lease } = start(f, cursors);
		const found = f.database.write((scope) => cursors.active(scope, f.ref()));
		expect(found?.scanId).toBe(scan.scanId);
		expect(f.database.write((scope) => cursors.list(scope, f.ref()))).toHaveLength(100);
		const result = commit(f, cursors, found!, lease, "DYTEST-resumed-cursor");
		expect(result).toMatchObject({ status: "waiting", revision: 102 });
		expect(f.database.write((scope) => cursors.active(scope, f.ref()))).toBeUndefined();
	});
	it("recovers the durable journal after reopening the genuine store", async () => {
		const { f, cursors } = await setup();
		f.clock.wall = NOW;
		const { scan, lease } = start(f, cursors);
		const saved = commit(f, cursors, scan, lease, "DYTEST-durable");
		await f.reopen();
		const reopened = new NativeSyncCursors(
			f.database,
			f.model,
			f.devices,
			f.jobs,
			f.accounts,
			f.nativeClock,
		);
		expect(f.database.write((scope) => reopened.get(scope, f.ref(), scan.scanId))).toMatchObject({
			status: "waiting",
			cursor: "DYTEST-durable",
			revision: 1,
			ordinal: 1,
		});
		expect(
			f.database.write((scope) => reopened.check(scope, f.ref(), saved.scanId, saved.version))
				.since,
		).toBe(saved.since);
	});
});
