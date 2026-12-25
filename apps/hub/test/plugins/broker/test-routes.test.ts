import { fork } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import type { RequestListener } from "node:http";
import { Agent, createServer, request } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createBuiltinAiProfileRegistry } from "../../../src/plugins/broker/ai/index.ts";
import * as network from "../../../src/plugins/broker/network/index.ts";
import {
	addressFacts,
	captureEgressPolicy,
	classifyEndpoint,
	createPinnedHttpConnection,
	createPinnedHttpsConnection,
	type EgressPolicy,
	type PinnedAddress,
	resolveEgress,
	resolveEgressAnswers,
	validateEgressAnswers,
} from "../../../src/plugins/broker/network/index.ts";
import { withNetworkTestHooks } from "../../../src/plugins/broker/network/test-context.ts";
import {
	createTestRoutes,
	TEST_ROUTE_PIN,
	type TestRoutes,
} from "../../../src/plugins/broker/network/test-routes.ts";
import { createProviderHttpBroker } from "../../../src/plugins/broker/provider-http.ts";
import { cleanupFixtures, keyValue, provider, vaultFixture } from "../../credentials/helpers.ts";
import type { TestRoutesChildInput } from "./fixtures/test-routes-child.ts";
import { ask, get } from "./pinned-request.ts";
import { modelList } from "./provider-fixture.ts";
import { createTlsFixture } from "./tls-fixture.ts";

const dns = vi.hoisted(() => ({ ask: vi.fn(async () => ["8.8.8.8"]) }));
vi.mock("node:dns/promises", () => ({
	Resolver: class {
		resolve4 = dns.ask;
		resolve6 = async () => [];
		cancel() {}
	},
}));

type Identity = Awaited<ReturnType<typeof createTlsFixture>>;
const plain: EgressPolicy = { deniedAddresses: [], deniedPorts: [] };
const real: PinnedAddress = { address: "8.8.8.8", family: 4 };
const loopback: PinnedAddress = { address: "127.0.0.1", family: 4 };
const REFUSED = "Network request refused";
const lasting = new AbortController().signal;
const cleanup: (() => unknown)[] = [];
let tls: Identity;
let foreign: Identity;
beforeAll(async () => {
	tls = await createTlsFixture(["guard.example", "second.example", "api.openai.com"]);
	foreign = await createTlsFixture(["guard.example"]);
});
afterEach(async () => {
	for (const end of cleanup.splice(0).reverse()) await end();
	cleanupFixtures();
	dns.ask.mockClear();
});

/** A TLS server on this computer that notes everything that reaches it. */
async function fake(
	answer: RequestListener = (_, response) => void response.end("DYTEST-answer"),
	{ key, cert }: Identity = tls,
) {
	const seen = { connections: 0, bytes: 0, names: [] as unknown[], hosts: [] as unknown[] };
	const server = createServer({ key, cert }, (incoming, response) => {
		seen.hosts.push(incoming.headers.host);
		answer(incoming, response);
	});
	server.keepAliveTimeout = 0;
	server.on("connection", () => void seen.connections++);
	server.on("secureConnection", (socket) => {
		seen.names.push(socket.servername);
		socket.on("data", (chunk: Buffer) => {
			seen.bytes += chunk.length;
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	cleanup.push(async () => {
		const closed = once(server, "close");
		server.close();
		server.closeAllConnections();
		await closed;
	});
	return { seen, port: (server.address() as AddressInfo).port };
}

function routed(ports: Readonly<Record<string, number>>, signal = lasting): EgressPolicy {
	return { ...plain, testRoutes: createTestRoutes({ ports, ca: tls.ca, signal }) };
}
const listed = (more: Partial<EgressPolicy> = {}): EgressPolicy => ({
	...routed({ "guard.example": 50_123 }),
	...more,
});

describe("a listed host", () => {
	it("is reached at its own port, under its own name", async () => {
		const first = await fake();
		const second = await fake((_, response) => void response.end("DYTEST-second"));
		const policy = routed({ "guard.example": first.port, "second.example": second.port });
		await expect(get("guard.example", policy)).resolves.toBe("DYTEST-answer");
		await expect(get("second.example", policy, 8443)).resolves.toBe("DYTEST-second");
		expect(first.seen).toMatchObject({
			connections: 1,
			names: ["guard.example"],
			hosts: ["guard.example"],
		});
		expect(second.seen).toMatchObject({
			connections: 1,
			names: ["second.example"],
			hosts: ["second.example:8443"],
		});
		expect(dns.ask).not.toHaveBeenCalled();
	});

	it("gets the product's connection with another destination and authority", () => {
		const product = createPinnedHttpsConnection("guard.example", 8443, real, plain).options;
		const options = createPinnedHttpsConnection(
			"guard.example",
			8443,
			TEST_ROUTE_PIN,
			listed(),
		).options;
		expect(product).not.toHaveProperty("ca");
		expect({ ...options, agent: product.agent, lookup: product.lookup }).toEqual({
			...product,
			ca: new X509Certificate(tls.ca).toString(),
			port: 50_123,
			family: 6,
		});
	});

	it.each([false, true])("counts as a cloud provider under allowLocal: %s", async (allowLocal) => {
		const policy = listed({ allowLocal });
		await expect(resolveEgressAnswers("guard.example", 443, policy, lasting)).resolves.toEqual([
			TEST_ROUTE_PIN,
		]);
		expect(addressFacts(TEST_ROUTE_PIN.address)).toEqual({ ...TEST_ROUTE_PIN, locality: "public" });
		await expect(classifyEndpoint("https://guard.example", policy, lasting)).resolves.toMatchObject(
			{ destination: "cloud", addresses: [TEST_ROUTE_PIN] },
		);
		expect(dns.ask).not.toHaveBeenCalled();
	});

	it("serves the unchanged provider broker by the provider's real name", async () => {
		const remote = await fake((_, response) => {
			response.setHeader("content-type", "application/json");
			response.end('{"object":"list","data":[]}');
		});
		const end = new AbortController();
		const { vault, create } = await vaultFixture();
		const owner = provider();
		const reference = create(owner, keyValue());
		const broker = createProviderHttpBroker({
			vault,
			registry: createBuiltinAiProfileRegistry(),
			networkPolicy: routed({ "api.openai.com": remote.port }, end.signal),
		});
		cleanup.push(() => broker.close());
		const { profile, candidate, binding } = modelList();
		const execute = () =>
			broker.execute(profile, candidate, binding, reference, owner, new AbortController().signal);
		await expect(execute()).resolves.toMatchObject({ status: 200 });
		end.abort();
		await expect(execute()).rejects.toThrow("Provider request unavailable");
		expect(remote.seen.hosts).toEqual(["api.openai.com"]);
		expect(dns.ask).not.toHaveBeenCalled();
	});

	it("stays the only one after the product has copied the policy", async () => {
		const remote = await fake();
		const captured = captureEgressPolicy(routed({ "guard.example": remote.port }));
		const copy = captureEgressPolicy({ ...captured, allowLocal: false });
		await expect(get("guard.example", copy)).resolves.toBe("DYTEST-answer");
		await expect(resolveEgress("second.example", 443, copy, lasting)).rejects.toThrow(REFUSED);
	});

	it("keeps its route inside the hooks of other tests", async () => {
		const remote = await fake();
		const stranger = await fake();
		const hooks = {
			ca: foreign.ca,
			resolve: vi.fn(async () => [real]),
			dial: vi.fn(() => ({ ...loopback, port: stranger.port })),
		};
		await expect(
			withNetworkTestHooks(hooks, () =>
				get("guard.example", routed({ "guard.example": remote.port })),
			),
		).resolves.toBe("DYTEST-answer");
		expect(remote.seen.connections).toBe(1);
		expect(hooks.resolve).not.toHaveBeenCalled();
		expect(hooks.dial).not.toHaveBeenCalled();
	});
});

describe("anything else", () => {
	it.each([
		"gmail.googleapis.com",
		"sub.guard.example",
		"localhost",
		"127.0.0.1",
		"::1",
		"8.8.8.8",
		TEST_ROUTE_PIN.address,
	])("is refused: %s", async (host) => {
		for (const allowLocal of [false, true]) {
			const policy = listed({ allowLocal });
			await expect(resolveEgress(host, 443, policy, lasting)).rejects.toThrow(REFUSED);
			for (const pin of [TEST_ROUTE_PIN, real, loopback, { address: "::1", family: 6 } as const])
				expect(() => createPinnedHttpsConnection(host, 443, pin, policy)).toThrow(REFUSED);
		}
		expect(dns.ask).not.toHaveBeenCalled();
	});

	it("is refused as the address of a listed host", () => {
		for (const pin of [real, loopback]) {
			const policy = listed({ allowLocal: true });
			expect(() => validateEgressAnswers([pin], policy)).toThrow(REFUSED);
			expect(() => validateEgressAnswers([TEST_ROUTE_PIN, pin], policy)).toThrow(REFUSED);
			expect(() => createPinnedHttpsConnection("guard.example", 443, pin, policy)).toThrow(REFUSED);
		}
	});

	it("is refused over plain HTTP", () => {
		const policy = listed({ allowLocal: true });
		expect(() => createPinnedHttpConnection("guard.example", 80, TEST_ROUTE_PIN, policy)).toThrow(
			REFUSED,
		);
		expect(() => createPinnedHttpConnection("127.0.0.1", 11_434, loopback, policy)).toThrow(
			REFUSED,
		);
	});

	it("is refused as a route to a port that the policy denies", () => {
		for (const policy of [routed({ "guard.example": 47_613 }), listed({ deniedPorts: [50_123] })])
			expect(() =>
				createPinnedHttpsConnection("guard.example", 443, TEST_ROUTE_PIN, policy),
			).toThrow(REFUSED);
	});

	it("is refused when a listed host redirects to it", async () => {
		const target = await fake();
		const remote = await fake((_, response) => {
			response.writeHead(302, { location: `https://second.example:${target.port}/` }).end();
		});
		const policy = routed({ "guard.example": remote.port });
		await expect(get("guard.example", policy)).rejects.toThrow();
		await expect(get("second.example", policy, target.port)).rejects.toThrow(REFUSED);
		expect(remote.seen.hosts).toEqual(["guard.example"]);
		expect(target.seen.connections).toBe(0);
	});
});

describe("a fake's certificate", () => {
	it.each([
		["another authority", "guard.example", () => foreign],
		["the right authority for another name", "third.example", () => tls],
	] as const)("is refused from %s, before a byte is sent", async (_, host, identity) => {
		const remote = await fake(undefined, identity());
		await expect(get(host, routed({ [host]: remote.port }))).rejects.toThrow();
		expect(remote.seen).toMatchObject({ connections: 1, bytes: 0, hosts: [] });
	});

	it("comes from one authority, whatever follows it", async () => {
		const remote = await fake(undefined, foreign);
		const testRoutes = createTestRoutes({
			ports: { "guard.example": remote.port },
			ca: `${tls.ca}\n${foreign.ca}`,
			signal: lasting,
		});
		await expect(get("guard.example", { ...plain, testRoutes })).rejects.toThrow();
		expect(remote.seen.hosts).toEqual([]);
	});
});

describe("test routes", () => {
	it.each<[string, (routes: TestRoutes) => unknown]>([
		["a spread copy", (routes) => ({ ...routes })],
		["a structured clone", (routes) => structuredClone(routes)],
		["an heir", (routes) => Object.create(routes)],
		["a proxy", (routes) => new Proxy(routes, {})],
		["an empty lookalike", () => Object.freeze(Object.create(null))],
		["its own input", () => ({ ports: { "guard.example": 50_123 }, ca: tls.ca, signal: lasting })],
		["true", () => true],
		["null", () => null],
		["undefined", () => undefined],
	])("aren't %s", async (_, copy) => {
		const policy = listed();
		expect(captureEgressPolicy(policy).testRoutes).toBe(policy.testRoutes);
		const testRoutes = copy(policy.testRoutes as TestRoutes) as TestRoutes;
		const copied = { ...plain, testRoutes };
		expect(() => captureEgressPolicy(copied)).toThrow(REFUSED);
		await expect(resolveEgress("guard.example", 443, copied, lasting)).rejects.toThrow(REFUSED);
		expect(() => createPinnedHttpsConnection("guard.example", 443, TEST_ROUTE_PIN, copied)).toThrow(
			REFUSED,
		);
		expect(dns.ask).not.toHaveBeenCalled();
	});

	it("aren't read from an accessor", () => {
		const read = vi.fn(() => listed().testRoutes);
		const policy = Object.defineProperty({ ...plain }, "testRoutes", {
			enumerable: true,
			get: read,
		});
		expect(() => captureEgressPolicy(policy)).toThrow(REFUSED);
		expect(read).not.toHaveBeenCalled();
	});

	it("leave their address without a use elsewhere", async () => {
		for (const allowLocal of [false, true]) {
			const policy = { ...plain, allowLocal };
			expect(() => validateEgressAnswers([TEST_ROUTE_PIN], policy)).toThrow(REFUSED);
			expect(() =>
				createPinnedHttpsConnection("guard.example", 443, TEST_ROUTE_PIN, policy),
			).toThrow(REFUSED);
			await expect(resolveEgress(TEST_ROUTE_PIN.address, 443, policy, lasting)).rejects.toThrow(
				REFUSED,
			);
		}
	});

	it.each<[string, Partial<Parameters<typeof createTestRoutes>[0]>]>([
		["localhost", { ports: { localhost: 50_123 } }],
		["an address", { ports: { "127.0.0.1": 50_123 } }],
		["a host with a port", { ports: { "guard.example:443": 50_123 } }],
		["a host in capitals", { ports: { "GUARD.example": 50_123 } }],
		["port 0", { ports: { "guard.example": 0 } }],
		["port 65536", { ports: { "guard.example": 65_536 } }],
		["half a port", { ports: { "guard.example": 1.5 } }],
		["no authority", { ca: "" }],
		["no signal", { signal: undefined as unknown as AbortSignal }],
	])("aren't made from %s", (_, wrong) => {
		const right = { ports: { "guard.example": 50_123 }, ca: tls.ca, signal: lasting };
		expect(() => createTestRoutes(right)).not.toThrow();
		expect(() => createTestRoutes({ ...right, ...wrong })).toThrow();
	});

	it("aren't made from a certificate that is no authority", () => {
		expect(() => createTestRoutes({ ports: {}, ca: tls.cert, signal: lasting })).toThrow(TypeError);
	});

	it("don't follow a later change of their input", async () => {
		const ports: Record<string, number> = { "guard.example": 50_123 };
		const policy = routed(ports);
		ports["second.example"] = 50_123;
		await expect(resolveEgress("second.example", 443, policy, lasting)).rejects.toThrow(REFUSED);
	});
});

describe("the end of the signal", () => {
	it("refuses every use of the routes, captured before or not", async () => {
		const end = new AbortController();
		const given = routed({ "guard.example": 50_123 }, end.signal);
		const captured = captureEgressPolicy(given);
		end.abort();
		for (const policy of [given, captured, { ...captured }]) {
			expect(() => captureEgressPolicy(policy)).toThrow(REFUSED);
			expect(() => validateEgressAnswers([TEST_ROUTE_PIN], policy)).toThrow(REFUSED);
			expect(() =>
				createPinnedHttpsConnection("guard.example", 443, TEST_ROUTE_PIN, policy),
			).toThrow(REFUSED);
			await expect(resolveEgress("guard.example", 443, policy, lasting)).rejects.toThrow(REFUSED);
		}
		expect(dns.ask).not.toHaveBeenCalled();
	});

	it("ends a request that waits for its answer", async () => {
		const end = new AbortController();
		const asked = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		const remote = await fake(({ socket }) => {
			socket.once("close", () => closed.resolve());
			asked.resolve();
		});
		const answer = get("guard.example", routed({ "guard.example": remote.port }, end.signal));
		const refused = expect(answer).rejects.toThrow();
		await asked.promise;
		end.abort();
		await refused;
		await closed.promise;
	});

	it("ends an answer that is still arriving", async () => {
		const end = new AbortController();
		const remote = await fake((_, response) => void response.write("DYTEST-part"));
		const connection = createPinnedHttpsConnection(
			"guard.example",
			443,
			TEST_ROUTE_PIN,
			routed({ "guard.example": remote.port }, end.signal),
		);
		cleanup.push(() => connection.destroy());
		const response = await ask(connection);
		expect(String(await once(response, "data"))).toBe("DYTEST-part");
		const failed = once(response, "error");
		end.abort();
		await failed;
	});

	it("closes a kept connection and lets no other open", async () => {
		const end = new AbortController();
		const remote = await fake();
		const connection = createPinnedHttpsConnection(
			"guard.example",
			443,
			TEST_ROUTE_PIN,
			routed({ "guard.example": remote.port }, end.signal),
		);
		const agent = new Agent({ keepAlive: true });
		cleanup.push(() => agent.destroy());
		const kept = once(agent, "free") as Promise<[Socket]>;
		await expect(text(await ask(connection, { agent }))).resolves.toBe("DYTEST-answer");
		const [socket] = await kept;
		connection.destroy();
		expect(socket.destroyed).toBe(false);
		end.abort();
		expect(socket.destroyed).toBe(true);
		for (const more of [{}, { agent }]) {
			const late = request({ ...connection.options, ...more }).end();
			await expect(once(late, "response")).rejects.toThrow();
		}
		expect(remote.seen.connections).toBe(1);
	});
});

it("gives a hub process its fakes and nothing else", { timeout: 30_000 }, async () => {
	const remote = await fake();
	const child = fork(path.join(import.meta.dirname, "fixtures/test-routes-child.ts"), [], {
		// Neither the test profile nor the network guard of this process.
		env: { SystemRoot: process.env.SystemRoot },
		execArgv: [],
	});
	const ended = once(child, "exit");
	cleanup.push(() => child.kill("SIGKILL"));
	const input: TestRoutesChildInput = { ports: { "guard.example": remote.port }, ca: tls.ca };
	child.send(input);
	const [answers] = await Promise.race([
		once(child, "message"),
		ended.then(([code]) => {
			throw new Error(`DYTEST-child-ended-${code}`);
		}),
	]);
	expect(answers).toEqual(["DYTEST-answer", "refused", "refused", "refused"]);
	await expect(ended).resolves.toEqual([0, null]);
	expect(remote.seen.hosts).toEqual(["guard.example"]);
});

it("is out of the product's reach", async () => {
	const src = path.resolve(import.meta.dirname, "../../../src");
	const folder = "plugins/broker/network";
	const files = (await readdir(src, { recursive: true })).filter((file) => file.endsWith(".ts"));
	const sources = await Promise.all(
		files.map(async (file) => ({
			file: file.split(path.sep).join("/"),
			source: await readFile(path.join(src, file), "utf8"),
		})),
	);
	const containing = (words: string) =>
		sources
			.filter(({ source }) => source.includes(words))
			.map(({ file }) => file)
			.sort();
	expect(containing("createTestRoutes")).toEqual([`${folder}/test-routes.ts`]);
	expect(containing("/test-routes.ts")).toEqual([
		`${folder}/addresses.ts`,
		`${folder}/pinned-https.ts`,
	]);
	expect(containing("testRoutes")).toEqual([
		`${folder}/addresses.ts`,
		`${folder}/pinned-https.ts`,
		`${folder}/test-routes.ts`,
	]);
	expect(network).not.toHaveProperty("createTestRoutes");
});
