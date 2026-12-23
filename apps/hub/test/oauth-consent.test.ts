import {
	createServer,
	type IncomingHttpHeaders,
	type IncomingMessage,
	type Server,
	type ServerResponse,
	request as send,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { McpScope } from "@draftyak/protocol/mcp/scopes";
import { Ulid } from "@draftyak/protocol/scalars";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type ConsentInteraction,
	type ConsentInteractions,
	type ConsentResult,
	type ConsentScopes,
	createConsentRoutes,
} from "../src/oauth-as/consent/routes.ts";
import {
	type ConsentApproval,
	type ConsentCounters,
	type ConsentCounts,
	type ConsentDecision,
	ConsentDecisionError,
	ConsentDecisions,
	type ConsentFacts,
	ConsentState,
	type ConsentView,
	memoryConsentCounters,
} from "../src/oauth-as/consent/state.ts";

const START = 1_766_000_000_000;
const MINUTE = 60_000;
const DAY = 86_400_000;
const LIFETIME = 10 * MINUTE;
type Waiting = Extract<ConsentView, { state: "pending" }>;

function fakeClock() {
	let wall = START;
	let mono = 5_000;
	return {
		wallMs: () => wall,
		monotonicMs: () => mono,
		pass(ms: number) {
			wall += ms;
			mono += ms;
		},
		/** Moves the wall clock alone, as setting it does. */
		set(ms: number) {
			wall += ms;
		},
	};
}

const facts: ConsentFacts = {
	clientId: "https://client.example/metadata.json",
	clientName: "Example client",
	redirectHost: "client.example",
	loopbackOnly: false,
	scopes: ["inbox:read", "inbox:organize"],
	requesterIp: "203.0.113.7",
	userAgent: "ExampleBrowser/1.0",
};
const grant = () => ({ owner: "owner-1", grantId: "grant-1" });
const wrong = (code: string) => String((Number(code) + 1) % 100).padStart(2, "0");
/** Admits everything, to reach what the request limits otherwise keep out of reach. */
const forgetful: ConsentCounters = {
	read: () => ({ requests: [], denialsInARow: 0, pausedUntil: 0 }),
	write: () => undefined,
};

function bench(
	options: {
		clock?: ReturnType<typeof fakeClock>;
		counters?: ConsentCounters;
		announce?: (id: string) => void;
	} = {},
) {
	const { clock = fakeClock(), counters = memoryConsentCounters(), announce } = options;
	const decisions = new ConsentDecisions();
	const announced: string[] = [];
	const state = new ConsentState({
		decisions,
		counters,
		clock,
		announce: (id) => {
			announce?.(id);
			announced.push(id);
		},
	});
	let opened = 0;
	const open = (uid?: string): ConsentView => {
		opened += 1;
		return state.open(uid ?? `uid-${opened}`, clock.wallMs() + LIFETIME, facts);
	};
	const ask = (uid?: string): Waiting => {
		const view = open(uid);
		if (view.state !== "pending") throw new Error(`Expected a waiting request, got ${view.state}`);
		return view;
	};
	const deny = ({ request }: Waiting) => state.decide(decisions.deny(request.id));
	const approve = ({ request, code }: Waiting, over: Partial<ConsentApproval> = {}) =>
		state.decide(
			decisions.approve({ id: request.id, code, scopes: ["inbox:read"], grant, ...over }),
		);
	return { clock, state, decisions, announced, open, ask, deny, approve };
}

describe("consent request limits", () => {
	it("asks the owner three times a minute", () => {
		const { clock, open, announced } = bench();
		const states = (count: number) => Array.from({ length: count }, () => open().state);
		expect(states(4)).toEqual(["pending", "pending", "pending", "refused"]);
		clock.pass(MINUTE - 1);
		expect(states(1)).toEqual(["refused"]);
		clock.pass(1);
		expect(states(4)).toEqual(["pending", "pending", "pending", "refused"]);
		expect(announced).toHaveLength(6);
	});

	it("asks the owner twenty times a day", () => {
		const { clock, open } = bench();
		for (let count = 0; count < 20; count++) {
			expect(open().state).toBe("pending");
			clock.pass(MINUTE);
		}
		expect(open().state).toBe("refused");
		clock.pass(DAY - 20 * MINUTE - 1);
		expect(open().state).toBe("refused");
		clock.pass(1);
		expect(open().state).toBe("pending");
		expect(open().state).toBe("refused");
	});

	it("stops asking for fifteen minutes after five denials in a row", () => {
		const { clock, open, ask, deny } = bench();
		for (let count = 0; count < 5; count++) {
			clock.pass(MINUTE);
			expect(deny(ask())).toBe("denied");
		}
		clock.pass(15 * MINUTE - 1);
		expect(open().state).toBe("refused");
		clock.pass(1);
		expect(open().state).toBe("pending");
	});

	it("counts the denials from none again after a pause", () => {
		const { clock, open, ask, deny } = bench();
		for (let count = 0; count < 5; count++) {
			clock.pass(MINUTE);
			deny(ask());
		}
		clock.pass(15 * MINUTE);
		for (let count = 0; count < 4; count++) {
			deny(ask());
			clock.pass(MINUTE);
		}
		expect(open().state).toBe("pending");
	});

	it("counts a wrong code as a denial and starts again after an approval", () => {
		const { clock, open, ask, approve } = bench();
		const mistype = () => {
			clock.pass(MINUTE);
			const view = ask();
			expect(approve(view, { code: wrong(view.code) })).toBe("denied");
		};
		for (let count = 0; count < 4; count++) mistype();
		clock.pass(MINUTE);
		expect(approve(ask())).toBe("approved");
		for (let count = 0; count < 5; count++) mistype();
		clock.pass(MINUTE);
		expect(open().state).toBe("refused");
	});

	it("keeps the limits over a restart when the counts are kept", () => {
		const clock = fakeClock();
		const counters = memoryConsentCounters();
		const before = bench({ clock, counters });
		for (let count = 0; count < 3; count++) before.ask();
		expect(bench({ clock, counters }).open().state).toBe("refused");
		expect(bench({ clock }).open().state).toBe("pending");
	});

	it("does not lift the minute limit when the clock is set back", () => {
		const { clock, open, ask } = bench();
		for (let count = 0; count < 3; count++) ask();
		clock.set(-DAY);
		expect(open().state).toBe("refused");
		clock.pass(MINUTE - 1);
		expect(open().state).toBe("refused");
		clock.pass(1);
		expect(open().state).toBe("pending");
	});

	it("does not lift the pause when the clock is set back", () => {
		const { clock, open, ask, deny } = bench();
		for (let count = 0; count < 5; count++) {
			clock.pass(MINUTE);
			deny(ask());
		}
		clock.set(-DAY);
		expect(open().state).toBe("refused");
		clock.pass(15 * MINUTE - 1);
		expect(open().state).toBe("refused");
		clock.pass(1);
		expect(open().state).toBe("pending");
	});

	it("can keep the pause on for as long as the clock went back, but no longer", () => {
		const { clock, open, ask, deny } = bench();
		for (let count = 0; count < 5; count++) {
			clock.pass(MINUTE);
			deny(ask());
		}
		clock.set(-10 * MINUTE);
		clock.pass(25 * MINUTE - 1);
		expect(open().state).toBe("refused");
		clock.pass(1);
		expect(open().state).toBe("pending");
	});

	const damaged: { what: string; counts: ConsentCounts }[] = [
		{ what: "a time", counts: { requests: [Number.NaN], denialsInARow: 0, pausedUntil: 0 } },
		{ what: "the denials", counts: { requests: [], denialsInARow: -1, pausedUntil: 0 } },
		{ what: "the pause", counts: { requests: [], denialsInARow: 0, pausedUntil: Number.NaN } },
	];
	it.each(damaged)("asks nobody when the counts are damaged: $what", ({ counts }) => {
		const { open, announced } = bench({ counters: { ...forgetful, read: () => counts } });
		expect(() => open()).toThrow("Consent counts are damaged");
		expect(announced).toEqual([]);
	});

	it("asks nobody while the counts can't be kept", () => {
		const counters = memoryConsentCounters();
		const write = vi.spyOn(counters, "write").mockImplementationOnce(() => {
			throw new Error("store closed");
		});
		const { open, announced } = bench({ counters });
		expect(() => open("one")).toThrow("store closed");
		expect(announced).toEqual([]);
		expect(open("one").state).toBe("pending");
		expect(write).toHaveBeenCalledTimes(2);
	});

	it("holds 256 entries and makes room by dropping the oldest refused one", () => {
		const { state, open } = bench();
		for (let count = 0; count < 256; count++) open(`uid-${count}`);
		expect(state.view("uid-2")?.state).toBe("pending");
		expect(state.view("uid-3")?.state).toBe("refused");
		expect(open("one more").state).toBe("refused");
		expect(state.view("uid-0")?.state).toBe("pending");
		expect(state.view("uid-3")).toBeUndefined();
		expect(state.view("uid-4")?.state).toBe("refused");
		expect(state.view("one more")?.state).toBe("refused");
	});

	it("still asks the owner after any number of refused sign-ins have finished", () => {
		const { clock, state, open } = bench();
		for (let count = 0; count < 300; count++) {
			open(`uid-${count}`);
			state.finish(`uid-${count}`);
		}
		clock.pass(MINUTE);
		expect(open("mine").state).toBe("pending");
	});

	it("refuses and forgets a request when nothing can make room", () => {
		const { state, open, ask, deny, announced } = bench({ counters: forgetful });
		for (let count = 0; count < 256; count++) deny(ask());
		expect(open("one more").state).toBe("refused");
		expect(state.view("one more")).toBeUndefined();
		expect(announced).toHaveLength(256);
	});
});

describe("consent requests", () => {
	it("tells the desktops an id, and gives them a record without the code", () => {
		const { state, ask, announced } = bench();
		const { request, code, csrf } = ask("one");
		expect(announced).toEqual([request.id]);
		expect(Ulid.safeParse(request.id).success).toBe(true);
		const record = state.pending(request.id);
		expect(record).toStrictEqual({
			...facts,
			id: request.id,
			preselected: ["inbox:read"],
			requestedAt: START,
			expiresAt: START + LIFETIME,
		});
		for (const value of Object.values(record ?? {}))
			expect([code, csrf, "one"]).not.toContain(value);
		expect([record, record?.scopes, record?.preselected].every(Object.isFrozen)).toBe(true);
	});

	it("keeps nothing about the client of a refused request", () => {
		const { state, open, ask } = bench();
		for (let count = 0; count < 3; count++) ask();
		const refused = { state: "refused", csrf: expect.any(String) };
		expect(open("refused")).toStrictEqual(refused);
		expect(state.view("refused")).toStrictEqual(refused);
		expect(state.finish("refused")).toStrictEqual({ state: "refused" });
		expect(state.finish("refused")).toBeUndefined();
		expect(open("refused")).toStrictEqual({ state: "gone" });
	});

	it("asks once for an interaction, however often its page is loaded", () => {
		const { state, open, ask, announced } = bench();
		const view = ask("one");
		expect(open("one")).toBe(view);
		expect(state.view("one")).toBe(view);
		expect(open("two").state).toBe("pending");
		expect(open("three").state).toBe("pending");
		expect(announced).toHaveLength(3);
	});

	it("never shows one code for two waiting requests", () => {
		const { open, ask } = bench({ counters: forgetful });
		const codes = Array.from({ length: 100 }, () => ask().code);
		expect(new Set(codes).size).toBe(100);
		expect(codes.filter((code) => !/^[0-9]{2}$/.test(code))).toEqual([]);
		expect(open().state).toBe("refused");
	});

	it("forgets a request it could not tell the desktops about, and does not count it", () => {
		const announce = vi.fn<(id: string) => void>();
		const { state, open } = bench({ announce });
		expect(open().state).toBe("pending");
		announce.mockImplementation(() => {
			throw new Error("feed closed");
		});
		for (let count = 0; count < 3; count++) {
			expect(() => open("one")).toThrow("feed closed");
			expect(state.view("one")).toBeUndefined();
		}
		announce.mockImplementation(() => undefined);
		expect(open("one").state).toBe("pending");
		expect(open().state).toBe("pending");
		expect(open().state).toBe("refused");
	});

	it("ends a request with its interaction, whichever clock gets there first", () => {
		const { clock, state, ask, approve } = bench();
		const one = ask("one");
		clock.pass(LIFETIME - 1);
		expect(state.status("one", one.csrf)).toBe("pending");
		clock.pass(1);
		expect(state.status("one", one.csrf)).toBeUndefined();
		expect(state.pending(one.request.id)).toBeUndefined();
		expect(approve(one)).toBeUndefined();
		expect(state.finish("one")).toBeUndefined();

		ask("two");
		clock.set(-LIFETIME);
		clock.pass(LIFETIME);
		expect(state.view("two")).toBeUndefined();

		ask("three");
		clock.set(LIFETIME);
		expect(state.view("three")).toBeUndefined();
	});

	it("asks nobody for an interaction that has already ended", () => {
		const { clock, state, announced } = bench();
		expect(state.open("late", clock.wallMs(), facts)).toStrictEqual({ state: "gone" });
		expect(state.open("broken", Number.NaN, facts)).toStrictEqual({ state: "gone" });
		expect(announced).toEqual([]);
	});

	it("gives the state only for the page's own token", () => {
		const { state, ask } = bench();
		const { csrf } = ask("one");
		const other = ask("two").csrf;
		for (const token of [undefined, "", csrf.slice(1), `${csrf}A`, csrf.toLowerCase(), other])
			expect(state.status("one", token)).toBeUndefined();
		expect(state.status("one", csrf)).toBe("pending");
	});
});

describe("consent decisions", () => {
	it("takes only what its own verifier made, and each of those once", () => {
		const { state, decisions, ask } = bench();
		const { request, code } = ask("one");
		const approval: ConsentApproval = { id: request.id, code, scopes: ["inbox:read"], grant };
		const real = decisions.approve(approval);
		const forged: unknown[] = [
			true,
			"approved",
			null,
			undefined,
			approval,
			{ ...real },
			Object.freeze(Object.create(null)),
			new Proxy(real, {}),
			new ConsentDecisions().approve(approval),
		];
		for (const decision of forged)
			expect(() => state.decide(decision as ConsentDecision)).toThrow(ConsentDecisionError);
		expect(state.pending(request.id)).toBe(request);
		expect(state.decide(real)).toBe("approved");
		expect(() => state.decide(real)).toThrow(ConsentDecisionError);
	});

	it("ends a request for good at a wrong code, and stores no grant", () => {
		const { state, ask, approve } = bench();
		const store = vi.fn(grant);
		const view = ask("one");
		expect(approve(view, { code: wrong(view.code), grant: store })).toBe("denied");
		expect(state.pending(view.request.id)).toBeUndefined();
		expect(approve(view, { grant: store })).toBeUndefined();
		expect(store).not.toHaveBeenCalled();
		expect(state.finish("one")).toStrictEqual({ state: "denied" });
	});

	const unasked: { scopes: McpScope[] }[] = [
		{ scopes: [] },
		{ scopes: ["drafts:write"] },
		{ scopes: ["inbox:read", "outbox:propose"] },
	];
	it.each(unasked)(
		"ends a request approved for $scopes, which it did not ask for",
		({ scopes }) => {
			const { state, ask, approve } = bench();
			const store = vi.fn(grant);
			expect(approve(ask("one"), { scopes, grant: store })).toBe("denied");
			expect(store).not.toHaveBeenCalled();
			expect(state.finish("one")).toStrictEqual({ state: "denied" });
		},
	);

	it("hands an approval over once and never asks for that interaction again", () => {
		const { state, open, ask, approve, announced } = bench();
		const view = ask("one");
		expect(state.finish("one")).toStrictEqual({ state: "pending" });
		expect(approve(view, { scopes: ["inbox:organize", "inbox:read"] })).toBe("approved");
		expect(state.view("one")).toStrictEqual({ state: "approved", csrf: view.csrf });
		expect(state.status("one", view.csrf)).toBe("approved");
		expect(state.finish("one")).toStrictEqual({
			state: "approved",
			owner: "owner-1",
			grantId: "grant-1",
			scopes: ["inbox:read", "inbox:organize"],
		});
		expect(state.finish("one")).toBeUndefined();
		expect(state.status("one", view.csrf)).toBeUndefined();
		expect(open("one")).toStrictEqual({ state: "gone" });
		expect(announced).toHaveLength(1);
	});

	it("never asks again for an interaction that was denied and has finished", () => {
		const { state, open, ask, deny, announced } = bench();
		deny(ask("one"));
		expect(state.finish("one")).toStrictEqual({ state: "denied" });
		expect(open("one")).toStrictEqual({ state: "gone" });
		expect(announced).toHaveLength(1);
	});

	it("keeps a request waiting when its grant can't be stored", () => {
		const { state, ask, approve } = bench();
		const view = ask("one");
		const busy = () => {
			throw new Error("store busy");
		};
		expect(() => approve(view, { grant: busy })).toThrow("store busy");
		expect(state.status("one", view.csrf)).toBe("pending");
		expect(approve(view)).toBe("approved");
	});

	it("does not approve a request that ends while its grant is stored", () => {
		const { clock, state, ask, approve } = bench();
		const slow = () => {
			clock.pass(LIFETIME);
			return grant();
		};
		expect(approve(ask("one"), { grant: slow })).toBeUndefined();
		expect(state.finish("one")).toBeUndefined();
	});

	it("ends a denied request even when the denial can't be counted", () => {
		const counters = memoryConsentCounters();
		const { state, ask, approve } = bench({ counters });
		const view = ask("one");
		vi.spyOn(counters, "write").mockImplementationOnce(() => {
			throw new Error("store closed");
		});
		expect(() => approve(view, { code: wrong(view.code) })).toThrow("store closed");
		expect(approve(view)).toBeUndefined();
		expect(state.finish("one")).toStrictEqual({ state: "denied" });
	});

	it("does not approve when the approval can't be counted", () => {
		const counters = memoryConsentCounters();
		const { state, ask, approve } = bench({ counters });
		const view = ask("one");
		vi.spyOn(counters, "write").mockImplementationOnce(() => {
			throw new Error("store closed");
		});
		expect(() => approve(view)).toThrow("store closed");
		expect(state.finish("one")).toStrictEqual({ state: "pending" });
	});
});

const CLIENT_ID = "https://client.example/metadata.json";
const CANARY = "canary-account@owner.example";
interface Answer {
	readonly status: number;
	readonly headers: IncomingHttpHeaders;
	readonly body: string;
}
const servers: Server[] = [];
afterEach(async () => {
	for (const server of servers.splice(0)) {
		const closed = new Promise<void>((resolve) => server.close(() => resolve()));
		server.closeAllConnections();
		await closed;
	}
});

/** The routes on a real server, with a stand-in provider that knows a browser by its cookie. */
async function hub() {
	const { clock, state, decisions, announced } = bench();
	const sessions = new Map<string, ConsentInteraction>();
	const finished: { readonly result: ConsentResult; readonly scopes: ConsentScopes }[] = [];
	const sessionOf = (request: IncomingMessage) => sessions.get(request.headers.cookie ?? "");
	const interactions: ConsentInteractions = {
		find: async (request) => sessionOf(request),
		client: async (id) =>
			id === CLIENT_ID
				? { name: "Example client", redirectUris: ["https://client.example/callback"] }
				: undefined,
		finish: async (request, _response, result, scopes) => {
			finished.push({ result, scopes });
			return `https://hub.example/oauth/authorize/${sessionOf(request)?.uid}`;
		},
	};
	const listener: { requesterIp: string | undefined } = { requesterIp: "203.0.113.7" };
	const routes = createConsentRoutes({ state, interactions });
	const served: Promise<void>[] = [];
	const server = createServer((request, response) => {
		served.push(routes(request, response, listener.requesterIp));
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;

	const get = (path: string, headers: Record<string, string> = {}, method = "GET") =>
		new Promise<Answer>((resolve, reject) => {
			const options = { host: "127.0.0.1", port, path, method, headers, agent: false };
			const sent = send(options, (response) => {
				let body = "";
				response.setEncoding("utf8");
				response.on("data", (text: string) => {
					body += text;
				});
				response.on("error", reject);
				response.on("end", () =>
					resolve({ status: response.statusCode ?? 0, headers: response.headers, body }),
				);
			});
			sent.on("error", reject);
			sent.end();
		});
	let started = 0;
	/** What the provider does before it sends a browser here. */
	const start = (over: Partial<ConsentInteraction> = {}) => {
		started += 1;
		const uid = `uid_${started}-A`;
		const cookie = `_interaction=signed-${started}`;
		sessions.set(cookie, {
			uid,
			expiresAt: clock.wallMs() + LIFETIME,
			clientId: CLIENT_ID,
			redirectUri: "https://client.example/callback",
			scopes: ["inbox:read", "inbox:organize"],
			...over,
		});
		return { uid, cookie, path: `/oauth/interaction/${uid}` };
	};
	type SignIn = ReturnType<typeof start>;
	const load = async ({ path, cookie }: SignIn) => {
		const answer = await get(path, { cookie });
		const csrf = /data-csrf="([^"]+)"/.exec(answer.body)?.[1] ?? "";
		const code = /id="code">([0-9]{2})</.exec(answer.body)?.[1] ?? "";
		return { ...answer, csrf, code, id: announced.at(-1) ?? "" };
	};
	const poll = ({ path, cookie }: SignIn, csrf: string) =>
		get(`${path}/status`, { cookie, "x-draftyak-csrf": csrf });
	const finish = ({ path, cookie }: SignIn) => get(`${path}/finish`, { cookie });
	const approve = (page: { id: string; code: string }, over: Partial<ConsentApproval> = {}) => {
		const { id, code } = page;
		return state.decide(decisions.approve({ id, code, scopes: ["inbox:read"], grant, ...over }));
	};
	const deny = ({ id }: { id: string }) => state.decide(decisions.deny(id));
	return {
		clock,
		state,
		announced,
		interactions,
		finished,
		listener,
		served,
		get,
		start,
		load,
		poll,
		finish,
		approve,
		deny,
	};
}

const closedPolicy =
	"default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const closedHeaders = {
	"cache-control": "no-store",
	"content-security-policy": closedPolicy,
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
	"x-frame-options": "DENY",
};

describe("consent routes", () => {
	it("shows the request, asks once, and lets the browser finish once", async () => {
		const { start, load, poll, finish, approve, announced, finished } = await hub();
		const signIn = start();
		const page = await load(signIn);
		expect(page.status).toBe(200);
		expect(page.headers).toMatchObject({
			...closedHeaders,
			"content-type": "text/html; charset=utf-8",
			"content-security-policy": expect.stringMatching(
				/^default-src 'none'; script-src 'sha256-[A-Za-z0-9+/]{43}='; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'$/,
			),
		});
		for (const text of ["Example client", "client.<wbr>example", "inbox:read", "inbox:organize"])
			expect(page.body).toContain(text);
		expect((await load(signIn)).body).toBe(page.body);
		expect(announced).toHaveLength(1);

		expect(await poll(signIn, page.csrf)).toMatchObject({
			status: 200,
			headers: { ...closedHeaders, "content-type": "application/json" },
			body: '{"state":"pending"}',
		});
		expect(await finish(signIn)).toMatchObject({ status: 409, headers: closedHeaders });
		expect(finished).toEqual([]);

		expect(approve(page)).toBe("approved");
		expect((await poll(signIn, page.csrf)).body).toBe('{"state":"approved"}');
		expect(await finish(signIn)).toMatchObject({
			status: 303,
			headers: { ...closedHeaders, location: `/oauth/authorize/${signIn.uid}` },
			body: "",
		});
		expect(finished).toEqual([
			{
				result: {
					login: { accountId: "owner-1", remember: false },
					consent: { grantId: "grant-1" },
				},
				scopes: { granted: ["inbox:read"], rejected: ["inbox:organize"] },
			},
		]);
		expect(await finish(signIn)).toMatchObject({ status: 410, headers: closedHeaders });
		expect(await load(signIn)).toMatchObject({ status: 410, headers: closedHeaders });
		expect(announced).toHaveLength(1);
		expect(finished).toHaveLength(1);
	});

	it("gives nothing to another browser, and is not disturbed by it", async () => {
		const { get, start, load, poll, finish, approve, finished } = await hub();
		const mine = start();
		const theirs = start();
		const page = await load(mine);
		const { csrf } = page;
		const other = await load(theirs);
		const token = { "x-draftyak-csrf": csrf };
		const status = `${mine.path}/status`;
		for (const cookie of [undefined, theirs.cookie, "_interaction=forged"]) {
			const headers: Record<string, string> = cookie === undefined ? {} : { cookie };
			for (const path of [mine.path, `${mine.path}/finish`])
				expect(await get(path, headers)).toMatchObject({ status: 400, headers: closedHeaders });
			expect(await get(status, { ...headers, ...token })).toMatchObject({
				status: 403,
				headers: closedHeaders,
				body: '{"error":"forbidden"}',
			});
		}
		expect((await get(status, { cookie: mine.cookie })).status).toBe(403);
		expect((await poll(mine, other.csrf)).status).toBe(403);
		expect((await poll(mine, csrf)).body).toBe('{"state":"pending"}');

		expect(approve({ id: other.id, code: page.code })).toBe("denied");
		expect((await poll(mine, csrf)).body).toBe('{"state":"pending"}');
		expect(finished).toEqual([]);
		expect((await finish(mine)).status).toBe(409);
	});

	it("does not let another browser take an approval", async () => {
		const { get, start, load, finish, approve, finished } = await hub();
		const mine = start();
		const theirs = start();
		approve(await load(mine));
		const others: Record<string, string>[] = [{}, { cookie: theirs.cookie }];
		for (const headers of others)
			expect((await get(`${mine.path}/finish`, headers)).status).toBe(400);
		expect(finished).toEqual([]);
		expect((await finish(mine)).status).toBe(303);
	});

	it.each(["HEAD", "POST", "PUT", "DELETE", "OPTIONS"])(
		"refuses %s on every step and does nothing",
		async (method) => {
			const { get, start, load, finish, approve, announced, finished } = await hub();
			const signIn = start();
			const headers = { cookie: signIn.cookie };
			const refused = { status: 405, headers: { ...closedHeaders, allow: "GET" }, body: "" };
			expect(await get(signIn.path, headers, method)).toMatchObject(refused);
			expect(announced).toEqual([]);
			approve(await load(signIn));
			for (const step of ["", "/status", "/finish"])
				expect(await get(`${signIn.path}${step}`, headers, method)).toMatchObject(refused);
			expect(finished).toEqual([]);
			expect((await finish(signIn)).status).toBe(303);
		},
	);

	it("hands the result over once when two finishes arrive together", async () => {
		const { interactions, start, load, finish, approve, finished } = await hub();
		const signIn = start();
		approve(await load(signIn));
		const store = interactions.finish;
		const gate = Promise.withResolvers<void>();
		interactions.finish = async (...args) => {
			const address = await store(...args);
			await gate.promise;
			return address;
		};
		const first = finish(signIn);
		await vi.waitFor(() => expect(finished).toHaveLength(1), { timeout: 10_000 });
		expect((await finish(signIn)).status).toBe(410);
		gate.resolve();
		expect((await first).status).toBe(303);
		expect(finished).toHaveLength(1);
	});

	const handedOver: { outcome: string; result: object }[] = [
		{ outcome: "approved", result: { consent: { grantId: "grant-1" } } },
		{ outcome: "denied", result: { error: "access_denied" } },
		{ outcome: "refused", result: { error: "temporarily_unavailable" } },
	];
	it.each(handedOver)(
		"hands over exactly once that it was $outcome when a reload follows a failed provider",
		async ({ outcome, result }) => {
			const { interactions, start, load, finish, approve, deny, finished } = await hub();
			const before = outcome === "refused" ? 3 : 0;
			for (let count = 0; count < before; count++) await load(start());
			const signIn = start();
			const page = await load(signIn);
			if (outcome === "approved") approve(page);
			if (outcome === "denied") deny(page);
			const store = interactions.finish;
			interactions.finish = async () => {
				throw new Error("store busy");
			};
			const failed = await finish(signIn);
			expect(failed.status).toBe(503);
			expect(failed.body).toContain("Reload this page to try again");
			interactions.finish = store;

			expect((await load(signIn)).status).toBe(200);
			expect((await finish(signIn)).status).toBe(303);
			expect((await finish(signIn)).status).toBe(410);
			expect(finished).toMatchObject([{ result }]);
		},
	);

	it("tells the client when the owner said no, and when nobody was asked", async () => {
		const { start, load, poll, finish, approve, deny, announced, finished } = await hub();
		const denied = start();
		deny(await load(denied));
		const mistyped = start();
		const page = await load(mistyped);
		expect(approve({ id: page.id, code: wrong(page.code) })).toBe("denied");
		expect(approve(page)).toBeUndefined();
		await load(start());
		const refused = start();
		const over = await load(refused);
		expect(over.body).toContain("Too many sign-in requests");
		expect(over.body).not.toContain("Example client");
		expect(over.code).toBe("");
		expect((await poll(refused, over.csrf)).body).toBe('{"state":"refused"}');
		expect(announced).toHaveLength(3);

		for (const signIn of [denied, mistyped, refused]) {
			const location = `/oauth/authorize/${signIn.uid}`;
			expect(await finish(signIn)).toMatchObject({ status: 303, headers: { location } });
			expect((await finish(signIn)).status).toBe(410);
		}
		const scopes = { granted: [], rejected: ["inbox:read", "inbox:organize"] };
		const error_description = expect.any(String);
		expect(finished).toEqual([
			{ result: { error: "access_denied", error_description }, scopes },
			{ result: { error: "access_denied", error_description }, scopes },
			{ result: { error: "temporarily_unavailable", error_description }, scopes },
		]);
	});

	it("never grants openid or a scope it does not know", async () => {
		const { state, start, load, finish, approve, finished } = await hub();
		const asked = ["openid", "outbox:propose", "inbox:read", "offline_access", "inbox:read"];
		const signIn = start({ scopes: asked });
		const page = await load(signIn);
		expect(state.pending(page.id)?.scopes).toEqual(["inbox:read", "outbox:propose"]);
		expect(page.body).not.toContain("openid");
		approve(page);
		await finish(signIn);
		expect(finished[0]?.scopes).toEqual({
			granted: ["inbox:read"],
			rejected: ["openid", "outbox:propose", "offline_access"],
		});
	});

	const unaskable: { what: string; over: Partial<ConsentInteraction> }[] = [
		{ what: "from an unknown client", over: { clientId: "https://unknown.example/client.json" } },
		{ what: "for no scope it knows", over: { scopes: ["openid", "mail"] } },
		{ what: "of an app's own scheme", over: { redirectUri: "com.example.app:/callback" } },
		{
			what: "of an app's own scheme that names a host",
			over: { redirectUri: "com.example.app://client.example/callback" },
		},
		{
			what: "with a redirect host longer than a name can be",
			over: { redirectUri: `https://${"a".repeat(239)}.client.example/callback` },
		},
	];
	it.each(unaskable)("gives a request $what back without asking anyone", async ({ over }) => {
		const { start, load, announced, finished } = await hub();
		const signIn = start(over);
		expect(await load(signIn)).toMatchObject({
			status: 303,
			headers: { ...closedHeaders, location: `/oauth/authorize/${signIn.uid}` },
		});
		expect(finished).toEqual([
			{
				result: { error: "access_denied", error_description: expect.any(String) },
				scopes: { granted: [], rejected: over.scopes ?? ["inbox:read", "inbox:organize"] },
			},
		]);
		expect(announced).toEqual([]);
	});

	it("shows a redirect host whole, up to the longest a name can be", async () => {
		const { state, start, load } = await hub();
		const host = `${"a".repeat(238)}.client.example:8443`;
		const page = await load(start({ redirectUri: `https://${host}/callback` }));
		expect(page.body.replaceAll("<wbr>", "")).toContain(`<bdi>${host}</bdi>`);
		expect(state.pending(page.id)?.redirectHost).toBe(host);
	});

	it("keeps the browser on this hub when it resumes the sign-in", async () => {
		const { interactions, start, load, finish, approve } = await hub();
		const resume = async (address: string) => {
			interactions.finish = async () => address;
			const signIn = start();
			approve(await load(signIn));
			return finish(signIn);
		};
		const elsewhere = await resume("https://elsewhere.example/oauth/authorize/uid?next=//x");
		expect(elsewhere).toMatchObject({ status: 303, headers: { location: "/oauth/authorize/uid" } });
		for (const address of ["https://hub.example//elsewhere.example/", "javascript:alert(1)"]) {
			const answer = await resume(address);
			expect(answer.status).toBe(503);
			expect(answer.headers.location).toBeUndefined();
		}
	});

	it("never lets an account out, on any route or in any state", async () => {
		const { interactions, get, start, load, poll, finish, approve, deny, finished } = await hub();
		const { find, client } = interactions;
		const known = { accountId: CANARY, session: { accounts: [CANARY] } };
		interactions.find = async (request, response) => {
			const found = await find(request, response);
			return found && { ...found, ...known };
		};
		interactions.client = async (id) => {
			const found = await client(id);
			return found && { ...found, ...known };
		};
		const waiting = start();
		const approved = start();
		const denied = start();
		const refused = start();
		const pages = [
			await load(waiting),
			await load(approved),
			await load(denied),
			await load(refused),
		] as const;
		expect(approve(pages[1], { grant: () => ({ owner: CANARY, grantId: CANARY }) })).toBe(
			"approved",
		);
		expect(deny(pages[2])).toBe("denied");

		const answers: Answer[] = [...pages];
		const visit = async (signIn: typeof waiting, csrf: string) => {
			const three = [await load(signIn), await poll(signIn, csrf), await finish(signIn)];
			answers.push(...three);
			return three.map(({ status }) => status);
		};
		expect(await visit(waiting, pages[0].csrf)).toEqual([200, 200, 409]);
		expect(await visit(approved, pages[1].csrf)).toEqual([200, 200, 303]);
		expect(await visit(approved, pages[1].csrf)).toEqual([410, 403, 410]);
		expect(await visit(denied, pages[2].csrf)).toEqual([200, 200, 303]);
		expect(await visit(refused, pages[3].csrf)).toEqual([200, 200, 303]);
		for (const step of ["", "/status", "/finish"])
			answers.push(
				await get(`${waiting.path}${step}`),
				await get(`${waiting.path}${step}`, {}, "HEAD"),
			);

		expect(JSON.stringify(finished)).toContain(CANARY);
		expect(JSON.stringify(answers).replaceAll("<wbr>", "")).not.toContain(CANARY);
	});

	it("answers 503 without details when the provider fails", async () => {
		const { interactions, start, load, poll, finish, approve, announced } = await hub();
		const { client } = interactions;
		const fail = async () => {
			throw new Error("private detail");
		};
		const signIn = start();
		interactions.client = fail;
		const answers: Answer[] = [await load(signIn)];
		expect(announced).toEqual([]);
		interactions.client = client;
		const page = await load(signIn);
		approve(page);
		interactions.finish = fail;
		answers.push(await finish(signIn));
		interactions.find = fail;
		answers.push(await load(signIn), await finish(signIn), await poll(signIn, page.csrf));
		for (const answer of answers) {
			expect(answer).toMatchObject({ status: 503, headers: closedHeaders });
			expect(answer.body).not.toContain("private detail");
		}
		expect(answers.at(-1)?.body).toBe('{"error":"unavailable"}');
	});

	const early: { what: string; status?: number; end: (response: ServerResponse) => void }[] = [
		{
			what: "listener has answered",
			status: 408,
			end: (response) => response.writeHead(408).end(),
		},
		{ what: "connection has closed", end: (response) => response.destroy() },
	];
	it.each(early)("keeps the outcome when the $what in the meantime", async ({ status, end }) => {
		const { interactions, served, get, start, load, finish, approve, finished } = await hub();
		const signIn = start();
		const page = await load(signIn);
		approve(page);
		const { find } = interactions;
		interactions.find = async (request, response) => {
			end(response);
			return find(request, response);
		};
		const headers = { cookie: signIn.cookie, "x-draftyak-csrf": page.csrf };
		for (const path of [signIn.path, `${signIn.path}/status`, `${signIn.path}/finish`]) {
			const answer = await get(path, headers).catch(() => undefined);
			expect(answer?.status).toBe(status);
		}
		await expect(Promise.all(served)).resolves.toHaveLength(4);

		interactions.find = find;
		expect((await finish(signIn)).status).toBe(303);
		expect(finished).toHaveLength(2);
		expect(finished[1]).toEqual(finished[0]);
	});

	it("records the requester as the listener saw it, and its browser cut short", async () => {
		const { state, listener, get, start, announced } = await hub();
		const visit = async (headers: Record<string, string>) => {
			const { path, cookie } = start();
			await get(path, { cookie, ...headers });
			return state.pending(announced.at(-1) ?? "");
		};
		expect(
			await visit({ "user-agent": "x".repeat(300), "x-forwarded-for": "198.51.100.9" }),
		).toMatchObject({
			clientId: CLIENT_ID,
			requesterIp: "203.0.113.7",
			userAgent: "x".repeat(256),
		});
		listener.requesterIp = undefined;
		expect(await visit({})).toMatchObject({ requesterIp: null, userAgent: null });
	});

	const redirects: { redirectUris: string[]; loopbackOnly: boolean }[] = [
		{ redirectUris: ["http://127.0.0.1:8123/cb", "http://localhost/cb"], loopbackOnly: true },
		{ redirectUris: ["http://[::1]/cb", "http://app.localhost./cb"], loopbackOnly: true },
		{ redirectUris: ["http://127.9.8.7/cb", "http://[::ffff:127.0.0.1]/cb"], loopbackOnly: true },
		{ redirectUris: ["http://127.0.0.1/cb", "https://client.example/cb"], loopbackOnly: false },
		{ redirectUris: ["http://localhost.example/cb"], loopbackOnly: false },
		{ redirectUris: ["http://10.0.0.1/cb"], loopbackOnly: false },
		{ redirectUris: [], loopbackOnly: false },
	];
	it.each(redirects)(
		"warns that any program could be asking only for loopback: $redirectUris",
		async ({ redirectUris, loopbackOnly }) => {
			const { state, interactions, start, load } = await hub();
			interactions.client = async () => ({ name: undefined, redirectUris });
			const page = await load(start({ redirectUri: "http://127.0.0.1:8123/cb" }));
			expect(state.pending(page.id)).toMatchObject({
				clientName: CLIENT_ID,
				redirectHost: "127.0.0.1:8123",
				loopbackOnly,
			});
			expect(page.body.includes('id="warning"')).toBe(loopbackOnly);
		},
	);

	it("keeps a cookie that the provider renews", async () => {
		const { interactions, start, load } = await hub();
		const { find } = interactions;
		interactions.find = async (request, response) => {
			response.setHeader("set-cookie", "_interaction=renewed; path=/oauth; httponly");
			return find(request, response);
		};
		const page = await load(start());
		expect(page.headers["set-cookie"]).toEqual(["_interaction=renewed; path=/oauth; httponly"]);
	});

	it("answers 410 for an interaction that has just run out", async () => {
		const { clock, start, load, announced } = await hub();
		expect((await load(start({ expiresAt: clock.wallMs() }))).status).toBe(410);
		expect(announced).toEqual([]);
	});

	it("ignores a query and knows no other path", async () => {
		const { get, start, announced } = await hub();
		const { path, cookie } = start();
		for (const other of [
			"/",
			"/oauth/interaction/",
			`${path}/`,
			`${path}/other`,
			`${path}/finish/`,
			`${path}%2Fstatus`,
			`/x${path}`,
			`/oauth/interaction/${"a".repeat(129)}`,
		])
			expect(await get(other, { cookie })).toMatchObject({
				status: 404,
				headers: closedHeaders,
				body: '{"error":"not_found"}',
			});
		expect(announced).toEqual([]);
		expect((await get(`${path}?from=client`, { cookie })).status).toBe(200);
	});
});
