import type { SyncPage } from "@draftyak/protocol/channel-v1";
import type { EmailMessageChange } from "@draftyak/protocol/normalized-change";
import type { JobInput, JobState } from "../../src/jobs/queue.ts";
import type { ChannelPageCall, SyncJobsOptions } from "../../src/sync/jobs.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { NativeApplyFixture } from "./apply-fixture.ts";

requireLoopbackNetworkGuard();
const [
	{ emailMessage, fixture },
	{ FakeClock, settle },
	{ SyncJobs },
	{ NativeSyncCursors },
	{ NativeSyncEngine },
	{ NativeSyncPages },
	{ JobRunner },
	{ advanceEpochForRestore },
	{ newId },
] = await Promise.all([
	import("./apply-fixture.ts"),
	import("../kernel/fake-clock.ts"),
	import("../../src/sync/jobs.ts"),
	import("../../src/sync/cursors.ts"),
	import("../../src/sync/engine.ts"),
	import("../../src/sync/pages.ts"),
	import("../../src/jobs/runner.ts"),
	import("../../src/identity/devices.ts"),
	import("../../src/kernel/ids.ts"),
]);

export const NOW = 1_700_000_000_000;
export const SECOND = 1_000;
export const MINUTE = 60_000;
export const DAY = 86_400_000;
export const SINCE: number = NOW - 30 * DAY;
export const CANARY = "DYTEST-PRIVATE-MAIL";
const cleanups: (() => unknown)[] = [];

export async function cleanup(): Promise<void> {
	for (const step of cleanups.splice(0).toReversed()) await step();
}

interface Call {
	readonly call: ChannelPageCall;
	readonly signal: AbortSignal;
	open: boolean;
	readonly answer: (raw: unknown) => Promise<void>;
	readonly fail: () => Promise<void>;
}

/** The real store, queue, runner and journal; only the clock and the channel are made up. */
export interface Harness {
	readonly f: NativeApplyFixture;
	readonly clock: import("../kernel/fake-clock.ts").FakeClock;
	readonly switches: { paused: boolean; open: boolean; deaf: boolean };
	readonly troubles: string[];
	readonly calls: Call[];
	/** How many pages had been asked for when each draft job ran. */
	readonly drafts: number[];
	readonly launch: (more?: Partial<SyncJobsOptions>) => Promise<{
		readonly sync: import("../../src/sync/jobs.ts").SyncJobs;
		readonly runner: import("../../src/jobs/runner.ts").JobRunner;
		readonly stop: () => Promise<void>;
	}>;
	/** Leaves everything as it is and opens the store anew, so the old services can't write. */
	readonly crash: () => Promise<void>;
	/** Lets everything go on that needs no time. */
	readonly idle: () => Promise<void>;
	/** Stops at the end of every wait, so rounds that spin never get through. */
	readonly pass: (ms: number) => Promise<void>;
	readonly last: () => Call;
	readonly all: <T>(sql: string) => readonly T[];
	readonly add: (more?: Partial<JobInput>) => string;
	readonly change: (more: Partial<NativeApplyFixture["account"]>) => void;
	readonly state: (id: string) => JobState | undefined;
	readonly jobs: () => readonly { state: string; attempts: number }[];
	readonly scans: () => readonly { mode: string; status: string; resyncs: number }[];
	readonly pages: () => number | undefined;
	readonly stored: () => readonly string[];
}

export function page(
	cursor: string,
	changes: SyncPage["changes"] = [],
	more = false,
): { readonly kind: "page"; readonly page: SyncPage } {
	return { kind: "page", page: { cursor: `DYTEST-${cursor}`, changes, more } };
}
export function mail(n: number, internalDate: number = NOW - DAY): EmailMessageChange {
	return emailMessage(`DYTEST-message-${n}`, { internalDate });
}
export function mails(...numbers: number[]): string[] {
	return numbers.map((n) => `DYTEST-message-${n}`);
}

export async function harness(): Promise<Harness> {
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
	const drafts: number[] = [];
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
	const crash = async (): Promise<void> => {
		await f.reopen();
		for (const call of calls) call.open = false;
	};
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

export function restore({ f }: Harness): number {
	return f.store.write((tx) => advanceEpochForRestore(f.devices, tx));
}
