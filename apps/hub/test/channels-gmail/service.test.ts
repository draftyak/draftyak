import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	ChannelService,
	ChannelServiceParts,
	ChannelServicesFault,
	ChannelServicesOptions,
} from "../../src/lifecycle/channel-services.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { StandInAnswer } from "./plugin-stand-in.ts";

requireLoopbackNetworkGuard();
/** The real parser, but not in a thread of its own, whose start takes seconds on a busy machine. */
vi.mock("@draftyak/content", async (original) => {
	const content = await original<typeof import("@draftyak/content")>();
	const { parseMailCore } = await import("@draftyak/content/mail-parser");
	return {
		...content,
		parseMailInWorker: async (...[raw, evidence]: Parameters<typeof content.parseMailInWorker>) =>
			parseMailCore(raw, evidence),
	};
});
const [
	{ gmailChannelService },
	{ sharedGmailReadBudget },
	{ CredentialVault },
	{ newId },
	{ MasterKey },
	{ createChannelServices },
	{ createHubLifecycle },
	{ PluginActivationError },
	{ FakeClock, settle },
	{ MAIL_KEY, mailHub, rawRows },
	{ sessionFixture },
	{ emailMessage },
	{ createGoogleFixture },
	{ CLIENT, mailboxSetup, TOKENS },
	{ crashed, page, refused, StandInGmail },
	{ RAW_CONTENT_CHUNK_BYTES },
] = await Promise.all([
	import("../../src/channels/gmail/service.ts"),
	import("../../src/channels/gmail/sync-budget.ts"),
	import("../../src/credentials/vault.ts"),
	import("../../src/kernel/ids.ts"),
	import("../../src/kernel/master-key.ts"),
	import("../../src/lifecycle/channel-services.ts"),
	import("../../src/lifecycle/state.ts"),
	import("../../src/plugins/activation/index.ts"),
	import("../kernel/fake-clock.ts"),
	import("../lifecycle/mail-services-fixture.ts"),
	import("../lifecycle/session-helpers.ts"),
	import("../sync/apply-fixture.ts"),
	import("./connection/google-fixture.ts"),
	import("./mailbox-setup.ts"),
	import("./plugin-stand-in.ts"),
	import("../../src/sync/raw-store.ts"),
]);

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const name = (n: number): string => `DYTEST-m${n}`;
const names = (...numbers: number[]): string[] => numbers.map(name);

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
	vi.restoreAllMocks();
});

/** An answer that the test gives when it wants to, whatever happens to the call. */
function held(answer: StandInAnswer) {
	const { promise, resolve } = Promise.withResolvers<void>();
	const signals: AbortSignal[] = [];
	const wait: StandInAnswer = async (call) => {
		signals.push(call.signal);
		await promise;
		return answer(call);
	};
	return { answer: wait, give: resolve, signals };
}

/** Google refuses the hub, which has learned meanwhile that the sign-in has ended. */
const ended =
	(signOut: () => void): StandInAnswer =>
	(call) => {
		signOut();
		return refused("PERMISSION_DENIED")(call);
	};

/** A real hub folder and its channel services. The clock and the plugin's processes are made up. */
async function harness() {
	const hub = await mailHub();
	cleanups.push(() => hub.remove());
	await hub.session.close();
	const clock = new FakeClock(hub.time.wall, 1_000);
	const masterKey = new MasterKey(Buffer.alloc(32, MAIL_KEY));
	const session = await hub.open({ clock, masterKey });
	const { store } = session;
	const lifecycle = createHubLifecycle({ clock });
	cleanups.push(() => lifecycle.stop("shutdown"));
	await lifecycle.unlock(() => Promise.resolve(session));
	const setup = mailboxSetup(session, masterKey, clock);
	cleanups.push(() => setup.close());
	const gmail = new StandInGmail();
	const troubles: ChannelServicesFault[] = [];
	/** The hub's own mail sync, which must leave these mailboxes alone. */
	const syncMail = vi.fn<ChannelServiceParts["syncMail"]>();

	const { install, change } = setup;
	const pluginInstanceId = install("channel-gmail");
	const connect = (options: Partial<Parameters<typeof setup.connect>[0]> = {}) =>
		setup.connect({ pluginInstanceId, ...options });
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
	const all = <T>(sql: string): readonly T[] => store.read((db) => db.all<T>(sql));
	let parts: ChannelServiceParts | undefined;
	let service: ChannelService | undefined;
	const start = (more: Partial<ChannelServicesOptions> = {}) =>
		createChannelServices({
			session,
			masterKey,
			lifecycle,
			clock,
			channels: {
				email: (given) => {
					parts = given;
					service = gmailChannelService({ ...given, plugins: gmail, syncMail });
					return service;
				},
			},
			onError: (code) => troubles.push(code),
			...more,
		});
	return {
		session,
		lifecycle,
		clock,
		gmail,
		troubles,
		syncMail,
		install,
		connect,
		change,
		idle,
		pass,
		until,
		start,
		all,
		parts: () => parts ?? expect.unreachable(),
		service: () => service ?? expect.unreachable(),
		mail: (n: number) =>
			emailMessage(name(n), { internalDate: hub.time.wall - n * SECOND, threadId: `DYTEST-t${n}` }),
		/** The pages that were asked for. */
		asked: (accountId?: string) =>
			gmail.calls
				.filter(
					(call) =>
						call.tool === "channel_sync" && call.accountId === (accountId ?? call.accountId),
				)
				.map(({ args: { mode, cursor } }) => (cursor === undefined ? mode : `${mode} ${cursor}`)),
		messages: () =>
			all<{ id: string }>(
				"SELECT provider_id AS id FROM main.content_messages ORDER BY provider_id",
			).map(({ id }) => id),
		texts: () =>
			all<{ id: string }>(
				"SELECT provider_id AS id FROM main.content_parsed_messages ORDER BY provider_id",
			).map(({ id }) => id),
		stops: () =>
			all<{ code: string | null }>("SELECT stop_code AS code FROM main.gmail_sync_state").map(
				({ code }) => code,
			),
		/** Changes with every poll, also with one that finds no sign-in to ask with. */
		polls: () => all<{ revision: number }>("SELECT revision FROM main.gmail_poll_journal"),
		signOut: ({ id }: { readonly id: string }): void =>
			void store.write((db) =>
				db.run("UPDATE main.gmail_credentials SET invalid_at=1,delete_at=2 WHERE account_id=?", [
					id,
				]),
			),
		pause: (paused: boolean): void =>
			void store.write((db) =>
				db.run("UPDATE main.native_runtime_settings SET sync_paused=? WHERE singleton=1", [
					Number(paused),
				]),
			),
		/** How often the devices were told to read the accounts again. */
		told: () => all("SELECT seq FROM main.events WHERE kind='accounts.changed'").length,
		/** Rows that the hub's own connection has changed since it was opened. */
		changes: () => all<{ n: number }>("SELECT total_changes() AS n")[0]?.n,
	};
}

describe("a connected mailbox", () => {
	it("comes in page by page, with its texts, by the hub's one set of services", async () => {
		const h = await harness();
		h.connect();
		h.gmail.pages.push(
			page("gi1.c.one", [h.mail(1), h.mail(2)], true),
			page("gh1.p.100", [h.mail(3)]),
		);
		h.start();
		await h.until(() => expect(h.texts()).toEqual(names(1, 2, 3)));
		expect(h.asked()).toEqual(["initial", "initial gi1.c.one"]);
		expect(h.service().jobs).toBeUndefined();
		expect(h.syncMail).not.toHaveBeenCalled();
		expect(h.troubles).toEqual([]);
	});

	it("is polled every thirty seconds, and at the first wake after the computer slept", async () => {
		const h = await harness();
		h.connect();
		h.gmail.pages.push(page("gh1.p.100", [h.mail(1)]), page("gh1.p.101", [h.mail(2)]));
		const services = h.start();
		await h.until(() => expect(h.texts()).toEqual(names(1)));
		await h.pass(29 * SECOND);
		expect(h.asked()).toHaveLength(1);
		await h.pass(SECOND);
		await h.until(() => expect(h.texts()).toEqual(names(1, 2)));
		// The timers' clock doesn't count the sleep, so no wait ends by itself.
		h.clock.wall += HOUR;
		h.gmail.pages.push(page("gh1.p.102", [h.mail(3)]));
		await h.idle();
		expect(h.asked()).toHaveLength(2);
		services.wake();
		await h.until(() => expect(h.texts()).toEqual(names(1, 2, 3)));
		expect(h.asked()).toEqual(["initial", "delta gh1.p.100", "delta gh1.p.101"]);
	});

	it("is polled at once when its plugin saw a change, but not once polling has stopped", async () => {
		const h = await harness();
		const account = h.connect();
		h.gmail.pages.push(page("gh1.p.100", [h.mail(1)]), page("gh1.p.101", [h.mail(2)]));
		h.start();
		await h.until(() => expect(h.texts()).toEqual(names(1)));
		const saw = async (): Promise<void> => {
			for (const { changed } of h.gmail.attached) await changed();
			await h.idle();
		};
		await saw();
		await h.until(() => expect(h.texts()).toEqual(names(1, 2)));
		expect(h.asked()).toHaveLength(2);
		h.gmail.pages.push(ended(() => h.signOut(account)));
		await saw();
		expect([h.asked().length, h.stops()]).toEqual([3, ["AUTH_REVOKED"]]);
		const polls = h.polls();
		await saw();
		await h.pass(20 * MINUTE);
		expect([h.asked().length, h.stops(), h.polls()]).toEqual([3, ["AUTH_REVOKED"], polls]);
	});

	it("asks for a page that failed again, and loses nothing", async () => {
		const h = await harness();
		h.connect();
		h.gmail.pages.push(
			page("gh1.p.100", [h.mail(1)]),
			refused("TRANSIENT"),
			crashed,
			page("not a cursor of Gmail", [h.mail(9)]),
			page("gh1.p.101", [h.mail(2)]),
		);
		h.start();
		await h.pass(5 * MINUTE);
		await h.until(() => expect(h.texts()).toEqual(names(1, 2)));
		expect(h.messages()).toEqual(names(1, 2));
		expect(h.asked().slice(0, 5)).toEqual(["initial", ...Array(4).fill("delta gh1.p.100")]);
		expect(h.troubles).toEqual([]);
	});

	it("refreshes its sign-in with the Google client that it was connected with", async () => {
		const google = await createGoogleFixture();
		cleanups.push(() => google.close());
		const h = await harness();
		h.connect({ expiresAt: 0 });
		const granted = { access_token: "DYTEST-a2", expires_in: 3_600, token_type: "Bearer" };
		google.next("/token", { kind: "reply", status: 200, body: JSON.stringify(granted) });
		const used: string[] = [];
		h.gmail.pages.push(async (call) => {
			const { accountId, entry } = call;
			const binding = { ownerKind: "account", ownerId: accountId, kind: "gmail-oauth" } as const;
			const request = { requestClass: "read", refresh: entry.refresh } as const;
			const { vault } = h.parts();
			// As the hub does it before it sends a request of the plugin to Google.
			await google.run(() =>
				vault.withCredential(entry.credential, binding, request, (value) => {
					used.push(value.kind === "gmail-oauth" ? value.accessToken : value.kind);
				}),
			);
			return page("gh1.p.100", [h.mail(1)])(call);
		});
		h.start();
		await h.until(() => expect(h.texts()).toEqual(names(1)));
		expect(used).toEqual(["DYTEST-a2"]);
		expect(
			google.requests.map(({ body }) => Object.fromEntries(new URLSearchParams(body))),
		).toEqual([
			{
				grant_type: "refresh_token",
				client_id: CLIENT.clientId,
				client_secret: CLIENT.clientSecret,
				refresh_token: TOKENS.refreshToken,
			},
		]);
	});

	it("waits while its plugin is off, and goes on once the plugin is on again", async () => {
		const h = await harness();
		h.connect();
		h.gmail.pages.push(page("gh1.p.100", [h.mail(1)]), page("gh1.p.101", [h.mail(2)]));
		h.start();
		await h.until(() => expect(h.texts()).toEqual(names(1)));
		const turn = (state: string): void =>
			h.session.store.write((sql) => {
				sql.run("UPDATE main.plugin_generations SET state=?,generation=generation+1", [state]);
				if (state === "staged")
					sql.run(
						"UPDATE main.plugin_instances SET operation_id=?,generation=(SELECT generation FROM main.plugin_generations AS g WHERE g.id=registry_id)",
						[newId()],
					);
			});
		turn("disabled");
		h.gmail.refusal = new PluginActivationError("unavailable");
		await h.gmail.end();
		await h.pass(20 * MINUTE);
		expect(h.asked()).toHaveLength(1);
		turn("staged");
		h.gmail.refusal = undefined;
		h.gmail.generation = "3";
		await h.pass(15 * SECOND);
		await h.until(() => expect(h.texts()).toEqual(names(1, 2)));
		expect(h.asked().slice(0, 2)).toEqual(["initial", "delta gh1.p.100"]);
		expect([...h.gmail.live].map(({ generation }) => generation)).toEqual(["3"]);
		expect([h.stops(), h.troubles]).toEqual([[null], []]);
	});

	it("rests while syncing is paused or the hub is in maintenance, and goes on at once", async () => {
		const h = await harness();
		h.connect();
		h.pause(true);
		const services = h.start();
		await h.pass(5 * MINUTE);
		expect(h.gmail.calls).toEqual([]);
		h.pause(false);
		services.wake();
		await h.idle();
		expect(h.asked()).toHaveLength(1);
		const maintenance = await h.lifecycle.enterMaintenance();
		await h.pass(5 * MINUTE);
		expect(h.asked()).toHaveLength(1);
		maintenance.release();
		await h.idle();
		expect(h.asked()).toHaveLength(2);
	});

	it("is polled soon after the clock was set back, also when that was before the start", async () => {
		const h = await harness();
		h.connect({ createdAt: h.clock.wall - 20 * DAY });
		h.gmail.pages.push(page("gh1.p.100", [h.mail(1)]));
		const services = h.start();
		await h.until(() => expect(h.texts()).toEqual(names(1)));
		h.clock.wall -= 6 * HOUR;
		await h.pass(MINUTE);
		const asked = h.asked().length;
		expect(asked).toBeGreaterThan(1);
		await services.close();
		h.clock.wall -= HOUR;
		h.start();
		await h.pass(MINUTE);
		expect(h.asked().length).toBeGreaterThan(asked);
	});

	it("says once that polling has stopped", async () => {
		const h = await harness();
		const account = h.connect();
		h.gmail.pages.push(ended(() => h.signOut(account)));
		const told = h.told();
		h.start();
		await h.pass(5 * MINUTE);
		expect([h.asked().length, h.stops()]).toEqual([1, ["AUTH_REVOKED"]]);
		expect(h.troubles).toEqual(["CHANNEL_MAILBOX_STOPPED"]);
		expect(h.told()).toBe(told + 1);
	});

	it("says once that nothing has got through for hours, but not while it rests", async () => {
		const h = await harness();
		h.connect();
		h.gmail.pages.push(page("gh1.p.100", [h.mail(1)]));
		const hours = async (count: number): Promise<void> => {
			for (let quarter = 0; quarter < count * 4; quarter++) {
				h.clock.advance(15 * MINUTE);
				await h.idle();
			}
		};
		h.start();
		await h.until(() => expect(h.texts()).toEqual(names(1)));
		h.pause(true);
		await hours(8);
		h.pause(false);
		h.gmail.refusal = new PluginActivationError("unavailable");
		await h.gmail.end();
		const told = h.told();
		await hours(5);
		expect([h.troubles, h.told()]).toEqual([[], told]);
		await hours(8);
		expect([h.troubles, h.told()]).toEqual([["CHANNEL_MAILBOX_BEHIND"], told + 1]);
		h.gmail.refusal = undefined;
		await hours(2);
		// The devices hear as well that the mailbox goes on.
		expect(h.told()).toBe(told + 2);
		h.gmail.refusal = new PluginActivationError("unavailable");
		await h.gmail.end();
		await hours(7);
		expect(h.troubles).toEqual(["CHANNEL_MAILBOX_BEHIND", "CHANNEL_MAILBOX_BEHIND"]);
	});

	it("goes on after hours of refusals, and says meanwhile that it is behind", async () => {
		const h = await harness();
		h.connect();
		let refusing = true;
		const answer: StandInAnswer = (call) =>
			(refusing ? refused("PERMISSION_DENIED") : page("gh1.p.100", [h.mail(1)]))(call);
		h.gmail.pages.push(...Array.from({ length: 80 }, () => answer));
		h.start();
		await h.idle();
		const told = h.told();
		for (let step = 0; step < 7 * 20; step++) {
			h.clock.advance(3 * MINUTE);
			await h.idle();
		}
		expect([h.stops(), h.troubles, h.told()]).toEqual([[], ["CHANNEL_MAILBOX_BEHIND"], told + 1]);
		expect(h.asked().length).toBeGreaterThan(20);
		expect(h.asked().length).toBeLessThan(60);
		refusing = false;
		await h.pass(16 * MINUTE);
		await h.until(() => expect(h.texts()).toEqual(names(1)));
		expect([h.stops(), h.told()]).toEqual([[null], told + 2]);
	});

	it("leaves no rows of its finished rounds behind", async () => {
		const h = await harness();
		h.connect();
		h.start();
		const rows = () => h.all<{ n: number }>("SELECT count(*) AS n FROM main.sync_scans")[0]?.n ?? 0;
		const polls = async (count: number): Promise<void> => {
			for (let poll = 0; poll < count; poll++) {
				h.clock.advance(30 * SECOND);
				await h.idle();
			}
		};
		await polls(130);
		const first = rows();
		await polls(120);
		expect(h.asked().length).toBeGreaterThan(200);
		expect(rows()).toBeLessThanOrEqual(first + 2);
	}, 120_000);

	it("shares the session's one budget with everything else that reads it", async () => {
		const h = await harness();
		const { id } = h.connect();
		const budget = sharedGmailReadBudget(h.session.store, h.clock);
		budget.reserve(id, "claim", 2_400);
		h.start();
		await h.pass(55 * SECOND);
		expect(h.asked()).toEqual([]);
		await h.pass(10 * SECOND);
		expect(h.asked()).toHaveLength(1);
	});
});

describe("the mailboxes of a hub", () => {
	it("don't hold each other up", async () => {
		const h = await harness();
		const [bad, good] = [h.connect({ alias: "dytest-bad" }), h.connect({ alias: "dytest-good" })];
		let next = 0;
		h.gmail.pages.push(
			...Array.from(
				{ length: 6 },
				(): StandInAnswer => (call) => {
					if (call.accountId === bad.id) return ended(() => h.signOut(bad))(call);
					next++;
					return page(`gh1.p.${next}`, [h.mail(next)])(call);
				},
			),
		);
		h.start();
		await h.pass(2 * MINUTE);
		await h.until(() => expect(h.texts()).toEqual(names(1, 2, 3, 4, 5)));
		expect(h.asked(bad.id)).toEqual(["initial"]);
		expect(h.asked(good.id)).toHaveLength(5);
		expect(h.stops().toSorted()).toEqual(["AUTH_REVOKED", null]);
		expect(h.troubles).toEqual(["CHANNEL_MAILBOX_STOPPED"]);
	});

	it("are only those of the Gmail plugin", async () => {
		const h = await harness();
		const own = h.connect({ alias: "dytest-own" });
		h.connect({ alias: "dytest-other", pluginInstanceId: h.install("channel-slack") });
		h.connect({ alias: "dytest-unknown", pluginInstanceId: newId() });
		h.start();
		await h.pass(2 * MINUTE);
		expect(new Set(h.gmail.calls.map(({ accountId }) => accountId))).toEqual(new Set([own.id]));
	});

	it("are looked for as soon as one is connected", async () => {
		const h = await harness();
		const services = h.start();
		await h.pass(MINUTE);
		h.gmail.pages.push(page("gh1.p.100", [h.mail(1)]));
		const settled = services.watch();
		h.connect();
		settled();
		await h.until(() => expect(h.texts()).toEqual(names(1)));
		expect(h.clock.mono).toBe(1_000 + MINUTE);
	});

	it.each([
		["is disconnected", { status: "disconnecting" }, false, []],
		["becomes read-only", { mode: "read_only" }, false, ["read_only"]],
		["signs in again", {}, true, ["full"]],
	] as const)("lose worker and process of one that %s, for new ones or none", async (...row) => {
		const [, changes, signedIn, modes] = row;
		const h = await harness();
		const account = h.connect();
		const first = held(page("gh1.p.100", [h.mail(1)]));
		h.gmail.pages.push(first.answer);
		const services = h.start();
		await h.idle();
		expect(first.signals.map(({ aborted }) => aborted)).toEqual([false]);
		const settled = services.watch();
		h.change(account, changes, signedIn);
		settled();
		await h.idle();
		expect(first.signals.map(({ aborted }) => aborted)).toEqual([true]);
		expect(h.gmail.calls.slice(1).map(({ mode }) => mode)).toEqual(modes);
		first.give();
		await h.idle();
		expect(h.messages()).toEqual([]);
		expect(h.gmail.live.size).toBe(modes.length);
	});

	it("go on after a stop once one is signed in again", async () => {
		const h = await harness();
		const account = h.connect();
		h.gmail.pages.push(
			ended(() => h.signOut(account)),
			page("gh1.p.100", [h.mail(1)]),
		);
		const services = h.start();
		await h.pass(20 * MINUTE);
		expect([h.asked().length, h.stops()]).toEqual([1, ["AUTH_REVOKED"]]);
		const settled = services.watch();
		h.change(account, {}, true);
		settled();
		await h.until(() => expect(h.texts()).toEqual(names(1)));
		expect(h.stops()).toContain(null);
	});

	it("keep the mail and the texts of one that is signed in again, and bring only what is new", async () => {
		const h = await harness();
		const account = h.connect();
		h.gmail.pages.push(page("gh1.p.100", [h.mail(1), h.mail(2)]), page("gh1.p.110", [h.mail(3)]));
		const services = h.start();
		await h.until(() => expect(h.texts()).toEqual(names(1, 2)));
		const settled = services.watch();
		h.change(account, {}, true);
		settled();
		await h.until(() => expect(h.texts()).toEqual(names(1, 2, 3)));
		// The hourly clean-up takes nothing of the mail from before.
		h.clock.advance(HOUR);
		await h.pass(MINUTE);
		expect(h.asked().slice(0, 3)).toEqual(["initial", "delta gh1.p.100", "delta gh1.p.110"]);
		expect([h.messages(), h.texts()]).toEqual([names(1, 2, 3), names(1, 2, 3)]);
		expect(h.gmail.calls.filter(({ tool }) => tool !== "channel_sync")).toHaveLength(3);
		expect(h.troubles).toEqual([]);
	});

	it("start nothing before the hub has an owner", async () => {
		const storage = sessionFixture("draftyak-gmail-service-");
		cleanups.push(() => storage.remove());
		const clock = new FakeClock();
		const masterKey = storage.key();
		const session = await storage.open({ clock, masterKey });
		const lifecycle = createHubLifecycle({ clock });
		cleanups.push(() => lifecycle.stop("shutdown"));
		await lifecycle.unlock(() => Promise.resolve(session));
		const gmail = new StandInGmail();
		const create = vi.fn((parts: ChannelServiceParts) =>
			gmailChannelService({ ...parts, plugins: gmail }),
		);
		const channels = { email: create };
		expect(() => createChannelServices({ session, masterKey, lifecycle, clock, channels })).toThrow(
			expect.objectContaining({ code: "CHANNEL_SERVICES_NO_OWNER" }),
		);
		expect([create.mock.calls, gmail.calls]).toEqual([[], []]);
	});
});

describe("a text that isn't stored yet", () => {
	/** A mailbox whose messages, one unless told otherwise, are too old to be fetched ahead. */
	async function listed(count = 1) {
		const h = await harness();
		h.connect();
		const old = Array.from({ length: count }, (_, n) => ({
			...h.mail(n + 1),
			internalDate: h.clock.wall - 10 * DAY,
		}));
		h.gmail.pages.push(page("gh1.p.100", old));
		const services = h.start();
		await h.until(() => expect(h.messages()).toHaveLength(count));
		await h.idle();
		expect(h.texts()).toEqual([]);
		const [message] = h.all<{ id: string }>("SELECT id FROM main.content_messages");
		const id = message?.id ?? expect.unreachable();
		const open = async (signal = new AbortController().signal, messageId = id) => {
			const opened = services.open?.(messageId, signal) ?? expect.unreachable();
			await h.idle();
			return opened;
		};
		return { ...h, services, id, open };
	}

	it("is fetched when somebody opens it, also while syncing is paused", async () => {
		const h = await listed();
		h.pause(true);
		expect(await h.open()).toBe(true);
		expect(h.texts()).toEqual(names(1));
		const calls = h.gmail.calls.length;
		expect([await h.open(), h.gmail.calls.length]).toEqual([true, calls]);
	});

	it("isn't waited for when nobody can fetch it", async () => {
		const h = await listed();
		const calls = h.gmail.calls.length;
		expect(await h.open(undefined, newId())).toBe(false);
		const maintenance = await h.lifecycle.enterMaintenance();
		expect(await h.open()).toBe(false);
		maintenance.release();
		h.session.store.write((sql) =>
			sql.run("UPDATE main.plugin_generations SET state='disabled',generation=generation+1"),
		);
		expect(await h.open()).toBe(false);
		expect(h.gmail.calls).toHaveLength(calls);
	});

	it.each([
		["Gmail refuses it", refused("NOT_FOUND")],
		["Gmail refuses the hub", refused("PERMISSION_DENIED")],
	])("isn't there when %s", async (_why, answer) => {
		const h = await listed();
		h.gmail.texts.push(answer);
		expect(await h.open()).toBe(false);
		expect(h.texts()).toEqual([]);
	});

	it("is fetched after a long page for one who has left meanwhile", async () => {
		const h = await listed();
		const long = held(page("gh1.p.101", [h.mail(2)]));
		h.gmail.pages.push(long.answer);
		await h.pass(30 * SECOND);
		expect(long.signals).toHaveLength(1);
		const request = new AbortController();
		const opened = h.services.open?.(h.id, request.signal);
		await h.pass(9 * SECOND);
		request.abort();
		expect(await opened).toBe(false);
		long.give();
		await h.until(() => expect(h.texts()).toContain(name(1)));
	});

	it("isn't asked for again soon after it couldn't be fetched", async () => {
		const h = await listed();
		h.gmail.texts.push(crashed, crashed, crashed);
		const texts = () => h.gmail.calls.filter(({ tool }) => tool !== "channel_sync").length;
		const first = h.services.open?.(h.id, new AbortController().signal);
		await h.pass(20 * SECOND);
		expect([await first, texts()]).toEqual([false, 3]);
		expect([await h.open(), texts()]).toEqual([false, 3]);
		await h.pass(10 * MINUTE);
		expect([await h.open(), texts()]).toEqual([true, 4]);
	});

	it("leaves room for new mail, however many are opened", async () => {
		const h = await listed(40);
		const ids = h.all<{ id: string }>("SELECT id FROM main.content_messages").map(({ id }) => id);
		const { signal } = new AbortController();
		const all = Promise.all(ids.map((id) => h.services.open?.(id, signal)));
		h.gmail.pages.push(page("gh1.p.101", [h.mail(50)]));
		await h.pass(35 * SECOND);
		expect((await all).filter(Boolean)).toHaveLength(15);
		expect(h.messages()).toContain(name(50));
	});

	it.each([
		["stays for as long as somebody reads it", true, names(1)],
		["goes once nobody has read it for ninety days", false, []],
	])("%s", async (_what, reads, left) => {
		const h = await listed();
		expect(await h.open()).toBe(true);
		for (let day = 0; day < 95; day++) {
			h.clock.advance(DAY);
			await h.idle();
			if (reads) h.services.opened?.(h.id);
			await h.idle();
		}
		expect(h.texts()).toEqual(left);
		// By now the mail is older than the days of history that the owner chose.
		expect(await h.open()).toBe(true);
		expect(h.texts()).toEqual(names(1));
	});

	it.each(["the request", "the service"])("is no longer waited for after %s ended", async (end) => {
		const h = await listed();
		const text = held(h.gmail.text);
		h.gmail.texts.push(text.answer);
		const request = new AbortController();
		const opened = h.services.open?.(h.id, request.signal);
		await h.until(() => expect(text.signals).toHaveLength(1));
		if (end === "the request") request.abort();
		else await h.services.close();
		expect(await opened).toBe(false);
		// The fetch itself goes on for the next one who asks, unless the service has ended.
		const goesOn = end === "the request";
		expect(text.signals.map(({ aborted }) => aborted)).toEqual([!goesOn]);
		text.give();
		await h.until(() => expect(h.texts()).toEqual(goesOn ? names(1) : []));
	});
});

describe("the end of the service", () => {
	it("cuts a page that is being asked for, and writes nothing afterwards", async () => {
		const h = await harness();
		h.connect();
		const first = held(page("gh1.p.100", [h.mail(1)]));
		h.gmail.pages.push(first.answer);
		const services = h.start();
		await h.idle();
		expect(first.signals.map(({ aborted }) => aborted)).toEqual([false]);
		await services.close();
		expect(first.signals.map(({ aborted }) => aborted)).toEqual([true]);
		expect([h.gmail.live.size, h.gmail.attached.size]).toEqual([0, 0]);
		const changes = h.changes();
		first.give();
		services.wake();
		await h.pass(5 * MINUTE);
		expect([h.changes(), h.gmail.calls.length, h.messages()]).toEqual([changes, 1, []]);
	});

	it("cuts a text that is half saved, and keeps nothing of it", async () => {
		const h = await harness();
		h.connect();
		h.gmail.pages.push(page("gh1.p.100", [h.mail(1)]));
		const rest = Promise.withResolvers<void>();
		const saving: Promise<unknown>[] = [];
		h.gmail.texts.push((call) => {
			const saved = call.save(Buffer.alloc(3 * RAW_CONTENT_CHUNK_BYTES, "a"), rest.promise);
			saving.push(saved);
			return saved;
		});
		const services = h.start();
		await h.until(() => expect(rawRows(h.session)).toEqual([1, 1, 0]));
		await services.close();
		expect(rawRows(h.session)).toEqual([0, 0, 0]);
		const changes = h.changes();
		rest.resolve();
		expect((await Promise.allSettled(saving)).map(({ status }) => status)).toEqual(["rejected"]);
		await h.pass(5 * MINUTE);
		expect([h.changes(), h.texts()]).toEqual([changes, []]);
	});

	it("waits for the processes, comes once and leaves the session's vault alone", async () => {
		const h = await harness();
		h.connect();
		h.start();
		await h.idle();
		const [process] = h.gmail.live;
		const gone = Promise.withResolvers<void>();
		const retire = vi.spyOn(process ?? expect.unreachable(), "retire");
		retire.mockImplementation(async () => {
			await gone.promise;
			return { processes: 1, cleanupFailures: 0 };
		});
		const destroy = vi.spyOn(CredentialVault.prototype, "destroy");
		const ended = vi.fn();
		const stops = [h.service().stop(), h.service().stop()];
		void Promise.all(stops).then(ended);
		await h.idle();
		expect([retire.mock.calls.length, ended.mock.calls.length]).toEqual([1, 0]);
		gone.resolve();
		await h.idle();
		expect(ended).toHaveBeenCalledOnce();
		expect(destroy).not.toHaveBeenCalled();
	});
});
