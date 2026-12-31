import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkDatabase, type WorkScope } from "../../src/jobs/database.ts";
import {
	type DueJobs,
	JOB_KINDS,
	JOB_LEASE_MS,
	JOB_MAX_HANDLES,
	type JobInput,
	type JobLease,
	JobQueue,
	type JobSkip,
} from "../../src/jobs/queue.ts";
import { WorkError } from "../../src/jobs/values.ts";
import { openEncrypted } from "../../src/store/open.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import { nativeBinding } from "../store/helpers.ts";
import { ACCOUNT, fixture, OWNER, REF, testId } from "./fixture.ts";

const OTHER = testId(20);
const THIRD = testId(21);
/** Passes the table's length checks, but is no identifier. */
const DAMAGED = "Z".repeat(26);

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
	f = await fixture();
});
afterEach(() => f.cleanup());

const input = (n: number, more: Partial<JobInput> = {}): JobInput => ({
	id: testId(n),
	accountId: ACCOUNT,
	ownerId: OWNER,
	kind: "sync",
	refId: REF,
	...more,
});
const add = (n: number, more: Partial<JobInput> = {}): void => {
	f.database.write((scope) => f.queue.enqueue(scope, input(n, more)));
};
const claim = (accountId = ACCOUNT, n?: number): JobLease => {
	const lease = f.database.write((scope) =>
		f.queue.claim(scope, accountId, n === undefined ? undefined : testId(n)),
	);
	if (lease === undefined) throw new Error("Nothing to claim");
	return lease;
};
const fail = (lease: JobLease, wait: number): void =>
	f.database.write((scope) => f.queue.fail(scope, lease, wait));
const due = (limit = 10, skip?: JobSkip): DueJobs =>
	f.database.write((scope) => f.queue.due(scope, limit, skip));
const ids = (found: DueJobs): string[] => found.jobs.map(({ id }) => id);
const change = (sql: string, ...values: (string | number)[]): void => {
	f.store.write((tx) => tx.run(sql, values));
};
const everything = (): unknown =>
	f.store.read((sql) => [
		sql.all("SELECT * FROM jobs ORDER BY seq"),
		sql.all("SELECT * FROM events ORDER BY seq"),
	]);
function code(action: () => unknown): string {
	try {
		action();
	} catch (error) {
		if (error instanceof WorkError) return error.code;
		throw error;
	}
	return "none";
}

describe("JobQueue.due", () => {
	it("finds each account's first due job, the one due longest first, and changes nothing", () => {
		add(100);
		f.clock.wall += 10;
		add(101);
		add(110, { accountId: OTHER, kind: "draft" });
		f.clock.wall += 10;
		const before = everything();
		const found = due();
		expect(found).toEqual({
			at: f.clock.wall,
			jobs: [
				expect.objectContaining({ id: testId(100), state: "PENDING", attempts: 0 }),
				expect.objectContaining({ id: testId(110), accountId: OTHER, kind: "draft" }),
			],
			nextAt: null,
		});
		expect(Object.isFrozen(found) && Object.isFrozen(found.jobs)).toBe(true);
		expect(found.jobs.every((job) => Object.isFrozen(job) && !("token" in job))).toBe(true);
		expect(everything()).toEqual(before);
	});

	it("names exactly the job that claim() takes for every account", () => {
		// Every mix of a job that is due, waits, has failed, succeeded or was cancelled.
		const accounts = Array.from({ length: 40 }, (_, n) => testId(500 + n));
		accounts.forEach((accountId, a) => {
			for (let j = 0; j < 4; j++) {
				const n = 1_000 + a * 10 + j;
				add(n, { accountId, maxAttempts: 2 });
				switch ((a * 7 + j * (a + 3)) % 6) {
					case 0:
						fail(claim(accountId, n), 5_000);
						break;
					case 1:
						fail(claim(accountId, n), 0);
						fail(claim(accountId, n), 0);
						break;
					case 2: {
						const lease = claim(accountId, n);
						f.database.write((scope) => f.queue.complete(scope, lease));
						break;
					}
					case 3:
						f.database.write((scope) => f.queue.cancel(scope, testId(n)));
						break;
					case 4:
						fail(claim(accountId, n), 0);
						break;
				}
			}
			if (a % 5 === 0) f.database.write((scope) => f.queue.claim(scope, accountId));
		});
		const found = new Map(due(JOB_MAX_HANDLES).jobs.map((job) => [job.accountId, job.id]));
		const taken = accounts.map((accountId) =>
			f.database.write((scope) => f.queue.claim(scope, accountId)?.job.id),
		);
		add(100);
		change("UPDATE main.jobs SET attempts=max_attempts WHERE id=?", testId(100));
		expect(due()).toMatchObject({ jobs: [] });
		expect(f.database.write((scope) => f.queue.claim(scope, ACCOUNT))).toBeUndefined();
		expect(accounts.map((accountId) => found.get(accountId))).toEqual(taken);
		expect(new Set(taken).size).toBeGreaterThan(20);
		expect(taken.filter((id) => id === undefined).length).toBeGreaterThan(8);
	});

	it("names a job that nothing put off although the clock was set back, and no time for it", () => {
		add(100);
		f.clock.wall += 20_000;
		fail(claim(), 0);
		add(110, { accountId: OTHER });
		add(120, { accountId: THIRD });
		fail(claim(THIRD), 5_000);
		f.clock.wall -= 20_000;
		expect(ids(due())).toEqual([testId(100), testId(110)]);
		expect(due().nextAt).toBe(f.clock.wall + 25_000);
		expect([claim(), claim(OTHER)].map(({ job }) => job.id)).toEqual([testId(100), testId(110)]);
	});

	it("doesn't let an account with a thousand due jobs hide the others", () => {
		f.database.write((scope) => {
			for (let n = 0; n < 1_000; n++) f.queue.enqueue(scope, input(1_000 + n));
		});
		f.clock.wall++;
		add(3_000, { accountId: OTHER });
		add(3_001, { accountId: OTHER });
		f.clock.wall++;
		add(3_002, { accountId: THIRD });
		expect(ids(due(3))).toEqual([testId(1_000), testId(3_000), testId(3_002)]);
		expect(ids(due(2))).toEqual([testId(1_000), testId(3_000)]);
		claim();
		expect(ids(due(2))).toEqual([testId(3_000), testId(3_002)]);
	});

	it("tells when the next job is due or the first lease ends", () => {
		add(100);
		add(101);
		add(110, { accountId: OTHER });
		const start = f.clock.wall;
		fail(claim(ACCOUNT, 100), 50_000);
		expect(due()).toMatchObject({ nextAt: start + 50_000 });
		fail(claim(ACCOUNT, 101), 20_000);
		expect(due()).toMatchObject({ nextAt: start + 20_000 });
		f.clock.wall += 1_000;
		claim(OTHER);
		f.clock.wall += 10_000;
		expect(due()).toEqual({ at: start + 11_000, jobs: [], nextAt: start + 20_000 });
		f.clock.wall = start + 20_000;
		expect(due()).toMatchObject({
			jobs: [{ id: testId(101) }],
			nextAt: start + 1_000 + JOB_LEASE_MS,
		});
		// An ended lease keeps its account closed until recover() has taken it back.
		f.clock.wall = start + 1_000 + JOB_LEASE_MS;
		expect(due()).toMatchObject({ jobs: [{ accountId: ACCOUNT }], nextAt: f.clock.wall });
		f.database.write((scope) => f.queue.recover(scope));
		// Taken back, a job is as due as it was, and so before one that was put off since.
		expect(ids(due())).toEqual([testId(110), testId(101)]);
		expect(due().nextAt).toBe(start + 50_000);
	});

	it("tells the end of the first of several leases, whichever job is older", () => {
		add(100);
		add(110, { accountId: OTHER });
		const start = f.clock.wall;
		claim(OTHER);
		f.clock.wall += 1_000;
		claim();
		expect(due()).toEqual({ at: start + 1_000, jobs: [], nextAt: start + JOB_LEASE_MS });
	});

	it("passes over kinds and jobs that the caller can't start, also for the next time", () => {
		add(100, { kind: "retention" });
		add(101);
		add(102);
		add(110, { accountId: OTHER, kind: "retention" });
		add(120, { accountId: THIRD, kind: "draft" });
		fail(claim(THIRD, 120), 9_000);
		const nextAt = f.clock.wall + 9_000;
		expect(due(10, { kinds: ["retention"] })).toMatchObject({
			jobs: [{ id: testId(101) }],
			nextAt,
		});
		expect(ids(due(10, { kinds: ["retention"], ids: [testId(101)] }))).toEqual([testId(102)]);
		expect(ids(due(10, { ids: [testId(110)] }))).toEqual([testId(100)]);
		expect(due(10, { kinds: ["draft"] }).nextAt).toBeNull();
		expect(due(10, { ids: [testId(120)] }).nextAt).toBeNull();
		expect(due(10, { kinds: JOB_KINDS })).toMatchObject({ jobs: [], nextAt: null });
	});

	it.each([
		["due", () => {}],
		["leased", () => claim()],
		["later", () => fail(claim(), 5_000)],
	])("refuses a damaged %s row instead of passing over it", (_name, prepare) => {
		add(100);
		add(110, { accountId: OTHER });
		prepare();
		change("UPDATE main.jobs SET owner_id=? WHERE id=?", DAMAGED, testId(100));
		expect(code(due)).toBe("data");
		change("UPDATE main.jobs SET owner_id=? WHERE id=?", OWNER, testId(100));
		expect(code(due)).toBe("none");
	});

	it("refuses limits and skips that aren't plain and valid", () => {
		add(100);
		for (const limit of [0, -1, 1.5, Number.NaN, JOB_MAX_HANDLES + 1, "1", undefined])
			expect(code(() => due(limit as number))).toBe(limit === undefined ? "none" : "input");
		const trap = vi.fn(() => []);
		for (const skip of [
			null,
			[],
			{ kinds: ["mail"] },
			{ kinds: "sync" },
			{ kinds: new Set(["sync"]) },
			{ ids: ["short"] },
			{ ids: [testId(1), 5] },
			{ accounts: [ACCOUNT] },
			{ ids: new Proxy([], { get: trap }) },
			Object.defineProperty({}, "kinds", { get: trap, enumerable: true }),
			{ ids: Object.defineProperty([testId(1)], 0, { get: trap }) },
		])
			expect(code(() => due(1, skip as JobSkip))).toBe("input");
		expect(trap).not.toHaveBeenCalled();
	});

	it("never scans the jobs, however many have ended", () => {
		change(
			`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000)
			 INSERT INTO main.jobs(id,account_id,owner_id,kind,ref_id,state,attempts,max_attempts,created_at,next_at)
			 SELECT printf('%026X',i+65536),printf('%026X',i%50+500),?,'sync',?,'SUCCEEDED',1,5,1,1 FROM n`,
			OWNER,
			REF,
		);
		add(100);
		add(110, { accountId: OTHER });
		claim(OTHER);
		add(120, { accountId: THIRD });
		fail(claim(THIRD), 5_000);
		const asked: { sql: string; values: readonly unknown[] }[] = [];
		class Recording extends WorkDatabase {
			override sql(scope: WorkScope): SqlTransaction {
				const inner = super.sql(scope);
				const record = <T>(sql: string, values: readonly unknown[] = [], result: T): T => {
					asked.push({ sql, values });
					return result;
				};
				return {
					...inner,
					get: (sql, values) => record(sql, values, inner.get(sql, values)),
					all: (sql, values) => record(sql, values, inner.all(sql, values)),
				} as SqlTransaction;
			}
		}
		const database = new Recording(f.store);
		const queue = new JobQueue(database, f.events, {
			wallMs: () => f.clock.wall,
			monotonicMs: () => f.clock.monotonic,
		});
		const found = database.write((scope) =>
			queue.due(scope, 4, { kinds: ["draft"], ids: [testId(7)] }),
		);
		expect(ids(found)).toEqual([testId(100)]);
		expect(found.nextAt).toBe(f.clock.wall + 5_000);
		expect(asked.length).toBeGreaterThan(0);
		const raw = openEncrypted({ filename: f.filename, nativeBinding }, f.key);
		try {
			const plan = asked.flatMap(({ sql, values }) =>
				(raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as { detail: string }[]).map(
					({ detail }) => detail,
				),
			);
			expect(plan.filter((step) => /\bjobs_(?:expiring|pending)\b/.test(step))).not.toEqual([]);
			// The only lists read from end to end are the caller's own.
			expect(plan.filter((step) => /^SCAN (?!json_each)/.test(step))).toEqual([]);
		} finally {
			raw.close();
		}
	});
});
