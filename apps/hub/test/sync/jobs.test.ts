import type { NormalizedChange } from "@draftyak/protocol/normalized-change";
import { afterEach, describe, expect, it } from "vitest";
import type { JobInput } from "../../src/jobs/queue.ts";
import type { ChannelPageCall, SyncJobsOptions } from "../../src/sync/jobs.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { NativeApplyFixture } from "./apply-fixture.ts";

requireLoopbackNetworkGuard();
const [
	{ emailMessage, fixture },
	{ FakeClock, settle },
	{ SYNC_ATTEMPTS, SYNC_CALL_MS, SYNC_END_MS, SYNC_INTERVAL_MS, SyncJobs },
	{ NativeSyncCursors },
	{ NativeSyncEngine },
	{ NativeSyncPages },
	{ JOB_RENEW_MS, JobRunner },
	{ JOB_LEASE_MS },
	{ SchedulerError },
	{ advanceEpochForRestore },
	{ finishBootstrap },
	{ newId },
] = await Promise.all([
	import("./apply-fixture.ts"),
	import("../kernel/fake-clock.ts"),
	import("../../src/sync/jobs.ts"),
	import("../../src/sync/cursors.ts"),
	import("../../src/sync/engine.ts"),
	import("../../src/sync/pages.ts"),
	import("../../src/jobs/runner.ts"),
	import("../../src/jobs/queue.ts"),
	import("../../src/outbox/scheduler-ports.ts"),
	import("../../src/identity/devices.ts"),
	import("../../src/identity/devices-rows.ts"),
	import("../../src/kernel/ids.ts"),
]);

const NOW = 1_700_000_000_000;
const SECOND = 1_000;
const MINUTE = 60_000;
const DAY = 86_400_000;
const SINCE = NOW - 30 * DAY;
const CANARY = "DYTEST-PRIVATE-MAIL";
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

interface Call {
	readonly call: ChannelPageCall;
	readonly signal: AbortSignal;
	open: boolean;
	readonly answer: (raw: unknown) => Promise<void>;
	readonly fail: () => Promise<void>;
}

const page = (cursor: string, changes: readonly NormalizedChange[] = [], more = false) => ({
	kind: "page",
	page: { cursor: `DYTEST-${cursor}`, changes, more },
});
const mail = (n: number, internalDate: number = NOW - DAY) =>
	emailMessage(`DYTEST-message-${n}`, { internalDate });
const mails = (...numbers: number[]) => numbers.map((n) => `DYTEST-message-${n}`);

/** The real store, queue, runner and journal; only the clock and the channel are made up. */
async function harness() {
	const f = await fixture();
	cleanups.push(() => f.cleanup());
	const clock = new FakeClock(NOW, 50_000);
	Object.defineProperties(f.clock, {
		wall: { get: () => clock.wall },
		monotonic: { get: () => clock.mono },
	});
	const switches = { paused: false, open: true, deaf: false };
	const troubles: string[] = [];
	const calls: Call[] = [];
	/** How many pages had been asked for when each draft job ran. */
	const drafts: number[] = [];
	/** Lets everything go on that needs no time. */
	const idle = async (): Promise<void> => {
		await settle(4);
		for (let turns = 0; clock.pending().some(({ dueMono }) => dueMono <= clock.mono); turns++) {
			if (turns > 20) throw new Error("The rounds spin");
			clock.advance(0);
			await settle(4);
		}
	};
	const request = (call: ChannelPageCall, signal: AbortSignal): Promise<never> => {
		const { accountId } = call.account;
		if (calls.some((other) => other.open && other.call.account.accountId === accountId))
			throw new Error("Two pages of one account at a time");
		// Refused while another transaction is open.
		f.store.write(() => undefined);
		const { promise, resolve, reject } = Promise.withResolvers<never>();
		const end = async (settleCall: () => void): Promise<void> => {
			entry.open = false;
			settleCall();
			await idle();
		};
		const entry: Call = {
			call,
			signal,
			open: true,
			answer: (raw) => end(() => resolve(raw as never)),
			fail: () => end(() => reject(new Error(CANARY))),
		};
		signal.addEventListener("abort", () => {
			if (!switches.deaf) void entry.fail();
		});
		calls.push(entry);
		return promise;
	};
	const launch = async (more: Partial<SyncJobsOptions> = {}) => {
		const gate = { state: () => (switches.open ? ("running" as const) : ("paused" as const)) };
		const onError = (code: string): void => void troubles.push(code);
		const { database, accounts, devices, jobs, model } = f;
		const cursors = new NativeSyncCursors(database, model, devices, jobs, accounts, clock);
		const sync = new SyncJobs({
			clock,
			gate,
			database,
			accounts,
			devices,
			jobs,
			cursors,
			engine: new NativeSyncEngine(database, accounts, jobs, cursors, clock),
			pages: new NativeSyncPages(database, model, cursors, jobs),
			channel: { page: request, body: () => Promise.reject(new Error(CANARY)) },
			paused: () => switches.paused,
			wake: () => runner.wake(),
			onError,
			...more,
		});
		const draft = () => {
			drafts.push(calls.length);
			return "done" as const;
		};
		const runner = new JobRunner({
			clock,
			gate,
			database,
			queue: jobs,
			handlers: { sync: sync.handler, draft: { lease: "runner", run: draft } },
			onError,
		});
		const stop = async (): Promise<void> => {
			await sync.stop();
			await runner.stop();
		};
		cleanups.push(async () => {
			const stopping = stop();
			await Promise.all(calls.map(({ fail }) => fail()));
			await stopping;
		});
		runner.start();
		sync.start();
		await idle();
		return { sync, runner, stop };
	};
	/** Leaves everything as it is and opens the store anew, so the old services can't write. */
	const crash = async (): Promise<void> => {
		await f.reopen();
		for (const call of calls) call.open = false;
	};
	/** Stops at the end of every wait, so rounds that spin never get through. */
	const pass = async (ms: number): Promise<void> => {
		const end = clock.mono + ms;
		await idle();
		for (let turns = 0; clock.mono < end; turns++) {
			if (turns > 20 + ms / 500) throw new Error("The rounds spin");
			const next = Math.min(end, ...clock.pending().map(({ dueMono }) => dueMono));
			clock.advance(next - clock.mono);
			await idle();
		}
	};
	const last = (): Call => {
		const call = calls.at(-1);
		if (call === undefined) throw new Error("No page was asked for");
		return call;
	};
	const all = <T>(sql: string): readonly T[] => f.store.read((tx) => tx.all<T>(sql));
	const add = (more: Partial<JobInput> = {}): string => {
		const { id: accountId, userId: ownerId } = f.account;
		const job = {
			id: newId(),
			accountId,
			ownerId,
			kind: "draft",
			refId: newId(),
			...more,
		} as const;
		return f.database.write((scope) => f.jobs.enqueue(scope, job)).id;
	};
	const change = (more: Partial<NativeApplyFixture["account"]>): void => {
		f.account = { ...f.account, ...more };
		const replaced = f.database.write((scope) =>
			f.accounts.replace(scope, f.account, f.generation),
		);
		f.generation = replaced.generation;
	};
	return {
		f,
		clock,
		switches,
		troubles,
		calls,
		drafts,
		launch,
		crash,
		idle,
		pass,
		last,
		all,
		add,
		change,
		requests: () => calls.map(({ call }) => call.request),
		state: (id: string) => f.database.write((scope) => f.jobs.get(scope, id))?.state,
		jobs: () =>
			all<{ state: string; attempts: number }>(
				"SELECT state,attempts FROM main.jobs WHERE kind='sync' ORDER BY seq",
			),
		scans: () =>
			all<{ mode: string; status: string; resyncs: number }>(
				"SELECT request_mode AS mode,status,resync_count AS resyncs FROM main.sync_scans ORDER BY rowid",
			),
		pages: () => all<{ n: number }>("SELECT count(*) AS n FROM main.sync_scan_pages")[0]?.n,
		stored: () =>
			all<{ id: string }>(
				"SELECT provider_id AS id FROM main.content_messages ORDER BY provider_id",
			).map(({ id }) => id),
	};
}
type Harness = Awaited<ReturnType<typeof harness>>;

const restore = ({ f }: Harness): number =>
	f.store.write((tx) => advanceEpochForRestore(f.devices, tx));

describe("the rounds", () => {
	it("store a scan at the start, every minute and when woken", async () => {
		const h = await harness();
		const { sync } = await h.launch();
		expect(h.last().call).toEqual({
			account: h.f.ref(),
			request: { mode: "initial", since: SINCE },
		});
		await h.last().answer(page("c1", [mail(1)]));
		expect(h.stored()).toEqual(mails(1));
		await h.pass(SYNC_INTERVAL_MS - 1);
		expect(h.calls).toHaveLength(1);
		await h.pass(1);
		expect(h.last().call.request).toEqual({ mode: "delta", cursor: "DYTEST-c1" });
		// Without news a provider may give the same cursor back.
		await h.last().answer(page("c1"));
		sync.wake();
		await h.idle();
		expect(h.calls).toHaveLength(3);
		expect(h.scans()).toEqual([
			{ mode: "initial", status: "waiting", resyncs: 0 },
			{ mode: "delta", status: "waiting", resyncs: 0 },
			{ mode: "delta", status: "active", resyncs: 0 },
		]);
		expect(h.troubles).toEqual([]);
	});

	it("start nothing while the owner has paused syncing", async () => {
		const h = await harness();
		h.switches.paused = true;
		const { sync } = await h.launch();
		await h.pass(2 * MINUTE);
		expect(h.jobs()).toEqual([]);
		h.switches.paused = false;
		sync.wake();
		await h.idle();
		h.switches.paused = true;
		// The page that is on its way still counts, but the next one isn't asked for.
		await h.last().answer(page("c1", [mail(1)], true));
		sync.wake();
		await h.pass(10 * MINUTE);
		expect(h.stored()).toEqual(mails(1));
		expect(h.calls).toHaveLength(1);
		expect(h.jobs().at(-1)).toEqual({ state: "PENDING", attempts: 0 });
		h.switches.paused = false;
		await h.pass(5 * MINUTE);
		expect(h.last().call.request).toEqual({
			mode: "initial",
			since: SINCE + 2 * MINUTE,
			cursor: "DYTEST-c1",
		});
	});

	it("start nothing when the pause switch can't be read, behind a closed gate or without an owner", async () => {
		const h = await harness();
		const broken = await h.launch({
			paused: () => {
				throw new Error(CANARY);
			},
		});
		await h.pass(3 * MINUTE);
		expect(h.troubles).toEqual(["SYNC_STORE"]);
		await broken.stop();
		const odd = await h.launch({ paused: (() => undefined) as never });
		await h.pass(MINUTE);
		await odd.stop();
		h.switches.open = false;
		const { sync } = await h.launch();
		await h.pass(MINUTE);
		const epoch = restore(h);
		const orphan = h.add({ kind: "sync" });
		h.switches.open = true;
		await h.pass(2 * MINUTE);
		expect([h.calls.length, h.scans().length, h.state(orphan)]).toEqual([0, 0, "PENDING"]);
		h.f.store.write((tx) => finishBootstrap(h.f.store, tx, epoch));
		sync.wake();
		await h.idle();
		expect(h.calls).toHaveLength(1);
		expect(h.troubles).toEqual(["SYNC_STORE"]);
	});

	it("tell once about an account without a scan and go on with the others", async () => {
		const h = await harness();
		const early = h.f.email({ createdAt: NOW + 5 * MINUTE });
		h.f.database.write((scope) => h.f.accounts.create(scope, early));
		await h.launch();
		expect(h.calls.map(({ call }) => call.account.accountId)).toEqual([h.f.account.id]);
		await h.last().answer(page("c1"));
		await h.pass(4 * MINUTE + 1);
		expect(h.troubles).toEqual(["SYNC_STORE"]);
		expect(h.calls.length).toBeGreaterThan(1);
		await h.pass(MINUTE);
		expect(h.calls.filter(({ call }) => call.account.accountId === early.id)).toHaveLength(1);
		expect(h.troubles).toEqual(["SYNC_STORE"]);
	});

	it("refuse a damaged configuration and a second start", async () => {
		const h = await harness();
		const other = await harness();
		for (const more of [
			{ channel: { body: () => undefined } },
			{ channel: new Proxy({ page: () => undefined }, {}) },
			{ paused: false },
			{ wake: undefined },
			{ onError: CANARY },
			{ jobs: other.f.jobs },
			{ extra: true },
		])
			await expect(h.launch(more as never)).rejects.toThrow(new SchedulerError("SCHEDULER_CONFIG"));
		const { sync } = await h.launch();
		expect(() => sync.start()).toThrow(new SchedulerError("SCHEDULER_STATE"));
	});
});

describe("a scan's pages", () => {
	it("come one at a time for an account, and side by side for two", async () => {
		const h = await harness();
		const other = h.f.email();
		h.f.database.write((scope) => h.f.accounts.create(scope, other));
		const { sync } = await h.launch();
		const [first, second] = h.calls;
		const accounts = h.calls.map(({ call }) => call.account.accountId);
		expect(new Set(accounts)).toEqual(new Set([other.id, h.f.account.id]));
		sync.wake();
		await h.pass(100 * SECOND);
		expect(h.calls).toHaveLength(2);
		await first?.answer(page("c1", [], true));
		expect(h.calls).toHaveLength(3);
		expect(h.last().call).toEqual({
			account: first?.call.account,
			request: { mode: "initial", since: SINCE, cursor: "DYTEST-c1" },
		});
		expect(second?.signal.aborted).toBe(false);
		await h.last().answer(page("c2"));
		expect(h.scans().map(({ status }) => status)).toEqual(["waiting", "active"]);
	});

	it("are asked for again after a stop and applied once", async () => {
		const h = await harness();
		const { stop } = await h.launch();
		await h.last().answer(page("c1", [mail(1)], true));
		const cut = h.last();
		await stop();
		expect(cut.signal.aborted).toBe(true);
		// A page cut off by a stop doesn't cost an attempt.
		expect(h.jobs()).toEqual([
			{ state: "SUCCEEDED", attempts: 1 },
			{ state: "PENDING", attempts: 0 },
		]);
		await h.crash();
		await h.launch();
		expect(h.calls).toHaveLength(3);
		expect(h.last().call.request).toEqual(cut.call.request);
		await h.last().answer(page("c2", [mail(2)]));
		expect([h.stored(), h.pages()]).toEqual([mails(1, 2), 2]);
		expect(h.scans()).toEqual([{ mode: "initial", status: "waiting", resyncs: 0 }]);
	});

	it("are taken back after a crash once the lease has ended", async () => {
		const h = await harness();
		await h.launch();
		await h.last().answer(page("c1", [mail(1)], true));
		const lost = h.last();
		await h.crash();
		await h.launch();
		await lost.answer(page("c2", [mail(2)]));
		await h.pass(JOB_LEASE_MS - 1);
		expect([h.stored(), h.calls.length]).toEqual([mails(1), 2]);
		await h.pass(1);
		expect(h.last().call.request).toEqual(lost.call.request);
		expect(h.jobs().at(-1)).toEqual({ state: "RUNNING", attempts: 2 });
		await h.last().answer(page("c2", [mail(2)]));
		expect([h.stored(), h.pages()]).toEqual([mails(1, 2), 2]);
	});

	it("start over in a new scan when the last attempt's lease has ended", async () => {
		const h = await harness();
		await h.launch();
		h.f.store.write((tx) => tx.run("UPDATE main.jobs SET attempts=max_attempts"));
		await h.crash();
		await h.launch();
		await h.pass(JOB_LEASE_MS + MINUTE);
		expect(h.scans().map(({ status }) => status)).toEqual(["failed", "active"]);
		expect(h.calls).toHaveLength(2);
	});

	it("are asked for again when the computer slept through a lease", async () => {
		const h = await harness();
		const { sync } = await h.launch();
		h.clock.advance(60 * MINUTE);
		await h.idle();
		expect(h.calls[0]?.signal.aborted).toBe(true);
		await h.pass(SECOND);
		expect(h.calls).toHaveLength(2);
		expect(h.jobs()).toEqual([{ state: "RUNNING", attempts: 2 }]);
		// The answer can also be there before any timer has noticed the time that passed.
		h.clock.wall += 60 * MINUTE;
		h.clock.mono += 60 * MINUTE;
		await h.last().answer(page("c1", [mail(1)]));
		await h.pass(SECOND);
		expect([h.stored(), h.calls.length]).toEqual([[], 3]);
		expect(h.jobs()).toEqual([{ state: "RUNNING", attempts: 3 }]);
		expect([sync.failure(h.f.account.id), h.troubles]).toEqual([null, []]);
	});

	it("leave a waiting draft job its turn", async () => {
		const h = await harness();
		await h.launch();
		h.add({ kind: "draft" });
		await h.pass(SECOND);
		expect(h.drafts).toEqual([]);
		await h.last().answer(page("c1", [], true));
		expect(h.drafts).toEqual([1]);
		expect(h.calls).toHaveLength(2);
	});

	it("bring no message from before the time the scan reaches back to", async () => {
		const h = await harness();
		await h.launch();
		await h.last().answer(page("c1", [mail(1, SINCE - 1), mail(2, SINCE)]));
		expect(h.stored()).toEqual(mails(2));
		await h.pass(MINUTE);
		// A delta names no time, but its scan has one.
		await h.last().answer(page("c2", [mail(3, SINCE + MINUTE - 1), mail(4, SINCE + MINUTE)]));
		expect(h.stored()).toEqual(mails(2, 4));
	});

	it("may take two minutes, and keep their lease until then", async () => {
		const h = await harness();
		await h.launch();
		await h.pass(SYNC_CALL_MS - 1);
		await h.last().answer(page("c1", [mail(1)], true));
		expect(h.stored()).toEqual(mails(1));
		const slow = h.last();
		await h.pass(SYNC_CALL_MS - 1);
		expect(slow.signal.aborted).toBe(false);
		await h.pass(1);
		expect(slow.signal.aborted).toBe(true);
		expect(h.jobs().at(-1)).toEqual({ state: "PENDING", attempts: 1 });
		await h.pass(15 * SECOND);
		expect(h.calls).toHaveLength(3);
		expect(h.last().call.request).toEqual(slow.call.request);
	});

	it("wait for a call that ignores its signal, but its handler and a stop don't for long", async () => {
		const h = await harness();
		h.switches.deaf = true;
		const { runner, stop } = await h.launch();
		await h.pass(SYNC_CALL_MS + SYNC_END_MS - 1);
		expect(h.last().signal.aborted).toBe(true);
		expect(runner.status().handlers).toBe(1);
		await h.pass(1);
		expect(runner.status().handlers).toBe(0);
		await h.pass(10 * MINUTE);
		expect(h.calls).toHaveLength(1);
		await h.last().answer(page("c1", [mail(1)]));
		await h.pass(5 * MINUTE);
		expect([h.stored(), h.calls.length]).toEqual([[], 2]);
		let stopped = false;
		const stopping = stop().then(() => {
			stopped = true;
		});
		await h.pass(SYNC_END_MS - 1);
		expect(stopped).toBe(false);
		await h.pass(1);
		await stopping;
		expect(h.jobs()).toEqual([{ state: "PENDING", attempts: 1 }]);
	});
});

describe("faults", () => {
	it("get exactly one resync for an expired cursor", async () => {
		const h = await harness();
		const { sync } = await h.launch();
		await h.last().answer(page("c1"));
		await h.pass(MINUTE);
		await h.last().answer({ kind: "expired" });
		expect(h.last().call.request).toEqual({ mode: "resync", since: SINCE + MINUTE });
		await h.last().answer(page("c1", [mail(1)]));
		expect(h.scans().at(-1)).toEqual({ mode: "resync", status: "waiting", resyncs: 1 });
		await h.pass(MINUTE);
		await h.last().answer({ kind: "expired" });
		await h.last().answer({ kind: "expired" });
		expect(h.calls).toHaveLength(5);
		expect(h.scans().at(-1)).toEqual({ mode: "resync", status: "failed", resyncs: 1 });
		expect(sync.failure(h.f.account.id)).toBe("SYNC_CURSOR");
		expect(h.stored()).toEqual(mails(1));
	});

	it("wait as long as the provider asks, within a fixed number of attempts", async () => {
		const h = await harness();
		const { sync } = await h.launch();
		for (let attempt = 1; attempt < SYNC_ATTEMPTS; attempt++) {
			await h.last().answer({ kind: "temporary", retryAfterMs: 45 * SECOND });
			sync.wake();
			await h.pass(45 * SECOND - 1);
			expect(h.calls).toHaveLength(attempt);
			await h.pass(1);
			expect(h.calls).toHaveLength(attempt + 1);
		}
		expect(sync.failure(h.f.account.id)).toBeNull();
		await h.last().answer({ kind: "temporary", retryAfterMs: 10 * MINUTE });
		expect(h.scans()).toEqual([{ mode: "initial", status: "failed", resyncs: 0 }]);
		expect(h.jobs()).toEqual([{ state: "FAILED", attempts: SYNC_ATTEMPTS }]);
		expect(sync.failure(h.f.account.id)).toBe("SYNC_LIMITED");
		// Neither a request nor a changed account may ask the provider earlier.
		h.change({ alias: "dytest-renamed" });
		await h.pass(10 * MINUTE - 1);
		sync.wake();
		await h.idle();
		expect(h.calls).toHaveLength(SYNC_ATTEMPTS);
		await h.pass(1);
		sync.wake();
		await h.idle();
		expect(h.calls).toHaveLength(SYNC_ATTEMPTS + 1);
		await h.last().answer(page("c1"));
		expect(sync.failure(h.f.account.id)).toBeNull();
	});

	it("wait longer each time when the provider names no time", async () => {
		const h = await harness();
		const { sync } = await h.launch();
		for (const seconds of [15, 30, 60, 120]) {
			const { length } = h.calls;
			// A call that throws is a temporary fault.
			await h.last().fail();
			await h.pass(seconds * SECOND - 1);
			expect(h.calls).toHaveLength(length);
			await h.pass(1);
			expect(h.calls).toHaveLength(length + 1);
		}
		await h.last().answer({ kind: "temporary", retryAfterMs: null });
		expect(sync.failure(h.f.account.id)).toBe("SYNC_UNREACHABLE");
		expect(h.scans().map(({ status }) => status)).toEqual(["failed"]);
	});

	it.each([
		["credential", "SYNC_CREDENTIAL"],
		["plugin", "SYNC_PLUGIN"],
	])("end the scan at once when the %s fails for good", async (reason, code) => {
		const h = await harness();
		const { sync } = await h.launch();
		await h.last().answer({ kind: "permanent", reason });
		expect(h.scans()).toEqual([{ mode: "initial", status: "failed", resyncs: 0 }]);
		expect(h.jobs()).toEqual([{ state: "CANCELLED", attempts: 1 }]);
		expect(sync.failure(h.f.account.id)).toBe(code);
		sync.wake();
		await h.idle();
		expect(h.calls).toHaveLength(2);
	});

	it("give the account a longer rest each time, until it changes", async () => {
		const h = await harness();
		await h.launch();
		const minutes: number[] = [];
		for (let scan = 0; scan < 7; scan++) {
			const { length } = h.calls;
			minutes.push((h.clock.wall - NOW) / MINUTE);
			await h.last().answer({ kind: "permanent", reason: "plugin" });
			for (let n = 0; n < 20 && h.calls.length === length; n++) await h.pass(MINUTE);
		}
		expect(minutes).toEqual([0, 1, 3, 7, 15, 30, 45]);
		await h.last().answer({ kind: "permanent", reason: "plugin" });
		const { length } = h.calls;
		h.change({ alias: "dytest-renamed" });
		await h.pass(MINUTE);
		expect(h.calls).toHaveLength(length + 1);
	});

	it("in an answer that isn't plain and valid end the scan without a word of its content", async () => {
		const h = await harness();
		const { sync } = await h.launch();
		let reads = 0;
		const read = (): never => {
			reads++;
			throw new Error(CANARY);
		};
		const spy = <T extends object>(target: T): T =>
			new Proxy(target, {
				// Settling a promise looks for this name in every answer.
				get: (_target, name) => (name === "then" ? undefined : read()),
				ownKeys: read,
				getOwnPropertyDescriptor: read,
			});
		const good = page("c1", [mail(1)]);
		const answers: unknown[] = [
			undefined,
			CANARY,
			[good],
			{ kind: CANARY },
			{ kind: "page" },
			{ ...good, subject: CANARY },
			{ kind: "page", page: { ...good.page, more: CANARY } },
			{ kind: "page", page: { ...good.page, changes: [{ ...mail(1), subject: CANARY }] } },
			{ kind: "page", page: { ...good.page, cursor: "" } },
			Object.defineProperty({ kind: "page" }, "page", { get: read, enumerable: true }),
			spy(good),
			{ kind: "page", page: spy(good.page) },
			{ kind: "expired", reason: CANARY },
			{ kind: "temporary" },
			{ kind: "temporary", retryAfterMs: -1 },
			{ kind: "permanent", reason: CANARY },
		];
		for (const [index, answer] of answers.entries()) {
			await h.last().answer(answer);
			expect([index, sync.failure(h.f.account.id)]).toEqual([index, "SYNC_PAGE"]);
			sync.wake();
			await h.idle();
		}
		expect(h.calls).toHaveLength(answers.length + 1);
		expect([reads, h.stored(), h.troubles]).toEqual([0, [], []]);
		const written = ["jobs", "sync_scans", "events", "content_pages"].map((table) =>
			h.all(`SELECT * FROM main.${table}`),
		);
		expect(JSON.stringify(written)).not.toContain(CANARY);
	});

	it("in the order of the pages undo that page only", async () => {
		const h = await harness();
		const { sync } = await h.launch();
		await h.last().answer(page("c1", [mail(1)], true));
		await h.last().answer(page("c1", [mail(2)], true));
		expect([h.stored(), h.pages()]).toEqual([mails(1), 1]);
		expect(h.scans()).toEqual([{ mode: "initial", status: "failed", resyncs: 0 }]);
		expect(sync.failure(h.f.account.id)).toBe("SYNC_PAGE");
	});
});

describe("a job without its account, scan or message", () => {
	const changes: readonly (readonly [string, (h: Harness) => void, number])[] = [
		["the mode changes", (h) => h.change({ mode: "read_only" }), 2],
		["the account is disconnected", (h) => h.change({ status: "disconnecting" }), 1],
		[
			"the owner's epoch changes",
			(h) => {
				const epoch = restore(h);
				h.f.store.write((tx) => finishBootstrap(h.f.store, tx, epoch));
			},
			2,
		],
	];

	it.each(changes)("is cancelled during its call when %s", async (_name, change, calls) => {
		const h = await harness();
		await h.launch();
		const { signal } = h.last();
		change(h);
		await h.pass(JOB_RENEW_MS);
		expect(signal.aborted).toBe(true);
		expect(h.jobs()).toEqual([{ state: "CANCELLED", attempts: 1 }]);
		await h.pass(MINUTE);
		expect(h.calls).toHaveLength(calls);
		expect(h.troubles).toEqual([]);
	});

	it.each(changes)(
		"gets no page stored when %s before the answer",
		async (_name, change, calls) => {
			const h = await harness();
			await h.launch();
			const { account } = h.last().call;
			change(h);
			await h.last().answer(page("c1", [mail(1)]));
			expect([h.stored(), h.pages()]).toEqual([[], 0]);
			expect(h.jobs()).toEqual([{ state: "CANCELLED", attempts: 1 }]);
			await h.pass(MINUTE);
			expect(h.calls).toHaveLength(calls);
			if (calls === 1) return;
			expect(h.last().call.account).not.toEqual(account);
			expect(h.scans().map(({ status }) => status)).toEqual(["cancelled", "active"]);
		},
	);

	it("is cancelled when it comes up, but the jobs of a message and of a chat are left alone", async () => {
		const h = await harness();
		const { runner } = await h.launch();
		await h.last().answer(page("c1", [mail(1)]));
		const [message] = h.all<{ id: string }>("SELECT id FROM main.content_messages");
		if (message === undefined) throw new Error("No message was stored");
		const { address: _address, ...common } = h.f.email();
		const chat = {
			...common,
			channel: "chat" as const,
			teamId: "DYTEST-team",
			selfUserId: "DYTEST-user",
		};
		h.f.database.write((scope) => h.f.accounts.create(scope, chat));
		const others = [
			h.add({ kind: "sync", refId: message.id }),
			h.add({ kind: "sync", accountId: chat.id }),
		];
		const orphans = [
			h.add({ kind: "sync" }),
			h.add({ kind: "sync", refId: message.id, accountId: newId() }),
			h.add({ kind: "sync", refId: message.id, ownerId: newId() }),
		];
		runner.wake();
		await h.pass(SECOND);
		expect(orphans.map(h.state)).toEqual(["CANCELLED", "CANCELLED", "CANCELLED"]);
		expect(others.map(h.state)).toEqual(["PENDING", "PENDING"]);
		await h.pass(MINUTE);
		expect(h.calls).toHaveLength(2);
		expect(h.troubles).toEqual([]);
	});
});
