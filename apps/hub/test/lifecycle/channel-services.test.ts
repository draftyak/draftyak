import type { SyncPage } from "@draftyak/protocol/channel-v1";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CredentialRefresh, CredentialValue } from "../../src/credentials/vault.ts";
import type { Job, JobInput, JobKind } from "../../src/jobs/queue.ts";
import type { JobAnswer, JobHandlers, JobReference } from "../../src/jobs/runner.ts";
import type {
	ChannelService,
	ChannelServiceParts,
	ChannelServicesFault,
	ChannelServicesOptions,
} from "../../src/lifecycle/channel-services.ts";
import type { HubSession, HubSessionOptions } from "../../src/lifecycle/session.ts";
import type { ChannelPageAnswer, ChannelPort } from "../../src/sync/jobs.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const [
	{ CredentialVault },
	{ newId },
	{ MasterKey },
	{ ChannelServicesError, createChannelServices },
	{ nativeApprovals, nativeMailServices },
	{ createHubLifecycle, HUB_DRAIN_MS },
	{ FakeClock, settle },
	{ emailMessage },
	{ MAIL_KEY, mailHub },
	{ RETRY_PAUSE_MS },
	{ HubStore },
] = await Promise.all([
	import("../../src/credentials/vault.ts"),
	import("../../src/kernel/ids.ts"),
	import("../../src/kernel/master-key.ts"),
	import("../../src/lifecycle/channel-services.ts"),
	import("../../src/lifecycle/session.ts"),
	import("../../src/lifecycle/state.ts"),
	import("../kernel/fake-clock.ts"),
	import("../sync/apply-fixture.ts"),
	import("./mail-services-fixture.ts"),
	import("../../src/plugins/activation/runtime.ts"),
	import("../../src/store/store.ts"),
]);

const CANARY = "DYTEST-PRIVATE-CHANNEL";
const GMAIL_PLUGIN = {
	id: "channel-gmail",
	package: {
		name: "@draftyak/channel-gmail",
		version: "1.0.0",
		integrity: `sha512-${Buffer.alloc(64).toString("base64")}`,
		entry: "index.mjs",
	},
} as const;
const MINUTE = 60_000;
const name = (n: number): string => `DYTEST-message-${n}`;
const names = (...numbers: number[]): string[] => numbers.map(name);
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
	vi.restoreAllMocks();
});

type Answer<T> = (signal: AbortSignal) => T | Promise<T>;
/** A channel whose pages the test hands out. After them every page is empty. */
function fakePort() {
	const pages: Answer<Partial<SyncPage>>[] = [];
	const calls: string[] = [];
	let cursors = 0;
	const port: ChannelPort = {
		async page(_call, signal): Promise<ChannelPageAnswer> {
			calls.push("page");
			const page = { cursor: `DYTEST-c${++cursors}`, changes: [], more: false };
			return { kind: "page", page: { ...page, ...(await pages.shift()?.(signal)) } };
		},
		async body() {
			calls.push("body");
			return { kind: "gone" };
		},
	};
	return { port, pages, calls };
}
/** A service that only counts how often it is woken and stopped. */
function fakeService(more: Partial<ChannelService> = {}) {
	const wake = vi.fn<(accountId?: string) => void>();
	const stop = vi.fn<() => void | Promise<void>>();
	const service: ChannelService = { wake, stop, ...more };
	return { wake, stop, service, create: vi.fn((_parts: ChannelServiceParts) => service) };
}
/** A call that the test ends, however often it is told to end. */
function deaf<T>() {
	const { promise, resolve } = Promise.withResolvers<T>();
	const signals: AbortSignal[] = [];
	const answer = (signal: AbortSignal): Promise<T> => {
		signals.push(signal);
		return promise;
	};
	return { answer, end: resolve, signals };
}

/** A real hub with one mailbox. Only the clock and the channels are made up. */
async function harness() {
	const hub = await mailHub();
	cleanups.push(() => hub.remove());
	const account = hub.mailbox();
	await hub.session.close();
	const clock = new FakeClock(hub.time.wall, 1_000);
	const troubles: ChannelServicesFault[] = [];
	const mail = (n: number) => emailMessage(name(n), { internalDate: clock.wall - n * 1_000 });
	/** Lets everything go on that needs no time. */
	const idle = async (): Promise<void> => {
		for (let quiet = 0; quiet < 3; ) {
			await settle(6);
			const due = clock.pending().some(({ dueMono }) => dueMono <= clock.mono);
			if (due) clock.advance(0);
			quiet = due ? 0 : quiet + 1;
		}
	};
	/** In steps that also reach a wait which is only armed after the last one. */
	const pass = async (ms: number): Promise<void> => {
		const end = clock.mono + ms;
		await idle();
		while (clock.mono < end) {
			clock.advance(Math.min(5_000, end - clock.mono));
			await idle();
		}
	};
	const until = async (check: () => void): Promise<void> => {
		await vi.waitFor(
			async () => {
				await idle();
				check();
			},
			{ timeout: 15_000 },
		);
	};
	const all = <T>(sql: string): readonly T[] => hub.session.store.read((db) => db.all<T>(sql));
	const count = (from: string): number =>
		all<{ n: number }>(`SELECT count(*) AS n FROM main.${from}`)[0]?.n ?? -1;
	const add = (kind: JobKind, more: Partial<JobInput> = {}): string => {
		const { database, jobs } = nativeMailServices(hub.session);
		const { accountId } = account;
		const job = { id: newId(), accountId, ownerId: hub.ownerId, kind, refId: newId(), ...more };
		return database.write((scope) => jobs.enqueue(scope, job)).id;
	};
	const job = (id: string): Job => {
		const { database, jobs } = nativeMailServices(hub.session);
		return database.write((scope) => jobs.get(scope, id)) ?? expect.unreachable();
	};
	const retire = (accountId: string): void => {
		const { database, accounts } = nativeMailServices(hub.session);
		database.write((scope) => {
			const { account, generation } =
				accounts.get(scope, hub.ownerId, accountId) ?? expect.unreachable();
			accounts.replace(scope, { ...account, status: "disconnecting" }, generation);
			accounts.retire(scope, hub.ownerId, accountId, generation + 1);
		});
	};
	/** Handlers that note who got which job, and end it. One that claims for itself cancels it. */
	const noting = (lease: "runner" | "handler") => {
		const got: [who: string, jobId: string][] = [];
		const by = (who: string) => {
			const run = ({ id }: JobReference): JobAnswer => {
				got.push([who, id]);
				const { database, jobs } = nativeMailServices(hub.session);
				if (lease === "handler") database.write((scope) => jobs.cancel(scope, id));
				return "done";
			};
			return { lease, run } as NonNullable<JobHandlers[JobKind]>;
		};
		return { got, by };
	};
	const pause = (paused: boolean): void => {
		hub.session.store.write((db) =>
			db.run("UPDATE main.native_runtime_settings SET sync_paused=? WHERE singleton=1", [
				Number(paused),
			]),
		);
	};
	const launch = async (
		options: Partial<ChannelServicesOptions> = {},
		locked = false,
		more: Pick<HubSessionOptions, "bundles" | "log"> = {},
	) => {
		const masterKey = new MasterKey(Buffer.alloc(32, MAIL_KEY));
		const session = await hub.open({ clock, masterKey, ...more });
		hub.session = session;
		const lifecycle = createHubLifecycle({ clock });
		cleanups.push(() => lifecycle.stop("shutdown"));
		const unlock = () => lifecycle.unlock(() => Promise.resolve(session));
		if (!locked) await unlock();
		const shared: ChannelServicesOptions = {
			session,
			masterKey,
			lifecycle,
			clock,
			onError: (code) => troubles.push(code),
			...options,
		};
		const start = (more: Partial<ChannelServicesOptions> = {}) =>
			createChannelServices({ ...shared, ...more });
		return { session, lifecycle, unlock, start };
	};
	return {
		hub,
		account,
		clock,
		troubles,
		mail,
		idle,
		pass,
		until,
		launch,
		add,
		job,
		retire,
		noting,
		pause,
		count,
		mails: () =>
			all<{ id: string }>(
				"SELECT provider_id AS id FROM main.content_messages ORDER BY provider_id",
			).map(({ id }) => id),
		/** Rows that the hub's own connection has changed since it was opened. */
		changes: () => all<{ n: number }>("SELECT total_changes() AS n")[0]?.n,
	};
}

describe("a channel's service", () => {
	it("syncs on the hub's own jobs, and stores each page", async () => {
		const h = await harness();
		const email = fakePort();
		email.pages.push(() => ({ changes: [h.mail(1), h.mail(2)] }));
		const { start } = await h.launch();
		start({ channels: { email: ({ syncMail }) => syncMail(email.port) } });
		await h.until(() => expect(h.mails()).toEqual(names(1, 2)));
		expect(email.calls).toEqual(["page"]);
		// Without a wake the next page comes with the next minute.
		email.pages.push(() => ({ changes: [h.mail(3)] }));
		await h.pass(MINUTE);
		await h.until(() => expect(h.mails()).toEqual(names(1, 2, 3)));
	});

	it("gets the one set of services of the session", async () => {
		const h = await harness();
		const chat = fakeService();
		const { session, lifecycle, start } = await h.launch();
		const services = start({ channels: { chat: chat.create } });
		const parts = chat.create.mock.calls[0]?.[0] ?? expect.unreachable();
		const { mail, gate } = parts;
		expect(Object.isFrozen(parts)).toBe(true);
		expect(mail).toBe(nativeMailServices(session));
		expect(parts.accounts).toBe(mail.accounts);
		expect(parts.ownerUserId).toBe(h.hub.ownerId);
		expect(session.store.read(parts.paused)).toBe(false);
		h.pause(true);
		expect(session.store.read(parts.paused)).toBe(true);

		expect(gate.state()).toBe("running");
		const lease = await lifecycle.enterMaintenance();
		expect(gate.state()).toBe("paused");
		lease.release();
		expect(gate.state()).toBe("running");
		const destroy = vi.spyOn(CredentialVault.prototype, "destroy");
		const closing = services.close();
		// Before anything has ended, and although the hub itself is still ready.
		expect([lifecycle.state, gate.state()]).toEqual(["ready", "paused"]);
		await closing;
		expect(destroy.mock.contexts).toEqual([parts.vault]);
	});

	it("starts nothing while the owner has paused, and goes on at once afterwards", async () => {
		const h = await harness();
		const email = fakePort();
		const page = deaf<Partial<SyncPage>>();
		email.pages.push(page.answer);
		const { start } = await h.launch();
		h.pause(true);
		const services = start({ channels: { email: ({ syncMail }) => syncMail(email.port) } });
		await h.pass(5 * MINUTE);
		expect(email.calls).toEqual([]);
		h.pause(false);
		services.wake();
		await h.idle();
		expect(email.calls).toEqual(["page"]);

		// A pause during a call lets its page be stored, but asks for no other page.
		h.pause(true);
		page.end({ changes: [h.mail(1)], more: true });
		await h.pass(MINUTE);
		expect(h.count("content_messages")).toBe(1);
		expect(email.calls).toEqual(["page"]);
		h.pause(false);
		// The runner has asked about the next page's job before, and would wait for a while now.
		const now = h.clock.mono;
		services.wake();
		await h.until(() => expect(email.calls).toEqual(["page", "page"]));
		expect(h.clock.mono).toBe(now);
	});

	it.each(["is locked", "has a maintenance"])(
		"does nothing while the hub %s, and goes on at once when that ends",
		async (what) => {
			const h = await harness();
			const email = fakePort();
			const locked = what === "is locked";
			const { lifecycle, unlock, start } = await h.launch({}, locked);
			const lease = locked ? undefined : await lifecycle.enterMaintenance();
			start({ channels: { email: ({ syncMail }) => syncMail(email.port) } });
			await h.pass(5 * MINUTE);
			expect(email.calls).toEqual([]);
			const now = h.clock.mono;
			if (lease) lease.release();
			else await unlock();
			await h.idle();
			expect(email.calls).toEqual(["page"]);
			expect(h.clock.mono).toBe(now);
		},
	);
});

describe("the hub's one job runner", () => {
	it("also does the hub's own kinds of jobs", async () => {
		const h = await harness();
		const email = fakePort();
		email.pages.push(() => ({ changes: [h.mail(1)] }));
		const drafts = vi.fn(() => "done" as const);
		const jobs = vi.fn(() => ({ draft: { lease: "runner", run: drafts } as const }));
		const { start } = await h.launch();
		h.add("draft");
		start({ jobs, channels: { email: ({ syncMail }) => syncMail(email.port) } });
		await h.until(() => expect(h.mails()).toEqual(names(1)));
		expect(drafts).toHaveBeenCalledTimes(1);
		expect(h.troubles).toEqual([]);
	});

	it("runs without a channel, too", async () => {
		const h = await harness();
		const reconcile = vi.fn(() => "done" as const);
		let stored = (): void => expect.unreachable();
		const { start } = await h.launch();
		const services = start({
			jobs({ wakeJobs }) {
				stored = wakeJobs;
				return { reconcile: { lease: "runner", run: reconcile } };
			},
		});
		await h.idle();
		const now = h.clock.mono;
		h.add("reconcile");
		await h.idle();
		expect(reconcile).not.toHaveBeenCalled();
		stored();
		await h.idle();
		expect(reconcile).toHaveBeenCalledTimes(1);
		expect(h.clock.mono).toBe(now);
		await services.close();
		h.add("reconcile");
		stored();
		await h.pass(MINUTE);
		expect(reconcile).toHaveBeenCalledTimes(1);
		expect(h.troubles).toEqual([]);
	});

	const run = vi.fn();
	it.each<[string, object]>([
		["a handler that has its jobs claimed in another way", { sync: { lease: "runner", run } }],
		["a handler that the runner can't use", { draft: { lease: "later", run } }],
		["a kind of job that doesn't exist", { DYTEST: { lease: "handler", run } }],
	])("refuses %s, and only the service that brings it", async (_, jobs) => {
		const h = await harness();
		const email = fakePort();
		email.pages.push(() => ({ changes: [h.mail(1)] }));
		const ended = Promise.withResolvers<void>();
		const chat = fakeService({ jobs, stop: vi.fn(() => ended.promise) });
		const { start } = await h.launch();
		const services = start({
			channels: { chat: chat.create, email: ({ syncMail }) => syncMail(email.port) },
		});
		expect(h.troubles).toEqual(["CHANNEL_SERVICE_UNAVAILABLE"]);
		expect(chat.service.stop).toHaveBeenCalled();
		await h.until(() => expect(h.mails()).toEqual(names(1)));
		expect(run).not.toHaveBeenCalled();
		expect(chat.wake).not.toHaveBeenCalled();
		// It had started when it was built, so the end still waits for it.
		let closed = false;
		const closing = services.close().then(() => {
			closed = true;
		});
		await h.idle();
		expect(closed).toBe(false);
		ended.resolve();
		await closing;
	});
});

describe("a kind of job with several handlers", () => {
	const LEASES = ["runner", "handler"] as const;

	it.each(LEASES)("goes to the one of the account's channel (lease: %s)", async (lease) => {
		const h = await harness();
		const { got, by } = h.noting(lease);
		const { start } = await h.launch();
		const { accountId } = h.hub.workspace();
		const [mail, chat] = [h.add("sync"), h.add("sync", { accountId })];
		start({
			channels: {
				email: fakeService({ jobs: { sync: by("email") } }).create,
				chat: fakeService({ jobs: { sync: by("chat") } }).create,
			},
		});
		await h.idle();
		expect(got).toEqual([
			["email", mail],
			["chat", chat],
		]);
		const state = lease === "runner" ? "SUCCEEDED" : "CANCELLED";
		expect([h.job(mail).state, h.job(chat).state]).toEqual([state, state]);
		expect(h.troubles).toEqual([]);
	});

	it("goes to the hub's own where the channel has none", async () => {
		const h = await harness();
		const { got, by } = h.noting("runner");
		const { start } = await h.launch();
		const { accountId } = h.hub.workspace();
		const [mail, chat] = [h.add("retention"), h.add("retention", { accountId })];
		start({
			jobs: () => ({ retention: by("hub") }),
			channels: {
				email: fakeService({ jobs: { retention: by("email") } }).create,
				chat: fakeService().create,
			},
		});
		await h.idle();
		expect(got).toEqual([
			["email", mail],
			["hub", chat],
		]);
		expect(h.troubles).toEqual([]);
	});

	it.each([
		["the hub's own", ["hub", "email", "chat"]],
		["the mail channel's", ["email", "chat"]],
		["the chat's", ["chat"]],
	])("goes to %s when the account is gone or somebody else's", async (_, [first, ...others]) => {
		const h = await harness();
		const { got, by } = h.noting("runner");
		const { start } = await h.launch();
		const { accountId } = h.hub.workspace();
		const gone = h.hub.workspace();
		h.retire(gone.accountId);
		const jobs = [
			h.add("sync", { accountId: gone.accountId }),
			h.add("sync", { accountId: newId() }),
			h.add("sync", { accountId, ownerId: newId() }),
		];
		const handlers = (who: string): JobHandlers =>
			[first, ...others].includes(who) ? { sync: by(who) } : {};
		start({
			jobs: () => handlers("hub"),
			channels: {
				email: fakeService({ jobs: handlers("email") }).create,
				chat: fakeService({ jobs: handlers("chat") }).create,
			},
		});
		await h.idle();
		expect(got).toEqual(jobs.map((job) => [first, job]));
		expect(h.troubles).toEqual([]);
	});

	it("lets the mail sync run beside the chat's, and clear away what a gone account left", async () => {
		const h = await harness();
		const email = fakePort();
		email.pages.push(() => ({ changes: [h.mail(1)] }));
		const { got, by } = h.noting("handler");
		const { start } = await h.launch();
		const [chat, gone] = [h.hub.workspace(), h.hub.workspace()];
		h.retire(gone.accountId);
		const own = h.add("sync", { accountId: chat.accountId });
		const left = h.add("sync", { accountId: gone.accountId });
		start({
			channels: {
				email: ({ syncMail }) => syncMail(email.port),
				chat: fakeService({ jobs: { sync: by("chat") } }).create,
			},
		});
		await h.until(() => expect(h.mails()).toEqual(names(1)));
		expect(got).toEqual([["chat", own]]);
		expect(h.job(left).state).toBe("CANCELLED");
		expect(h.troubles).toEqual([]);
	});

	it.each(LEASES)("never goes to the other channel's (lease: %s)", async (lease) => {
		const h = await harness();
		const { got, by } = h.noting(lease);
		const { session, start } = await h.launch();
		const look = vi.spyOn(nativeMailServices(session).accounts, "getInTransaction");
		const { accountId } = h.hub.workspace();
		const [stray, first] = [h.add("sync", { accountId }), h.add("sync")];
		start({
			channels: {
				email: fakeService({ jobs: { sync: by("email") } }).create,
				chat: fakeService().create,
			},
		});
		await h.idle();
		expect(h.troubles).toEqual(["JOBS_HANDLER"]);
		const later = h.add("sync");
		await h.pass(5 * MINUTE);
		expect(got).toEqual([
			["email", first],
			["email", later],
		]);
		// The runner asked again each time. Only a claim of its own uses up the job's attempts.
		const asked = look.mock.calls.filter(([, , id]) => id === accountId).length;
		const { state, attempts } = h.job(stray);
		if (lease === "runner") expect([asked, state, attempts]).toEqual([5, "FAILED", 5]);
		else expect([asked > 5, state, attempts]).toEqual([true, "PENDING", 0]);
	});

	it("goes to nobody while the account can't be read, unless only the hub does it", async () => {
		const h = await harness();
		const { got, by } = h.noting("runner");
		const { session, start } = await h.launch();
		const [sync, draft] = [h.add("sync"), h.add("draft")];
		const damage = (from: string, to: string): void => {
			session.store.write((db) =>
				db.run("UPDATE main.accounts SET account_json=replace(account_json,?,?)", [from, to]),
			);
		};
		damage('"channel":"email"', '"channel":"fax"');
		start({
			jobs: () => ({ sync: by("hub"), draft: by("hub") }),
			channels: {
				email: fakeService({ jobs: { sync: by("email") } }).create,
				chat: fakeService({ jobs: { sync: by("chat") } }).create,
			},
		});
		await h.idle();
		expect(got).toEqual([["hub", draft]]);
		expect(h.troubles).toEqual(["JOBS_HANDLER"]);
		damage('"channel":"fax"', '"channel":"email"');
		await h.pass(15_000);
		expect(got).toEqual([
			["hub", draft],
			["email", sync],
		]);
	});

	it("keeps the handlers as they were brought, their answers, faults and signals", async () => {
		const h = await harness();
		const signals: AbortSignal[] = [];
		const answers: ((signal: AbortSignal) => JobAnswer | Promise<JobAnswer>)[] = [
			() => ({ retryInMs: 7_000 }),
			() => {
				throw new Error(CANARY);
			},
			() => Promise.reject(new Error(CANARY)),
			(signal) => {
				signals.push(signal);
				return new Promise((resolve) => {
					signal.addEventListener("abort", () => resolve({ retryInMs: 0 }));
				});
			},
		];
		const run = vi.fn(
			(_job: Job, signal: AbortSignal) => answers.shift()?.(signal) ?? expect.unreachable(),
		);
		const other = vi.fn(() => "done" as const);
		const sync = { lease: "runner" as const, run };
		const { start } = await h.launch();
		const services = start({
			channels: { email: fakeService({ jobs: { sync } }).create },
		});
		Object.assign(sync, { lease: "handler", run: other });
		const id = h.add("sync");
		services.wake();
		await h.idle();
		expect(run.mock.calls[0]?.[0]).toEqual({
			...h.job(id),
			state: "RUNNING",
			nextAt: h.clock.wall,
			leaseUntil: h.clock.wall + 30_000,
		});
		for (const [attempts, wait] of [7_000, 30_000, 60_000].entries()) {
			expect(h.job(id)).toMatchObject({
				state: "PENDING",
				attempts: attempts + 1,
				nextAt: h.clock.wall + wait,
			});
			expect(h.troubles).toEqual(attempts === 0 ? [] : ["JOBS_HANDLER"]);
			await h.pass(wait);
		}
		expect(signals.map(({ aborted }) => aborted)).toEqual([false]);
		await services.close();
		expect(signals.map(({ aborted }) => aborted)).toEqual([true]);
		// Cut off by the stop, so it is as before.
		expect(h.job(id)).toMatchObject({ state: "PENDING", attempts: 3 });
		expect(run).toHaveBeenCalledTimes(4);
		expect(other).not.toHaveBeenCalled();
	});

	it("keeps nothing of a refused service, not even a kind that nobody else does", async () => {
		const h = await harness();
		const { got, by } = h.noting("runner");
		const claiming = h.noting("handler");
		const { start } = await h.launch();
		const { accountId } = h.hub.workspace();
		const [draft, retention] = [h.add("draft", { accountId }), h.add("retention", { accountId })];
		const chat = fakeService({ jobs: { draft: by("chat"), retention: claiming.by("chat") } });
		start({ jobs: () => ({ retention: by("hub") }), channels: { chat: chat.create } });
		await h.pass(MINUTE);
		expect(got).toEqual([["hub", retention]]);
		expect(claiming.got).toEqual([]);
		expect(h.job(draft)).toMatchObject({ state: "PENDING", attempts: 0 });
		expect(h.troubles).toEqual(["CHANNEL_SERVICE_UNAVAILABLE", "JOBS_KIND"]);
	});
});

describe("a wake", () => {
	it("reaches the services once for each reason", async () => {
		const h = await harness();
		const chat = fakeService();
		const { session, lifecycle, start } = await h.launch();
		const services = start({ channels: { chat: chat.create } });
		const woken = (): unknown[][] => chat.wake.mock.calls.splice(0);
		expect(woken()).toEqual([[undefined]]);

		const lease = await lifecycle.enterMaintenance();
		expect(woken()).toEqual([]);
		lease.release();
		expect(woken()).toEqual([[undefined]]);
		services.wake();
		services.wake("DYTEST-account");
		expect(woken()).toEqual([[undefined], ["DYTEST-account"]]);

		const { database, events } = nativeMailServices(session);
		const append = (kind: "accounts.changed" | "outbox.changed"): void =>
			database.write(
				(scope) =>
					void events.append(scope, {
						userId: h.hub.ownerId,
						accountId: h.account.accountId,
						dataClass: "gmail.content",
						kind,
						ids: [h.account.accountId],
					}),
			);
		append("accounts.changed");
		const unrelated = services.watch();
		append("outbox.changed");
		unrelated();
		expect(woken()).toEqual([]);
		const changed = services.watch();
		append("accounts.changed");
		expect(woken()).toEqual([]);
		changed();
		expect(woken()).toEqual([[undefined]]);

		const late = services.watch();
		append("accounts.changed");
		await services.close();
		late();
		services.wake();
		(await lifecycle.enterMaintenance()).release();
		expect(woken()).toEqual([]);
		expect(h.troubles).toEqual([]);
	});

	it("comes without a look at the log when the log can't be read", async () => {
		const h = await harness();
		const chat = fakeService();
		const { session, start } = await h.launch();
		const services = start({ channels: { chat: chat.create } });
		const read = vi.spyOn(session.store, "read").mockImplementation(() => {
			throw new Error(CANARY);
		});
		services.watch()();
		read.mockRestore();
		expect(chat.wake).toHaveBeenCalledTimes(2);
	});
});

describe("trouble with one channel", () => {
	it("leaves the other one alone when it can't be built", async () => {
		const h = await harness();
		const { got, by } = h.noting("runner");
		const { start } = await h.launch();
		const { accountId } = h.hub.workspace();
		const job = h.add("sync", { accountId });
		const services = start({
			channels: {
				email: () => {
					throw new Error(CANARY);
				},
				chat: fakeService({ jobs: { sync: by("chat") } }).create,
			},
		});
		await h.idle();
		expect(got).toEqual([["chat", job]]);
		services.wake();
		await h.pass(MINUTE);
		expect(h.troubles).toEqual(["CHANNEL_SERVICE_UNAVAILABLE"]);
	});

	it("ends the hub's own sync, too, when its channel then can't be built", async () => {
		const h = await harness();
		const email = fakePort();
		const { start } = await h.launch();
		const services = start({
			channels: {
				email({ syncMail }) {
					syncMail(email.port);
					throw new Error(CANARY);
				},
			},
		});
		expect(h.troubles).toEqual(["CHANNEL_SERVICE_UNAVAILABLE"]);
		await h.pass(MINUTE);
		// Not even the scan of a first round.
		expect(h.count("jobs")).toBe(0);
		const changes = h.changes();
		await h.pass(5 * MINUTE);
		await services.close();
		await h.pass(5 * MINUTE);
		expect(h.changes()).toBe(changes);
		expect(h.troubles).toHaveLength(1);
	});

	it("says once that this hub can't run its plugin, and lets it go on", async () => {
		const h = await harness();
		const chat = fakeService();
		const { start } = await h.launch();
		const services = start({ channels: { chat: chat.create } });
		const { plugins } = chat.create.mock.calls[0]?.[0] ?? expect.unreachable();
		expect(h.troubles).toEqual([]);
		for (let tries = 0; tries < 2; tries++)
			await expect(plugins.start("channel-slack")).rejects.toThrow("PLUGINS_UNAVAILABLE");
		expect(() => plugins.attach({} as never)).toThrow("PLUGINS_UNAVAILABLE");
		expect(h.troubles).toEqual(["CHANNEL_PLUGINS_UNAVAILABLE"]);
		const wakes = chat.wake.mock.calls.length;
		services.wake();
		expect(chat.wake).toHaveBeenCalledTimes(wakes + 1);

		await services.close();
		await expect(plugins.start("channel-slack")).rejects.toMatchObject({
			name: "PluginActivationError",
		});
	});

	it("starts no plugin while the hub can't answer it", async () => {
		const h = await harness();
		const email = fakeService();
		const said: string[] = [];
		const { session, start } = await h.launch({}, false, {
			bundles: [GMAIL_PLUGIN],
			log: ({ action }) => said.push(action),
		});
		// The approvals are there. Only what would answer the plugin can't be built.
		nativeApprovals(session).get();
		start({ channels: { email: email.create } });
		const { plugins } = email.create.mock.calls[0]?.[0] ?? expect.unreachable();
		const locked = vi.spyOn(HubStore.prototype, "assertMasterKey").mockImplementation(() => {
			throw new Error(CANARY);
		});
		await expect(plugins.start("channel-gmail")).rejects.toThrow();
		expect(said).toEqual(["plugins.host_failed"]);
		expect(h.troubles).toEqual(["CHANNEL_PLUGINS_UNAVAILABLE"]);

		locked.mockRestore();
		await h.pass(RETRY_PAUSE_MS);
		// Now it opens them, and finds that this hub has none of their files.
		await expect(plugins.start("channel-gmail")).rejects.toThrow("PLUGINS_UNAVAILABLE");
		expect(said).toEqual(["plugins.host_failed", "plugins.open_failed"]);
		expect(h.troubles).toHaveLength(1);
	});

	it("says once that it fails, until it works again", async () => {
		const h = await harness();
		const email = fakePort();
		const chat = fakeService();
		const failing = (): void => {
			throw new Error(CANARY);
		};
		chat.wake.mockImplementation(failing);
		const { start } = await h.launch();
		const services = start({
			channels: { email: ({ syncMail }) => syncMail(email.port), chat: chat.create },
		});
		for (let wake = 0; wake < 3; wake++) {
			services.wake();
			await h.idle();
		}
		expect(chat.wake).toHaveBeenCalledTimes(4);
		expect(h.troubles).toEqual(["CHANNEL_SERVICE_FAILED"]);
		expect(email.calls.length).toBeGreaterThan(1);

		chat.wake.mockImplementation(() => {});
		services.wake();
		await h.idle();
		chat.wake.mockImplementation(async () => failing());
		services.wake();
		await h.idle();
		expect(h.troubles).toEqual(["CHANNEL_SERVICE_FAILED", "CHANNEL_SERVICE_FAILED"]);
	});

	it("wakes the other one while every call of its own fails", async () => {
		const h = await harness();
		const email = fakePort();
		for (let call = 0; call < 50; call++) email.pages.push(() => Promise.reject(new Error(CANARY)));
		const chat = fakeService();
		const onError = vi.fn(() => {
			throw new Error(CANARY);
		});
		const { start } = await h.launch();
		const services = start({
			onError,
			channels: { email: ({ syncMail }) => syncMail(email.port), chat: chat.create },
		});
		await h.pass(10 * MINUTE);
		services.wake();
		await h.idle();
		expect(email.calls.length).toBeGreaterThan(3);
		expect(chat.wake).toHaveBeenCalledTimes(2);
		await services.close();
		expect(chat.stop).toHaveBeenCalledTimes(1);
	});
});

describe("the end", () => {
	it("cuts a page off, waits for it and writes nothing afterwards", async () => {
		const h = await harness();
		const email = fakePort();
		const page = deaf<Partial<SyncPage>>();
		email.pages.push(page.answer);
		const { lifecycle, start } = await h.launch();
		let atLastStep: number | undefined;
		// The steps run in reverse, so this one follows all others, while the store is still open.
		lifecycle.addStopStep(() => {
			atLastStep = h.changes();
		});
		const services = start({ channels: { email: ({ syncMail }) => syncMail(email.port) } });
		await h.until(() => expect(page.signals).toHaveLength(1));
		let closed = false;
		const closing = services.close().then(() => {
			closed = true;
		});
		await h.idle();
		expect(closed).toBe(false);
		expect(page.signals[0]?.aborted).toBe(true);
		page.end({ changes: [h.mail(1)] });
		await h.until(() => expect(closed).toBe(true));
		await closing;

		const changes = h.changes();
		expect(h.mails()).toEqual([]);
		services.wake();
		await h.pass(5 * MINUTE);
		expect(h.changes()).toBe(changes);
		h.pause(false);
		const paused = h.changes();
		expect(paused).not.toBe(changes);
		expect(await lifecycle.stop("shutdown")).toMatchObject({ failures: 0 });
		expect(atLastStep).toBe(paused);

		// The next start does the same work from its beginning.
		email.pages.unshift(() => ({ changes: [h.mail(1)] }));
		const again = await h.launch();
		again.start({ channels: { email: ({ syncMail }) => syncMail(email.port) } });
		await h.until(() => expect(h.mails()).toEqual(names(1)));
	});

	it("is a step of the hub's stop, before the session closes", async () => {
		const h = await harness();
		const order: string[] = [];
		const stop = async (): Promise<void> => {
			await settle();
			order.push(h.hub.session.store.read(() => "stopped with an open store"));
		};
		const chat = fakeService({ stop });
		const { lifecycle, start } = await h.launch();
		const services = start({ channels: { chat: chat.create } });
		expect(await lifecycle.stop("shutdown")).toMatchObject({ failures: 0 });
		expect(order).toEqual(["stopped with an open store"]);
		await services.close();
		expect(order).toHaveLength(1);
	});

	it("doesn't stop at a service that fails", async () => {
		const h = await harness();
		const email = fakeService({
			stop() {
				throw new Error(CANARY);
			},
		});
		const chat = fakeService();
		const { lifecycle, start } = await h.launch();
		start({ channels: { email: email.create, chat: chat.create } });
		expect(await lifecycle.stop("shutdown")).toMatchObject({ failures: 0 });
		expect(chat.stop).toHaveBeenCalledTimes(1);
		expect(h.troubles).toEqual(["CHANNEL_SERVICE_FAILED"]);
	});
});

describe("a token exchange that runs at the end", () => {
	const gmail = (accessToken: string, expiresAt: number): CredentialValue => ({
		kind: "gmail-oauth",
		accessToken,
		refreshToken: "DYTEST-refresh",
		expiresAt,
	});
	const accessTokenOf = (value: CredentialValue): string =>
		value.kind === "gmail-oauth" ? value.accessToken : expect.unreachable();
	const untilCut: CredentialRefresh = (_, { signal }) =>
		new Promise((_resolve, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason));
		});
	/** A channel whose token has run out. Its stop cuts the call that waits for a new one. */
	async function exchanging(refresh: CredentialRefresh, { ownVault = false, stopMs = 0 } = {}) {
		const h = await harness();
		const { accountId } = h.account;
		const owner = { ownerKind: "account", ownerId: accountId, kind: "gmail-oauth" } as const;
		const stopped = vi.fn();
		let reference = "";
		const { session, lifecycle, start } = await h.launch();
		const services = start({
			channels: {
				email({ vault: shared, store, audit, masterKey, clock }) {
					const vault = ownVault ? new CredentialVault(store, audit, masterKey, clock) : shared;
					const cut = new AbortController();
					reference = store.write((tx) =>
						vault.createInTransaction(tx, owner, gmail("DYTEST-old", clock.wallMs())),
					);
					const request = { requestClass: "read", signal: cut.signal, refresh } as const;
					const call = vault.withCredential(reference, owner, request, accessTokenOf);
					return {
						wake() {},
						async stop() {
							cut.abort();
							await call.catch(() => {});
							if (stopMs > 0) await clock.after(stopMs);
							stopped();
						},
					};
				},
			},
		});
		const close = () => {
			const closed = vi.fn();
			return { closed, closing: services.close().then(closed) };
		};
		/** What somebody else in this hub gets, such as a send. */
		const send = (vault: InstanceType<typeof CredentialVault>): Promise<string> =>
			vault.withCredential(reference, owner, { requestClass: "send" }, accessTokenOf);
		const nextStart = async (): Promise<string> => {
			expect(await lifecycle.stop("shutdown")).toMatchObject({ failures: 0 });
			const chat = fakeService();
			(await h.launch()).start({ channels: { chat: chat.create } });
			return send((chat.create.mock.calls[0]?.[0] ?? expect.unreachable()).vault);
		};
		return { h, session, stopped, close, send, nextStart };
	}

	it.each([
		["the services' vault", false],
		["another vault of the session", true],
	])("isn't cut in %s, so that the account keeps its sign-in", async (_, ownVault) => {
		const answer = Promise.withResolvers<CredentialValue>();
		const { h, session, ...hub } = await exchanging(() => answer.promise, { ownVault });
		const { store, audit } = session;
		const masterKey = new MasterKey(Buffer.alloc(32, MAIL_KEY));
		const waiting = hub.send(new CredentialVault(store, audit, masterKey, h.clock));
		const { closed, closing } = hub.close();
		await h.pass(7_000);
		expect(hub.stopped).toHaveBeenCalledTimes(1);
		expect(closed).not.toHaveBeenCalled();
		answer.resolve(gmail("DYTEST-new", h.clock.wall + 60 * MINUTE));
		await closing;
		expect(await waiting).toBe("DYTEST-new");
		expect(h.troubles).toEqual([]);
		expect(await hub.nextStart()).toBe("DYTEST-new");
	});

	it.each([0, 5_000])(
		"is cut while the hub's stop still has time, and that is said (after a stop of %i ms)",
		async (stopMs) => {
			const { h, close, nextStart } = await exchanging(untilCut, { stopMs });
			const { closed, closing } = close();
			await h.pass(HUB_DRAIN_MS - 1_000);
			expect(closed).toHaveBeenCalled();
			await closing;
			expect(h.troubles).toEqual(["CHANNEL_SERVICE_FAILED"]);
			await expect(nextStart()).rejects.toThrow("Credential unavailable");
		},
	);

	it("is cut at once when the clock can't wait", async () => {
		const { h, stopped, close } = await exchanging(untilCut);
		vi.spyOn(h.clock, "after").mockImplementation(() => {
			throw new Error(CANARY);
		});
		await close().closing;
		expect(stopped).toHaveBeenCalledTimes(1);
		expect(h.troubles).toEqual(["CHANNEL_SERVICE_FAILED"]);
	});
});

describe("without anything to run", () => {
	it("touches neither the session nor the lifecycle", async () => {
		const services = createChannelServices({
			session: {} as HubSession,
			masterKey: new MasterKey(Buffer.alloc(32, 1)),
			lifecycle: createHubLifecycle({ clock: new FakeClock() }),
			channels: {},
		});
		services.wake();
		services.watch()();
		await services.close();
	});

	it("refuses a session that is closed and a hub that stops, and leaves nothing behind", async () => {
		const h = await harness();
		const chat = fakeService();
		const { session, lifecycle, start } = await h.launch({ channels: { chat: chat.create } });
		const destroy = vi.spyOn(CredentialVault.prototype, "destroy");
		const stopping = lifecycle.stop("shutdown");
		expect(() => start()).toThrow(new ChannelServicesError("CHANNEL_SERVICES_UNAVAILABLE"));
		expect(destroy).toHaveBeenCalledTimes(1);
		await stopping;
		await session.close();
		expect(() => start()).toThrow(new ChannelServicesError("CHANNEL_SERVICES_UNAVAILABLE"));
		expect(chat.create).not.toHaveBeenCalled();
		expect(h.troubles).toEqual([]);
	});
});
