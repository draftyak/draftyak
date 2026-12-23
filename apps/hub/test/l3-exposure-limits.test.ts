import {
	createServer,
	get,
	type IncomingHttpHeaders,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { Clock } from "../src/kernel/clock.ts";
import { createPublicRequestFactsPolicy } from "../src/listeners/l3/proxy-facts.ts";
import {
	type BucketLimit,
	createRequestLimits,
	DEFAULT_REQUEST_LIMITS,
	type RequestLimitsConfig,
	RequestLimitsError,
	ROUTE_CLASSES,
	type RouteClass,
	type RouteLimits,
	SIGN_IN_STEPS,
	sendTooManyRequests,
} from "../src/listeners/l3/request-limits.ts";
import { ClientMetadataFetcher } from "../src/oauth-as/client-metadata/index.ts";
import { withNetworkTestHooks } from "../src/plugins/broker/network/test-context.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const START = 5_000;
const HERE = "198.51.100.1";
const THERE = "198.51.100.2";
const APP = "https://app.example/client.json";
const OTHER_APP = "https://other-app.example/client.json";
/** Refuses nothing here. */
const WIDE: BucketLimit = { burst: 10_000, refillMs: 1 };

function configOf(limits: Partial<RouteLimits>, maxKeys = 100): RequestLimitsConfig {
	const route: RouteLimits = { address: WIDE, client: WIDE, listener: WIDE, ...limits };
	const routes = Object.fromEntries(ROUTE_CLASSES.map((name) => [name, route]));
	return { routes: routes as RequestLimitsConfig["routes"], maxKeys };
}

function bench(config: RequestLimitsConfig) {
	let reading = START;
	const clock: Clock = {
		monotonicMs: () => reading,
		wallMs: () => {
			throw new Error("The wall clock can be set back");
		},
	};
	const limits = createRequestLimits(config, clock);
	const admits = (clientIP?: string, clientId?: string, routeClass: RouteClass = "authorize") =>
		limits.admit({ clientIP }, routeClass, clientId).ok;
	return {
		limits,
		admits,
		tries: (count: number, clientIP?: string, clientId?: string) =>
			Array.from({ length: count }, () => admits(clientIP, clientId)),
		pass: (ms: number) => {
			reading += ms;
		},
		read: (ms: number) => {
			reading = ms;
		},
	};
}

describe("request limits", () => {
	const three: BucketLimit = { burst: 3, refillMs: SECOND };
	const buckets: { bucket: string; limits: Partial<RouteLimits> }[] = [
		{ bucket: "address", limits: { address: three } },
		{ bucket: "client ID", limits: { client: three } },
		{ bucket: "listener", limits: { listener: three } },
	];
	it.each(buckets)("lets a burst through, then one request per refill: $bucket", ({ limits }) => {
		const { tries, pass } = bench(configOf(limits));
		expect(tries(4, HERE, APP)).toEqual([true, true, true, false]);
		pass(SECOND - 1);
		expect(tries(1, HERE, APP)).toEqual([false]);
		pass(1);
		expect(tries(2, HERE, APP)).toEqual([true, false]);
		pass(2 * SECOND);
		expect(tries(3, HERE, APP)).toEqual([true, true, false]);
	});

	it.each(buckets)("saves up no more than one burst: $bucket", ({ limits }) => {
		const { tries, pass } = bench(configOf(limits));
		expect(tries(1, HERE, APP)).toEqual([true]);
		pass(24 * HOUR);
		expect(tries(4, HERE, APP)).toEqual([true, true, true, false]);
	});

	it.each([START, START - 1, 0, Number.NaN, Number.POSITIVE_INFINITY])(
		"refills nothing while the clock stands still, goes back or fails: %s",
		(reading) => {
			const { admits, read } = bench(configOf({ address: { burst: 1, refillMs: SECOND } }));
			expect(admits(HERE)).toBe(true);
			read(reading);
			expect([admits(HERE), admits(THERE), admits(THERE)]).toEqual([false, true, false]);
			read(START + SECOND - 1);
			expect([admits(HERE), admits(THERE)]).toEqual([false, false]);
			read(START + SECOND);
			expect([admits(HERE), admits(THERE)]).toEqual([true, true]);
		},
	);

	it("goes by whole milliseconds when the clock reads fractions", () => {
		const { tries, read } = bench(configOf({ address: { burst: 5, refillMs: SECOND } }));
		// With its fraction left in, the fifth request would come to 4000.000000000001, over 4000.
		read(5_000.2);
		expect(tries(6, HERE)).toEqual([true, true, true, true, true, false]);
		read(6_000.2);
		expect(tries(2, HERE)).toEqual([true, false]);
	});

	it("takes nothing from any bucket for a request it refuses", () => {
		const { admits, tries, pass } = bench(
			configOf({
				address: { burst: 1, refillMs: HOUR },
				client: { burst: 2, refillMs: HOUR },
				listener: { burst: 3, refillMs: SECOND },
			}),
		);
		expect(admits(HERE, APP)).toBe(true);
		// Over its address. The client ID keeps its second request, and all callers their other two.
		expect(tries(5, HERE, APP)).not.toContain(true);
		expect(admits(THERE, APP)).toBe(true);
		// Over its client ID. The address keeps its only request.
		expect(admits("198.51.100.3", APP)).toBe(false);
		expect(admits("198.51.100.3", OTHER_APP)).toBe(true);
		// Over all callers together. The address keeps its only request once more.
		expect(admits("198.51.100.4", OTHER_APP)).toBe(false);
		pass(SECOND);
		expect(admits("198.51.100.4", OTHER_APP)).toBe(true);
	});

	interface Pair {
		readonly what: string;
		readonly first: string | undefined;
		readonly second: string | undefined;
	}
	const alike: Pair[] = [
		{ what: "an IPv4 address and its IPv6 form", first: HERE, second: `::ffff:${HERE}` },
		{
			what: "two addresses in one IPv6 /64",
			first: "2001:db8:1:2::1",
			second: "2001:db8:1:2:ffff:ffff:ffff:ffff",
		},
		{ what: "two requests without an address", first: undefined, second: undefined },
		{ what: "a missing address and one that is none", first: undefined, second: `${HERE}:443` },
	];
	it.each(alike)("counts $what as one caller", ({ first, second }) => {
		const { admits } = bench(configOf({ address: { burst: 1, refillMs: HOUR } }));
		expect([admits(first), admits(second)]).toEqual([true, false]);
	});

	const apart: Pair[] = [
		{ what: "two IPv4 addresses", first: HERE, second: THERE },
		{ what: "two IPv6 /64s", first: "2001:db8:1:2::1", second: "2001:db8:1:3::1" },
		{ what: "an address and a missing one", first: HERE, second: undefined },
		{
			what: "an IPv4 address and an IPv6 /64 of the same number",
			first: "1.2.3.4",
			second: "::102:304:0:0:0:0",
		},
	];
	it.each(apart)("counts $what as two callers", ({ first, second }) => {
		const { admits } = bench(configOf({ address: { burst: 1, refillMs: HOUR } }));
		expect([admits(first), admits(second)]).toEqual([true, true]);
	});

	it("limits a client ID over all addresses, and no other", () => {
		const { admits } = bench(configOf({ client: three }));
		const asked = Array.from({ length: 4 }, (_, n) => admits(`198.51.100.${n}`, APP));
		expect(asked).toEqual([true, true, true, false]);
		expect([admits(HERE, OTHER_APP), admits(HERE)]).toEqual([true, true]);
	});

	it("limits an address over all client IDs, and no other", () => {
		const { admits } = bench(configOf({ address: three }));
		const asked = Array.from({ length: 4 }, (_, n) => admits(HERE, `https://app.example/${n}`));
		expect(asked).toEqual([true, true, true, false]);
		expect([admits(HERE), admits(THERE, "https://app.example/3")]).toEqual([false, true]);
	});

	it("limits all callers together, whatever addresses and client IDs they use", () => {
		const { admits } = bench(configOf({ listener: three }));
		const asked = Array.from({ length: 4 }, (_, n) =>
			admits(`198.51.100.${n}`, `https://app.example/${n}`),
		);
		expect(asked).toEqual([true, true, true, false]);
	});

	it.each(ROUTE_CLASSES)("keeps %s apart from the other route classes", (routeClass) => {
		const one: BucketLimit = { burst: 1, refillMs: HOUR };
		const { admits } = bench(configOf({ address: one, client: one, listener: one }));
		expect(admits(HERE, APP, routeClass)).toBe(true);
		expect(admits(HERE, APP, routeClass)).toBe(false);
		for (const other of ROUTE_CLASSES)
			if (other !== routeClass) expect(admits(HERE, APP, other)).toBe(true);
	});

	const two: BucketLimit = { burst: 2, refillMs: SECOND };
	const crowds: {
		readonly kind: string;
		readonly limits: Partial<RouteLimits>;
		readonly caller: (n: number) => [string, string?];
	}[] = [
		{ kind: "addresses", limits: { address: two }, caller: (n) => [`198.51.100.${n}`] },
		{
			kind: "client IDs",
			limits: { client: two },
			caller: (n) => [HERE, `https://app.example/${n}`],
		},
	];
	it.each(crowds)(
		"refuses new $kind while it can hold no more, and forgets none that still counts",
		({ limits, caller }) => {
			const { admits, pass } = bench(configOf(limits, 2));
			const asks = (n: number) => admits(...caller(n));
			expect([asks(1), asks(1), asks(2)]).toEqual([true, true, true]);
			expect([asks(3), asks(1)]).toEqual([false, false]);
			pass(SECOND - 1);
			expect(asks(3)).toBe(false);
			// The second one's bucket is full again and makes room. The first one's has one request back.
			pass(1);
			expect(asks(3)).toBe(true);
			expect([asks(1), asks(1)]).toEqual([true, false]);
		},
	);

	it("holds a client ID only as a hash of one length", () => {
		const { admits } = bench(configOf({ client: { burst: 1, refillMs: HOUR } }));
		const long = `https://app.example/${"a".repeat(8_000)}`;
		const keys: unknown[] = [];
		const asked: boolean[] = [];
		const { set } = Map.prototype;
		Map.prototype.set = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
			keys.push(key);
			return set.call(this, key, value);
		};
		try {
			asked.push(admits(HERE, `${long}1`), admits(HERE, `${long}2`), admits(HERE, `${long}1`));
		} finally {
			Map.prototype.set = set;
		}
		expect(asked).toEqual([true, true, false]);
		expect(keys).toHaveLength(6);
		expect(keys.filter((key) => typeof key !== "string" || key.length > 43)).toEqual([]);
	});

	const reasons: {
		readonly reason: string;
		readonly before: readonly number[];
		readonly refused: number;
		readonly clientId?: string;
	}[] = [
		{ reason: "its address", before: [1, 1], refused: 1 },
		{ reason: "its client ID", before: [1, 2], refused: 3, clientId: APP },
		{ reason: "all callers together", before: [1, 1, 2, 2], refused: 3 },
		{ reason: "a full map", before: [1, 2, 3], refused: 4 },
	];
	it.each(reasons)(
		"says when to come back and nothing else, if it refuses over $reason",
		({ before, refused, clientId }) => {
			const { limits, pass } = bench(
				configOf(
					{
						address: { burst: 2, refillMs: 10 * SECOND },
						client: { burst: 2, refillMs: MINUTE },
						listener: { burst: 4, refillMs: SECOND },
					},
					3,
				),
			);
			const ask = (n: number) => limits.admit({ clientIP: `198.51.100.${n}` }, "token", clientId);
			expect(before.map((n) => ask(n).ok)).not.toContain(false);
			const refusal = ask(refused);
			expect(refusal).toStrictEqual({ ok: false, retryAfterSeconds: 60 });
			expect(Object.isFrozen(refusal)).toBe(true);
			pass(60 * SECOND);
			expect(ask(refused)).toStrictEqual({ ok: true });
		},
	);

	it("rounds the wait up to whole seconds", () => {
		const { limits } = bench(configOf({ address: { burst: 1, refillMs: SECOND + 1 } }));
		limits.admit({ clientIP: HERE }, "mcp");
		expect(limits.admit({ clientIP: HERE }, "mcp")).toMatchObject({ retryAfterSeconds: 2 });
	});
});

describe("request limit config", () => {
	const refused = new RequestLimitsError();

	it.each([0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])(
		"refuses %s as a limit",
		(value) => {
			for (const config of [
				configOf({ address: { burst: value, refillMs: SECOND } }),
				configOf({ address: { burst: 1, refillMs: value } }),
				configOf({}, value),
			])
				expect(() => bench(config)).toThrow(refused);
		},
	);

	it("has a highest value for each number", () => {
		const day = 24 * HOUR;
		const highest = configOf({ address: { burst: 10_000, refillMs: day } }, 65_536);
		expect(() => bench(highest)).not.toThrow();
		for (const config of [
			configOf({ address: { burst: 10_001, refillMs: day } }),
			configOf({ address: { burst: 10_000, refillMs: day + 1 } }),
			configOf({}, 65_537),
		])
			expect(() => bench(config)).toThrow(refused);
	});

	it.each(ROUTE_CLASSES)("is checked for every bucket of %s", (name) => {
		const { routes, maxKeys } = configOf({});
		for (const bucket of ["address", "client", "listener"] as const)
			for (const broken of [undefined, { burst: 0, refillMs: SECOND }]) {
				const route = { ...routes[name], [bucket]: broken };
				const config = { maxKeys, routes: { ...routes, [name]: route } };
				expect(() => bench(config as RequestLimitsConfig)).toThrow(refused);
			}
	});

	it("is refused with a part missing", () => {
		for (const config of [undefined, {}, { maxKeys: 100 }, { maxKeys: 100, routes: {} }])
			expect(() => bench(config as unknown as RequestLimitsConfig)).toThrow(refused);
	});

	it("changes nothing when it is edited afterwards", () => {
		const address = { burst: 1, refillMs: HOUR };
		const { tries } = bench(configOf({ address }));
		address.burst = 10_000;
		address.refillMs = 1;
		expect(tries(2, HERE)).toEqual([true, false]);
	});
});

describe("default request limits", () => {
	it("keep one address from using up the 20 sign-ins a day the owner is asked about", () => {
		const { admits, pass } = bench(DEFAULT_REQUEST_LIMITS);
		const { "/oauth/authorize": start, "/oauth/authorize/:uid": resume } = SIGN_IN_STEPS;
		let stored = 0;
		for (let minute = 0; minute <= 24 * 60; minute++) {
			// Resuming a sign-in that has no answer yet stores a new one too.
			for (const step of [start, resume]) while (admits(HERE, undefined, step)) stored++;
			pass(MINUTE);
		}
		expect(stored).toBeLessThan(20);
	});

	it("let one address finish six sign-ins in a row", () => {
		const { admits } = bench(DEFAULT_REQUEST_LIMITS);
		for (let n = 0; n < 6; n++)
			for (const step of Object.values(SIGN_IN_STEPS))
				expect(admits(HERE, undefined, step)).toBe(true);
	});

	it("let four consent pages wait at one address", () => {
		const { admits, pass } = bench(DEFAULT_REQUEST_LIMITS);
		const status = SIGN_IN_STEPS["/oauth/interaction/:uid/status"];
		const answers = new Set<boolean>();
		for (let polls = 0; polls < 300; polls++) {
			for (let page = 0; page < 4; page++) answers.add(admits(HERE, undefined, status));
			pass(2 * SECOND);
		}
		expect([...answers]).toEqual([true]);
	});

	it.each(ROUTE_CLASSES)(
		"give one address less than one client ID, and that less than all callers together: %s",
		(name) => {
			const { address, client, listener } = DEFAULT_REQUEST_LIMITS.routes[name];
			expect(address.burst).toBeLessThan(client.burst);
			expect(client.burst).toBeLessThan(listener.burst);
			expect(address.refillMs).toBeGreaterThan(client.refillMs);
			expect(client.refillMs).toBeGreaterThan(listener.refillMs);
		},
	);

	it.each(ROUTE_CLASSES)("end a flood before it can fill a map: %s", (name) => {
		const { address, client, listener } = DEFAULT_REQUEST_LIMITS.routes[name];
		for (const { burst, refillMs } of [address, client]) {
			// Every key that still counts was let through at least once in this time.
			const countedMs = burst * refillMs;
			const letThrough = listener.burst + countedMs / listener.refillMs;
			expect(letThrough).toBeLessThan(DEFAULT_REQUEST_LIMITS.maxKeys);
		}
	});
});

describe("in front of the work", () => {
	it("answers 429 before a client document is fetched or a sign-in stored", async () => {
		const facts = createPublicRequestFactsPolicy({
			publicOrigin: "https://hub.example",
			trustedProxyCidrs: ["127.0.0.1/32"],
		});
		const { limits } = bench(configOf({ address: { burst: 2, refillMs: MINUTE } }));
		const documents = new ClientMetadataFetcher({
			destinations: [{ kind: "cimd", host: "app.example", paths: [{ prefix: "/clients/" }] }],
			deniedAddresses: [],
			maxBytes: 5_120,
			timeoutMs: 2_000,
		});
		const lookups: string[] = [];
		const signIns: string[] = [];
		const findNothing = async (host: string) => {
			lookups.push(host);
			return [];
		};
		/** The order the listener needs: what the request is, whether it may go on, then the work. */
		const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
			const { url = "", rawHeaders, socket } = request;
			const requester = facts.inspect({
				url,
				remoteAddress: socket.remoteAddress,
				encrypted: false,
				rawHeaders,
			});
			const clientId = new URL(url, requester.publicOrigin).searchParams.get("client_id") ?? "";
			const admission = limits.admit(requester, "authorize", clientId);
			if (!admission.ok) return sendTooManyRequests(response, admission);
			await withNetworkTestHooks({ resolve: findNothing }, () =>
				documents.fetch(clientId, "cimd", new AbortController().signal),
			).catch(() => undefined);
			signIns.push(clientId);
			response.writeHead(303, { location: "/oauth/interaction/1" }).end();
		};
		const server = createServer((request, response) => {
			answer(request, response).catch((error: unknown) => {
				response.writeHead(500).end(String(error));
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as AddressInfo;
		const authorize = (n: number) =>
			new Promise<{ status?: number; headers: IncomingHttpHeaders; body: string }>(
				(resolve, reject) => {
					const clientId = encodeURIComponent(`https://app.example/clients/${n}`);
					const headers = {
						host: "hub.example",
						"x-forwarded-for": HERE,
						"x-forwarded-proto": "https",
					};
					const path = `/oauth/authorize?client_id=${clientId}`;
					get({ host: "127.0.0.1", port, path, headers, agent: false }, (response) => {
						let body = "";
						response.setEncoding("utf8");
						response.on("data", (chunk: string) => {
							body += chunk;
						});
						response.on("end", () =>
							resolve({ status: response.statusCode, headers: response.headers, body }),
						);
					}).on("error", reject);
				},
			);
		try {
			for (const n of [1, 2]) expect(await authorize(n)).toMatchObject({ status: 303, body: "" });
			for (const n of [3, 4, 5]) {
				const { status, headers, body } = await authorize(n);
				expect(status).toBe(429);
				expect(headers).toMatchObject({
					"cache-control": "no-store",
					"content-type": "application/json",
					"retry-after": "60",
					"x-content-type-options": "nosniff",
				});
				expect(JSON.parse(body)).toEqual({
					error: "too_many_requests",
					error_description: "Too many requests. Try again later.",
				});
			}
			expect(lookups).toEqual(["app.example", "app.example"]);
			expect(signIns).toEqual([1, 2].map((n) => `https://app.example/clients/${n}`));
		} finally {
			documents.close();
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	});
});
