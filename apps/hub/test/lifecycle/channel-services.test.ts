import type { SyncPage } from "@draftyak/protocol/channel-v1";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CredentialRefresh, CredentialValue } from "../../src/credentials/vault.ts";
import type { JobKind } from "../../src/jobs/queue.ts";
import type {
	ChannelService,
	ChannelServiceParts,
	ChannelServicesFault,
	ChannelServicesOptions,
} from "../../src/lifecycle/channel-services.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";
import type { ChannelPageAnswer, ChannelPort } from "../../src/sync/jobs.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const [
	{ CredentialVault },
	{ newId },
	{ MasterKey },
	{ ChannelServicesError, createChannelServices },
	{ nativeMailServices },
	{ createHubLifecycle, HUB_DRAIN_MS },
	{ FakeClock, settle },
	{ emailMessage },
	{ MAIL_KEY, mailHub },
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
]);

const CANARY = "DYTEST-PRIVATE-CHANNEL";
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
	const add = (kind: JobKind): void => {
		const { database, jobs } = nativeMailServices(hub.session);
		const { accountId } = account;
		const job = { id: newId(), accountId, ownerId: hub.ownerId, kind, refId: newId() };
		database.write((scope) => jobs.enqueue(scope, job));
	};
	const pause = (paused: boolean): void => {
		hub.session.store.write((db) =>
			db.run("UPDATE main.native_runtime_settings SET sync_paused=? WHERE singleton=1", [
				Number(paused),
			]),
		);
	};
	const launch = async (options: Partial<ChannelServicesOptions> = {}, locked = false) => {
		const masterKey = new MasterKey(Buffer.alloc(32, MAIL_KEY));
		const session = await hub.open({ clock, masterKey });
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
		["a second handler for one kind of job", { sync: { lease: "handler", run } }],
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
		const chat = fakePort();
		chat.pages.push(() => ({ changes: [h.mail(1)] }));
		const { start } = await h.launch();
		const services = start({
			channels: {
				email: () => {
					throw new Error(CANARY);
				},
				chat: ({ syncMail }) => syncMail(chat.port),
			},
		});
		await h.until(() => expect(h.mails()).toEqual(names(1)));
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
