import { afterEach, describe, expect, it } from "vitest";
import type { ChannelPageAnswer, ChannelPageCall } from "../../src/sync/jobs.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const [
	{ createLifecycleJobRunner },
	{ HubSessionError, nativeMailServices },
	{ createHubLifecycle },
	{ createLifecycleSyncJobs },
	{ SchedulerError },
	{ FakeClock, settle },
	{ emailMessage },
	{ mailHub },
] = await Promise.all([
	import("../../src/lifecycle/job-runner.ts"),
	import("../../src/lifecycle/session.ts"),
	import("../../src/lifecycle/state.ts"),
	import("../../src/lifecycle/sync-jobs.ts"),
	import("../../src/outbox/scheduler-ports.ts"),
	import("../kernel/fake-clock.ts"),
	import("../sync/apply-fixture.ts"),
	import("./mail-services-fixture.ts"),
]);

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/** A real hub with one mailbox, whose session is open but whose lifecycle is still locked. */
async function harness() {
	const hub = await mailHub();
	cleanups.push(() => hub.remove());
	const account = hub.mailbox();
	await hub.session.close();
	const clock = new FakeClock(hub.time.wall, 1_000);
	const session = await hub.open({ clock });
	hub.session = session;
	const lifecycle = createHubLifecycle({ clock });
	cleanups.push(() => lifecycle.stop("shutdown"));
	const mail = nativeMailServices(session);
	const calls: ChannelPageCall[] = [];
	const ended: boolean[] = [];
	/** Gives one page and lets the next call wait for its signal. */
	const page = (call: ChannelPageCall, signal: AbortSignal): Promise<ChannelPageAnswer> => {
		const changes = [emailMessage("DYTEST-message-1", { internalDate: clock.wall })];
		if (calls.push(call) === 1)
			return Promise.resolve({
				kind: "page",
				page: { cursor: "DYTEST-c1", changes, more: true },
			});
		const { promise, reject } = Promise.withResolvers<ChannelPageAnswer>();
		signal.addEventListener("abort", () => {
			// The database is still there: the session waits for the end of the call.
			ended.push(session.store.read(() => true));
			reject(new Error("DYTEST-PRIVATE-MAIL"));
		});
		return promise;
	};
	const options = {
		lifecycle,
		session,
		clock,
		channel: { page, body: () => Promise.reject(new Error("DYTEST-PRIVATE-MAIL")) },
		paused: () => false,
		wake: () => runner.wake(),
	};
	const sync = createLifecycleSyncJobs(options);
	const runner = createLifecycleJobRunner({
		lifecycle,
		clock,
		database: mail.database,
		queue: mail.jobs,
		handlers: { sync: sync.handler },
	});
	const idle = async (): Promise<void> => {
		await settle(6);
		clock.advance(0);
		await settle(6);
	};
	return { hub, account, clock, session, lifecycle, mail, calls, ended, options, sync, idle };
}

describe("lifecycle-owned mail sync", () => {
	it("works on the session's own services and ends its call before the session closes", async () => {
		const h = await harness();
		await h.lifecycle.unlock(() => Promise.resolve(h.session));
		h.sync.wake();
		await h.idle();
		expect(h.calls.map(({ account }) => account)).toEqual([h.account, h.account]);
		const stored = h.mail.database.write((scope) => h.mail.metadata.messages(scope, h.account));
		expect(stored).toMatchObject([{ providerId: "DYTEST-message-1" }]);
		expect(await h.lifecycle.stop("shutdown")).toMatchObject({ failures: 0 });
		expect(h.ended).toEqual([true]);
		const lifecycle = createHubLifecycle({ clock: h.clock });
		expect(() => createLifecycleSyncJobs({ ...h.options, lifecycle })).toThrow(
			new HubSessionError("SESSION_UNAVAILABLE"),
		);
		// The page that the stop cut off keeps all its attempts for the next start.
		await h.hub.reopen();
		const jobs = h.hub.session.store.read((sql) =>
			sql.all("SELECT state,attempts FROM main.jobs ORDER BY seq"),
		);
		expect(jobs).toEqual([
			{ state: "SUCCEEDED", attempts: 1 },
			{ state: "PENDING", attempts: 0 },
		]);
	});

	it("starts nothing while the hub isn't ready, and is bound to it only once", async () => {
		const h = await harness();
		h.sync.wake();
		await h.idle();
		expect(h.calls).toEqual([]);
		expect(createLifecycleSyncJobs(h.options)).toBe(h.sync);
		expect(() => createLifecycleSyncJobs({ ...h.options, paused: () => false })).toThrow(
			new SchedulerError("SCHEDULER_STATE"),
		);
		await h.lifecycle.unlock(() => Promise.resolve(h.session));
		const maintenance = await h.lifecycle.enterMaintenance();
		h.sync.wake();
		await h.idle();
		expect(h.calls).toEqual([]);
		maintenance.release();
		h.sync.wake();
		await h.idle();
		expect(h.calls).toHaveLength(2);
	});
});
