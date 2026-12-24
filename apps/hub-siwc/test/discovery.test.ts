import dns from "node:dns";
import { Resolver } from "node:dns/promises";
import { readFileSync } from "node:fs";
import net, { isIP } from "node:net";
import { inspect } from "node:util";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
	type Clock,
	captureEgressPolicy,
	createPinnedHttpsConnection,
	type EgressPolicy,
	resolveEgressAnswers,
	validateEgressAnswers,
} from "../../hub/src/index.ts";
import { requireLoopbackNetworkGuard } from "../../hub/test/helpers/loopback-network.ts";
import {
	SIWC_FIXED_VALUES,
	SIWC_IDENTIFIER,
	SIWC_ISSUER,
	SIWC_ISSUER_HOST,
	SIWC_PLAN_SCOPE,
	SIWC_REGISTRATION_CLIENT_ID,
	SIWC_RESOURCE,
	SIWC_SCOPES,
	type SiwcAuthBase,
	type SiwcAuthCall,
	type SiwcAuthContext,
	SiwcAuthError,
	type SiwcNetwork,
	siwcAuthRequest,
	siwcIdentifier,
} from "../src/auth-host.ts";
import {
	checkSiwcDescriptor,
	checkSiwcEndpoints,
	discoverSiwc,
	SIWC_AUTHORIZATION_ENDPOINT,
	SIWC_DISCOVERY_URL,
} from "../src/discovery.ts";
import {
	SIWC_AUTH_ENDPOINTS,
	SIWC_AUTH_HOST,
	SIWC_AUTH_ISSUER,
	SIWC_AUTH_PATHS,
	SIWC_AUTH_PLAN_SCOPE,
	SIWC_AUTH_REGISTRATION_CLIENT,
	SIWC_AUTH_RESOURCE,
	SIWC_AUTH_SCOPES,
	type SiwcAuthFront,
	type SiwcAuthFrontAnswer,
	startSiwcAuthFront,
} from "./support/siwc-auth-front.ts";

const NOW = Date.UTC(2026, 10, 9, 12);
const HOST = "auth.openai.com";
const ORIGIN = "https://auth.openai.com";
const WELL_KNOWN = "/.well-known/openid-configuration";
const ELSEWHERE = "https://elsewhere.draftyak.example";
const MAX = 65_536;
const PIN = { address: "8.8.8.8", family: 4 } as const;
const DIALED = { ...PIN, port: 443 };
const FACTS = ["status", "apiCode", "requestId", "detail", "sent"];
const FIELDS = ["authorization_endpoint", "token_endpoint", "revocation_endpoint", "jwks_uri"];
const BACKSLASH = String.fromCharCode(92);
const TAB = String.fromCharCode(9);
const CRLF = String.fromCharCode(13, 10);
const BELL = String.fromCharCode(7);
const E_ACUTE = String.fromCharCode(0xe9);
const BOM = String.fromCharCode(0xfeff);
const CYRILLIC_A = String.fromCharCode(0x430);
const FULLWIDTH_A = String.fromCharCode(0xff41);
const IDEOGRAPHIC_STOP = String.fromCharCode(0x3002);

// Origins that read like the issuer's. Each is refused wherever a URL must be on its origin.
const LOOK_ALIKES: readonly (readonly [string, string])[] = [
	["a password alone", `https://:pw@${HOST}`],
	["a subdomain", `https://sub.${HOST}`],
	["a host that ends with the issuer's", `https://x${HOST}`],
	["a Cyrillic letter", `https://${CYRILLIC_A}uth.openai.com`],
	["its punycode", new URL(`https://${CYRILLIC_A}uth.openai.com`).origin],
	["a fullwidth letter", `https://${FULLWIDTH_A}uth.openai.com`],
	["ideographic full stops", `https://auth${IDEOGRAPHIC_STOP}openai${IDEOGRAPHIC_STOP}com`],
];

// The discovery document as recorded live, less the fields whose values weren't recorded.
const DOCUMENT: Readonly<Record<string, unknown>> = {
	issuer: ORIGIN,
	authorization_endpoint: `${ORIGIN}/api/accounts/authorize`,
	token_endpoint: `${ORIGIN}/api/accounts/oauth/token`,
	revocation_endpoint: `${ORIGIN}/api/accounts/oauth/revoke`,
	jwks_uri: `${ORIGIN}/.well-known/jwks.json`,
	response_types_supported: ["code"],
	scopes_supported: ["email", "offline_access", "openid", "profile"],
};
const LIVE = {
	issuer: ORIGIN,
	authorization: `${ORIGIN}/api/accounts/authorize`,
	token: `${ORIGIN}/api/accounts/oauth/token`,
	revocation: `${ORIGIN}/api/accounts/oauth/revoke`,
	jwks: `${ORIGIN}/.well-known/jwks.json`,
};
const DESCRIPTOR = {
	kind: "oauth2-dynamic-agent",
	scopes: SIWC_SCOPES.toReversed(),
	requiredGrantedScopes: ["openid"],
	issuer: SIWC_ISSUER,
	resource: SIWC_RESOURCE,
};

const network: SiwcNetwork = {
	captureEgressPolicy,
	resolveEgressAnswers,
	validateEgressAnswers,
	createPinnedHttpsConnection,
};
const policy: EgressPolicy = { deniedAddresses: [], deniedPorts: [] };
const clock: Clock = { wallMs: () => NOW, monotonicMs: () => 0 };
const base = (): SiwcAuthBase => ({ network, policy, clock });
const get = (url: string = SIWC_DISCOVERY_URL): SiwcAuthCall => ({
	method: "GET",
	url,
	maxBytes: MAX,
});
const post = (form: readonly (readonly string[])[]): SiwcAuthCall =>
	({ method: "POST", url: SIWC_AUTH_ENDPOINTS.token, form, maxBytes: MAX }) as SiwcAuthCall;
const json = (value: unknown, status = 200): SiwcAuthFrontAnswer => ({
	status,
	headers: { "content-type": "application/json" },
	body: JSON.stringify(value),
});
const without = (field: string): Record<string, unknown> =>
	Object.fromEntries(Object.entries(DOCUMENT).filter(([name]) => name !== field));
const proxied = <T extends object>(value: T): T => new Proxy(value, {});
const accessor = <T extends object>(value: T, name: keyof T & string): T =>
	Object.defineProperty({ ...value }, name, { get: () => value[name], enumerable: true });

// Another class's instance that holds the right own data members.
class Held {
	constructor(members: object) {
		Object.assign(this, members);
	}
}

let front: SiwcAuthFront;
const tripped: string[] = [];
const consoles = ["debug", "error", "info", "log", "trace", "warn"] as const;
const streams = [
	["stdout", process.stdout],
	["stderr", process.stderr],
] as const;

const request = (
	call: SiwcAuthCall = get(),
	context: SiwcAuthContext = base(),
): Promise<Awaited<ReturnType<typeof siwcAuthRequest>>> =>
	front.net(() => siwcAuthRequest(call, context));
const discover = (context: SiwcAuthContext = base()): ReturnType<typeof discoverSiwc> =>
	front.net(() => discoverSiwc(context));

// Every refusal in this file passes here: a SiwcAuthError whose message and facts are content-free.
async function refusal(work: Promise<unknown>): Promise<SiwcAuthError> {
	const outcome: unknown = await work.then(
		() => undefined,
		(error: unknown) => error,
	);
	if (!(outcome instanceof SiwcAuthError)) throw new Error("DYTEST: expected a refusal");
	const { code, facts, message } = outcome;
	const said = facts.detail === undefined ? "" : ` (${facts.detail})`;
	expect(message).toBe(`siwc auth: ${code}${said}`);
	expect(Object.keys(facts).filter((key) => !FACTS.includes(key))).toEqual([]);
	expect(Object.keys(outcome).toSorted()).toEqual(["code", "facts", "name"]);
	expect(outcome.cause).toBeUndefined();
	expect(Object.isFrozen(facts)).toBe(true);
	expect(`${message} ${JSON.stringify(facts)}`).not.toMatch(/https?:|\/|[.]example|canary/);
	return outcome;
}

function expectNoCall(resolved: readonly string[] = []): void {
	expect(front.resolved).toEqual(resolved);
	expect(front.dialed).toEqual([]);
	expect(front.connections()).toBe(0);
	expect(front.requests).toEqual([]);
}

// The pin, sent to the front, once per call, and nothing else.
function expectCalls(count: number, on: SiwcAuthFront = front): void {
	expect(on.resolved).toEqual(Array.from({ length: count }, () => HOST));
	expect(on.dialed).toEqual(Array.from({ length: count }, () => DIALED));
	expect(on.connections()).toBe(count);
}

function tripwire(name: string): () => never {
	return () => {
		tripped.push(name);
		throw new Error(`DYTEST tripwire: ${name}`);
	};
}

// A process warning reaches stderr like a log, so it trips the same way.
const warned = (): void => {
	tripped.push("process warning");
};

beforeAll(() => {
	requireLoopbackNetworkGuard();
	const lookup = dns.lookup;
	vi.spyOn(globalThis, "fetch").mockImplementation(tripwire("fetch"));
	vi.spyOn(Resolver.prototype, "resolve4").mockImplementation(tripwire("resolve4"));
	vi.spyOn(Resolver.prototype, "resolve6").mockImplementation(tripwire("resolve6"));
	vi.spyOn(dns.promises, "lookup").mockImplementation(tripwire("dns.promises.lookup"));
	// Binding the front to 127.0.0.1 looks up that literal, which asks no resolver.
	vi.spyOn(dns, "lookup").mockImplementation(((...args: unknown[]) =>
		typeof args[0] === "string" && isIP(args[0]) !== 0
			? Reflect.apply(lookup, dns, args)
			: tripwire("dns.lookup")()) as never);
	// Vitest clears every spy's calls before each case, so a log is noted where afterAll sees it.
	for (const method of consoles)
		vi.spyOn(console, method).mockImplementation(() => {
			tripped.push(`console.${method}`);
		});
	// A write to the hub's own output streams trips too, under whatever name the code holds them.
	for (const [name, stream] of streams)
		vi.spyOn(stream, "write").mockImplementation(() => {
			tripped.push(`process.${name}.write`);
			return true;
		});
	process.on("warning", warned);
});

afterAll(() => {
	process.off("warning", warned);
	vi.restoreAllMocks();
	expect(tripped).toEqual([]);
});

beforeEach(async () => {
	front = await startSiwcAuthFront();
});

afterEach(async () => {
	try {
		expect(front.fake.problems()).toEqual([]);
	} finally {
		await front.close();
	}
});

it("Acceptance: the guard carries every call", async () => {
	expect(await discover()).toEqual(LIVE);
	expectCalls(1);
	expect(front.lookups).toEqual([{ family: 4, hints: 0 }]);
	expect(front.sni).toEqual([HOST]);
	expect(front.handshakes()).toBe(1);
	expect(front.requests).toHaveLength(1);
	const [sent] = front.requests;
	expect(sent).toMatchObject({ method: "GET", target: WELL_KNOWN, host: HOST });
	expect(sent?.headers).toMatchObject({
		accept: "application/json",
		"accept-encoding": "identity",
	});
	for (const name of ["cookie", "authorization", "content-type", "user-agent"])
		expect(sent?.headers).not.toHaveProperty(name);
	expect(sent?.body).toHaveLength(0);
});

it("A POST through siwcAuthRequest", async () => {
	const form = [
		["grant_type", "DYTEST-grant"],
		["note", "a+b&c=d%"],
	] as const;
	front.answerNext({ status: 200, body: "{}" });
	const answer = await request(post(form));
	expect(answer).toEqual({ status: 200, requestId: undefined, json: {}, receivedAt: NOW });
	expect(Object.isFrozen(answer)).toBe(true);
	const body = new URLSearchParams(form.map(([name, value]) => [name, value])).toString();
	const [sent] = front.requests;
	expect(sent).toMatchObject({ method: "POST", target: SIWC_AUTH_PATHS.token, host: HOST });
	expect(Buffer.from(sent?.body ?? []).toString()).toBe(body);
	expect(sent?.headers).toMatchObject({
		accept: "application/json",
		"content-type": "application/x-www-form-urlencoded",
		"content-length": String(body.length),
	});
	expect(front.requests).toHaveLength(1);
	expectCalls(1);
});

it("A POST through siwcAuthRequest: a request id that echoes a sent value is dropped", async () => {
	const form = [
		["grant_type", "DYTEST-grant"],
		["token", "DYTEST-token-1"],
	] as const;
	front.answerNext(
		{ status: 200, headers: { "x-request-id": "DYTEST-token-1" }, body: "{}" },
		{ status: 200, headers: { "x-request-id": "DYTEST-grant", "content-encoding": "gzip" } },
		{ status: 200, headers: { "x-request-id": "DYTEST-token" }, body: "{}" },
		{ status: 200, headers: { "x-request-id": "DYTEST-token-1-2" }, body: "{}" },
		{ status: 200, headers: { "x-request-id": "DYTEST-request-1" }, body: "{}" },
	);
	expect((await request(post(form))).requestId).toBeUndefined();
	const error = await refusal(request(post(form)));
	expect(error.facts).toEqual({ status: 200, detail: "encoding", sent: true });
	// A cut of a sent value, and an id that holds one, are dropped too.
	expect((await request(post(form))).requestId).toBeUndefined();
	expect((await request(post(form))).requestId).toBeUndefined();
	expect((await request(post(form))).requestId).toBe("DYTEST-request-1");
	expectCalls(5);
});

it.each([
	["http:", `http://${HOST}${WELL_KNOWN}`],
	["another port", `${ORIGIN}:8443${WELL_KNOWN}`],
	["the default port, spelled out", `${ORIGIN}:443${WELL_KNOWN}`],
	["an upper-case host", `https://AUTH.openai.com${WELL_KNOWN}`],
	["a dot segment", `${ORIGIN}/a/..${WELL_KNOWN}`],
	["backslashes", `${ORIGIN}${WELL_KNOWN.replaceAll("/", BACKSLASH)}`],
	["a tab inside the host", `https://auth.open${TAB}ai.com${WELL_KNOWN}`],
	["a percent-encoded host", `https://auth%2Eopenai.com${WELL_KNOWN}`],
	["a trailing dot", `${ORIGIN}.${WELL_KNOWN}`],
	["userinfo", `https://user@${HOST}${WELL_KNOWN}`],
	["a query", `${ORIGIN}${WELL_KNOWN}?a=1`],
	["a fragment", `${ORIGIN}${WELL_KNOWN}#a`],
	["the API host", `https://api.openai.com${WELL_KNOWN}`],
	["a longer host", `${ORIGIN}.evil.example${WELL_KNOWN}`],
	["an IP literal", `https://127.0.0.1${WELL_KNOWN}`],
	["the authorization endpoint's path", SIWC_AUTHORIZATION_ENDPOINT],
	["a percent-encoded path", `${ORIGIN}/api/accounts/oauth/tok%65n`],
	["a path parameter on another path", `${ORIGIN}/api/accounts/oauth/token;x`],
	["2,049 characters", `${ORIGIN}/${"a".repeat(2_049 - ORIGIN.length - 1)}`],
	["a non-string", 7],
	...LOOK_ALIKES.map(([name, origin]): [string, string] => [name, `${origin}${WELL_KNOWN}`]),
])("Refused before DNS: %s", async (_name, url) => {
	const error = await refusal(request(get(url as string)));
	expect(error.code).toBe("SIGN_IN_FAILED");
	expect(error.facts).toEqual({ detail: "url" });
	expectNoCall();
});

it("Refused before DNS: the longest URL is still sent", async () => {
	front.answerNext({ status: 200, body: "{}" });
	const answer = await request(get(`${ORIGIN}/${"a".repeat(2_048 - ORIGIN.length - 1)}`));
	expect(answer.status).toBe(200);
	expectCalls(1);
});

const SHAPES: readonly (readonly [string, () => readonly [unknown, unknown]])[] = [
	["a GET with a form", () => [{ ...get(), form: [["a", "b"]] }, base()]],
	["a POST without a form", () => [{ ...get(), method: "POST" }, base()]],
	["another method", () => [{ ...get(), method: "PUT" }, base()]],
	["a call without a URL", () => [{ method: "GET", maxBytes: MAX }, base()]],
	["an unknown call member", () => [{ ...get(), headers: {} }, base()]],
	[
		"a duplicate name",
		() => [
			post([
				["a", "b"],
				["a", "c"],
			]),
			base(),
		],
	],
	["an upper-case name", () => [post([["A", "b"]]), base()]],
	["a name outside a to z and the underscore", () => [post([["a-b", "c"]]), base()]],
	["a name of 33 characters", () => [post([["a".repeat(33), "c"]]), base()]],
	["a value with a space", () => [post([["a", "b c"]]), base()]],
	["a value with a control character", () => [post([["a", `b${BELL}`]]), base()]],
	["a value with a non-ASCII character", () => [post([["a", `b${E_ACUTE}`]]), base()]],
	["an empty value", () => [post([["a", ""]]), base()]],
	["a pair of three", () => [post([["a", "b", "c"]]), base()]],
	["no pairs", () => [post([]), base()]],
	["nine pairs", () => [post([..."abcdefghi"].map((name) => [name, "v"])), base()]],
	[
		"a body over 32,768 bytes",
		() => [
			post([
				["a", "v".repeat(16_384)],
				["b", "v".repeat(16_384)],
			]),
			base(),
		],
	],
	["a value of 16,385 characters", () => [post([["a", "v".repeat(16_385)]]), base()]],
	["maxBytes 0", () => [{ ...get(), maxBytes: 0 }, base()]],
	["maxBytes 65,537", () => [{ ...get(), maxBytes: MAX + 1 }, base()]],
	["timeoutMs 0", () => [get(), { ...base(), timeoutMs: 0 }]],
	["timeoutMs 30,001", () => [get(), { ...base(), timeoutMs: 30_001 }]],
	["timeoutMs 1.5", () => [get(), { ...base(), timeoutMs: 1.5 }]],
	["timeoutMs null", () => [get(), { ...base(), timeoutMs: null }]],
	["a context without network", () => [get(), { policy, clock }]],
	["a context without policy", () => [get(), { network, clock }]],
	["a context without clock", () => [get(), { network, policy }]],
	["a context with an unknown member", () => [get(), { ...base(), fetch: () => undefined }]],
	["a signal that isn't one", () => [get(), { ...base(), signal: { aborted: false } }]],
	[
		"a port that lacks a function",
		() => [get(), { ...base(), network: { ...network, validateEgressAnswers: undefined } }],
	],
	[
		"a port with an extra member",
		() => [get(), { ...base(), network: { ...network, observe: () => undefined } }],
	],
	[
		"a port that holds a Proxy",
		() => [
			get(),
			{ ...base(), network: { ...network, resolveEgressAnswers: proxied(resolveEgressAnswers) } },
		],
	],
	["a clock that gives 1.5", () => [get(), { ...base(), clock: { ...clock, wallMs: () => 1.5 } }]],
	["a clock that gives -1", () => [get(), { ...base(), clock: { ...clock, wallMs: () => -1 } }]],
	["a clock that is a Proxy", () => [get(), { ...base(), clock: proxied(clock) }]],
	[
		"a clock whose wallMs is a Proxy",
		() => [get(), { ...base(), clock: { ...clock, wallMs: proxied(clock.wallMs) } }],
	],
	["a call that is a Proxy", () => [proxied(get()), base()]],
	["a context that is a Proxy", () => [get(), proxied(base())]],
	["a port that is a Proxy", () => [get(), { ...base(), network: proxied(network) }]],
	["a call with an accessor", () => [accessor(get(), "url"), base()]],
	["a context with an accessor", () => [get(), accessor(base(), "clock")]],
	[
		"a port with an accessor",
		() => [get(), { ...base(), network: accessor(network, "captureEgressPolicy") }],
	],
];

it.each(SHAPES)("Calls of the wrong shape are refused before DNS: %s", async (_name, make) => {
	const [call, context] = make();
	const error = await refusal(request(call as SiwcAuthCall, context as SiwcAuthContext));
	expect(error.code).toBe("SIGN_IN_FAILED");
	expect(error.facts).toEqual({ detail: "call" });
	expectNoCall();
});

it("Calls of the wrong shape are refused before DNS: undefined options are accepted", async () => {
	const context = { ...base(), signal: undefined, deadline: undefined, timeoutMs: undefined };
	expect(await discover(context)).toEqual(LIVE);
	expectCalls(1);
});

it("Calls of the wrong shape are refused before DNS: one value of 16,384 characters is sent", async () => {
	const value = "v".repeat(16_384);
	front.answerNext({ status: 200, body: "{}" });
	expect((await request(post([["a", value]]))).status).toBe(200);
	expect(Buffer.from(front.requests[0]?.body ?? []).toString()).toBe(`a=${value}`);
	expectCalls(1);
});

it("A policy with allowLocal: true is refused before DNS", async () => {
	const error = await refusal(discover({ ...base(), policy: { ...policy, allowLocal: true } }));
	expect(error.code).toBe("UNAVAILABLE");
	expect(error.facts).toEqual({ detail: "network", sent: false });
	expectNoCall();
});

it.each([
	["127.0.0.1", [{ address: "127.0.0.1", family: 4 }]],
	["::1", [{ address: "::1", family: 6 }]],
	["10.0.0.5", [{ address: "10.0.0.5", family: 4 }]],
	["192.168.1.2", [{ address: "192.168.1.2", family: 4 }]],
	["100.64.0.1", [{ address: "100.64.0.1", family: 4 }]],
	["169.254.169.254", [{ address: "169.254.169.254", family: 4 }]],
	["a public and a private address", [PIN, { address: "10.0.0.5", family: 4 }]],
	["an empty list", []],
	["a resolver that fails", new Error("DYTEST resolve failed")],
] as const)("Answers refused before any connection: %s", async (_name, answers) => {
	const error = await refusal(front.net(() => discoverSiwc(base()), answers));
	expect(error.code).toBe("UNAVAILABLE");
	expect(error.facts).toEqual({ detail: "network", sent: false });
	expectNoCall([HOST]);
});

it("A front whose certificate names only guard.example is refused during TLS", async () => {
	const other = await startSiwcAuthFront({ certificateNames: ["guard.example"] });
	try {
		const error = await refusal(other.net(() => discoverSiwc(base())));
		expect(error.code).toBe("UNAVAILABLE");
		expect(error.facts).toEqual({ detail: "network", sent: false });
		expectCalls(1, other);
		expect(other.requests).toEqual([]);
		expect(other.fake.recorder.takeRequests()).toEqual([]);
	} finally {
		await other.close();
	}
	expectNoCall();
});

it.each([301, 302, 303, 307, 308] as const)(
	"Acceptance: a redirect is never followed: %i",
	async (status) => {
		front.fake.enqueueRedirect({ path: SIWC_AUTH_PATHS.discovery, status });
		const error = await refusal(discover());
		expect(error.code).toBe("UNAVAILABLE");
		expect(error.facts).toEqual({ status, detail: "redirect", sent: true });
		expect(front.requests).toHaveLength(1);
		expect(front.fake.queued().redirect).toBe(0);
		expect(front.fake.recorder.takeRequests()).toHaveLength(1);
		expectCalls(1);
	},
);

it("Acceptance: a redirect is never followed: a same-origin Location", async () => {
	front.fake.enqueueRedirect({
		path: SIWC_AUTH_PATHS.discovery,
		status: 302,
		location: SIWC_DISCOVERY_URL,
	});
	const error = await refusal(discover());
	expect(error.facts).toEqual({ status: 302, detail: "redirect", sent: true });
	expect(front.fake.recorder.takeRequests()).toHaveLength(1);
	expectCalls(1);
});

it.each([307, 308])(
	"Acceptance: a redirect is never followed: a POST answered %i",
	async (status) => {
		front.answerNext({ status, headers: { location: SIWC_AUTH_ENDPOINTS.token } });
		const error = await refusal(request(post([["grant_type", "DYTEST-grant"]])));
		expect(error.code).toBe("UNAVAILABLE");
		expect(error.facts).toEqual({ status, detail: "redirect", sent: true });
		expect(front.requests).toHaveLength(1);
		expectCalls(1);
	},
);

it.each([300, 304, 399])(
	"Acceptance: a redirect is never followed: any other 3xx, %i",
	async (status) => {
		front.answerNext({ status, headers: { location: `${ELSEWHERE}/DYTEST-moved` } });
		const error = await refusal(discover());
		expect(error.code).toBe("UNAVAILABLE");
		expect(error.facts).toEqual({ status, detail: "redirect", sent: true });
		expect(front.requests).toHaveLength(1);
		expectCalls(1);
	},
);

it("Answer limits: another content encoding", async () => {
	const encodings = ["gzip", "br", "deflate"];
	for (const encoding of encodings) {
		front.answerNext({ status: 200, headers: { "content-encoding": encoding }, body: "{}" });
		const error = await refusal(request());
		expect(error.code).toBe("UNAVAILABLE");
		expect(error.facts).toEqual({ status: 200, detail: "encoding", sent: true });
	}
	expectCalls(encodings.length);
});

it("Answer limits: a status past 599", async () => {
	front.answerNext({ status: 600, body: "{}" });
	const error = await refusal(request());
	expect(error.code).toBe("UNAVAILABLE");
	expect(error.facts).toEqual({ status: 600, detail: "network", sent: true });
	expectCalls(1);
});

it("Answer limits: the size of the body", async () => {
	const frame = JSON.stringify({ ...DOCUMENT, padding: "" }).length;
	const padded = JSON.stringify({ ...DOCUMENT, padding: "p".repeat(MAX - frame) });
	expect(Buffer.byteLength(padded)).toBe(MAX);
	front.answerNext({ status: 200, body: `${padded} ` }, { status: 200, body: padded });
	const error = await refusal(discover());
	expect(error.code).toBe("UNAVAILABLE");
	expect(error.facts).toEqual({ status: 200, detail: "too large", sent: true });
	expect(await discover()).toEqual(LIVE);
	expectCalls(2);
});

it("Answer limits: the limit the call sets", async () => {
	const call = { ...get(), maxBytes: 10 };
	front.answerNext({ status: 200, body: `"${"p".repeat(8)}"` });
	expect((await request(call)).json).toBe("p".repeat(8));
	front.answerNext({ status: 200, body: `"${"p".repeat(9)}"` });
	const error = await refusal(request(call));
	expect(error.code).toBe("UNAVAILABLE");
	expect(error.facts).toEqual({ status: 200, detail: "too large", sent: true });
	expectCalls(2);
});

it("Answer limits: a slow answer", async () => {
	front.fake.faults.add({ kind: "latency", ms: Number.POSITIVE_INFINITY });
	const error = await refusal(discover({ ...base(), timeoutMs: 200 }));
	expect(error.code).toBe("UNAVAILABLE");
	expect(error.facts).toEqual({ detail: "timeout", sent: true });
	await vi.waitFor(() => expect(front.open()).toBe(0));
	expectCalls(1);
});

it("Answer limits: the 30 s limit when the caller sets none", async () => {
	front.answerNext({ hold: true });
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		let settled = false;
		const call = refusal(discover()).finally(() => {
			settled = true;
		});
		const turns = async (): Promise<void> => {
			for (let turn = 0; turn < 20 && !settled; turn++)
				await new Promise((resolve) => setImmediate(resolve));
		};
		await front.nextRequest();
		vi.advanceTimersByTime(29_999);
		await turns();
		expect(settled).toBe(false);
		vi.advanceTimersByTime(1);
		await turns();
		expect(settled).toBe(true);
		const error = await call;
		expect(error.code).toBe("UNAVAILABLE");
		expect(error.facts).toEqual({ detail: "timeout", sent: true });
	} finally {
		vi.useRealTimers();
	}
	await vi.waitFor(() => expect(front.open()).toBe(0));
	expectCalls(1);
});

it("Answer limits: an answer that stalls after its first body bytes", async () => {
	let begun = Promise.withResolvers<void>();
	// The real pinned connection, which reports the first body bytes the call receives.
	const reporting: SiwcNetwork["createPinnedHttpsConnection"] = (...args) => {
		const connection = createPinnedHttpsConnection(...args);
		const { resolve } = begun;
		return {
			options: connection.options,
			guard(request, expired, ready, fail) {
				request.once("response", (response) => response.once("data", () => resolve()));
				connection.guard(request, expired, ready, fail);
			},
			destroy: () => connection.destroy(),
		};
	};
	const stalled = (more: Partial<SiwcAuthContext> = {}): Promise<SiwcAuthError> => {
		begun = Promise.withResolvers<void>();
		front.answerNext({ status: 200, body: '{"p":"', stall: true });
		const context = { ...base(), network: { ...network, createPinnedHttpsConnection: reporting } };
		return refusal(request(get(), { ...context, ...more }));
	};
	const timedOut = { status: 200, detail: "timeout", sent: true };
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		for (const timeoutMs of [200, undefined]) {
			let settled = false;
			const call = stalled({ timeoutMs }).finally(() => {
				settled = true;
			});
			const turns = async (): Promise<void> => {
				for (let turn = 0; turn < 20 && !settled; turn++)
					await new Promise((resolve) => setImmediate(resolve));
			};
			await begun.promise;
			vi.advanceTimersByTime((timeoutMs ?? 30_000) - 1);
			await turns();
			expect(settled).toBe(false);
			vi.advanceTimersByTime(1);
			await turns();
			expect(settled).toBe(true);
			const error = await call;
			expect([error.code, error.facts]).toEqual(["UNAVAILABLE", timedOut]);
		}
	} finally {
		vi.useRealTimers();
	}
	const deadline = new AbortController();
	const late = stalled({ deadline: deadline.signal });
	await begun.promise;
	deadline.abort();
	const expired = await late;
	expect([expired.code, expired.facts]).toEqual(["UNAVAILABLE", timedOut]);
	const cancel = new AbortController();
	const cancelled = stalled({ signal: cancel.signal });
	await begun.promise;
	cancel.abort();
	const error = await cancelled;
	expect([error.code, error.facts]).toEqual(["UNAVAILABLE", { ...timedOut, detail: "aborted" }]);
	await vi.waitFor(() => expect(front.open()).toBe(0));
	expect(front.requests).toHaveLength(4);
	expectCalls(4);
});

it("Answer limits: a dropped connection and an oversized header block", async () => {
	front.fake.faults.add({ kind: "drop" });
	const dropped = await refusal(discover());
	expect(dropped.code).toBe("UNAVAILABLE");
	expect(dropped.facts).toEqual({ detail: "network", sent: true });
	front.answerNext({ status: 200, headers: { "x-padding": "p".repeat(16_385) }, body: "{}" });
	const overflowed = await refusal(discover());
	expect(overflowed.code).toBe("UNAVAILABLE");
	expect(overflowed.facts).toEqual({ detail: "network", sent: true });
	expectCalls(2);
});

it("Answer limits: an answer that declares no length", async () => {
	const body = JSON.stringify(DOCUMENT);
	const cut = body.slice(0, 40);
	const head = (status: string, ...fields: readonly string[]): string =>
		[status, ...fields, CRLF].join(CRLF);
	const chunked = (bytes: Uint8Array): Buffer =>
		Buffer.concat([
			Buffer.from(`${bytes.length.toString(16)}${CRLF}`),
			bytes,
			Buffer.from(`${CRLF}0${CRLF}${CRLF}`),
		]);
	const ok = "HTTP/1.1 200 OK";
	const closed = head(ok, "connection: close");
	const length = head(ok, `content-length: ${body.length}`);
	// Only the connection's close ends these bodies, so a cut one reads like a whole one.
	const unframed: readonly (readonly [string, string, number])[] = [
		["HTTP/1.1, whole", `${closed}${body}`, 200],
		["HTTP/1.1, cut", `${closed}${cut}`, 200],
		["HTTP/1.0, whole", `${head("HTTP/1.0 200 OK")}${body}`, 200],
		["HTTP/1.0, cut", `${head("HTTP/1.0 200 OK")}${cut}`, 200],
		["a 400", `${head("HTTP/1.1 400 Bad Request", "connection: close")}${body}`, 400],
		["a coding without chunked", `${head(ok, "transfer-encoding: identity")}${body}`, 200],
		[
			"chunked before another coding",
			`${head(ok, "transfer-encoding: chunked, gzip")}${body}`,
			200,
		],
	];
	for (const [name, raw, status] of unframed) {
		front.answerNext({ raw });
		const error = await refusal(discover());
		expect([error.code, error.facts], name).toEqual([
			"UNAVAILABLE",
			{ status, detail: "network", sent: true },
		]);
	}
	// Refused at the head, before any body is read, so a body past the limit isn't 'too large'.
	front.answerNext({ raw: `${closed}${"p".repeat(MAX + 1)}` });
	const large = await refusal(discover());
	expect([large.code, large.facts]).toEqual([
		"UNAVAILABLE",
		{ status: 200, detail: "network", sent: true },
	]);
	// A declared length, or chunked as the last coding, shows the same cut.
	const chunks = Buffer.concat([
		Buffer.from(head(ok, "transfer-encoding: chunked")),
		chunked(Buffer.from(body)).subarray(0, 40),
	]);
	for (const raw of [`${length}${cut}`, chunks]) {
		front.answerNext({ raw });
		const error = await refusal(discover());
		expect([error.code, error.facts]).toEqual([
			"UNAVAILABLE",
			{ status: 200, detail: "network", sent: true },
		]);
	}
	front.answerNext(
		{ raw: `${length}${body}` },
		{
			raw: Buffer.concat([
				Buffer.from(head(ok, "Transfer-Encoding: Chunked")),
				chunked(Buffer.from(body)),
			]),
		},
	);
	expect(await discover()).toEqual(LIVE);
	expect(await discover()).toEqual(LIVE);
	// A coding before the last chunked one is neither undone nor refused, so the body stays coded.
	const coded = head(ok, "transfer-encoding: gzip, chunked");
	front.answerNext({ raw: Buffer.concat([Buffer.from(coded), chunked(gzipSync(body))]) });
	const unread = await refusal(discover());
	expect([unread.code, unread.facts]).toEqual([
		"SIGN_IN_FAILED",
		{ status: 200, detail: "discovery: document", sent: true },
	]);
	// A 204 has no body to frame.
	front.answerNext({ raw: head("HTTP/1.1 204 No Content") });
	expect(await request()).toEqual({
		status: 204,
		requestId: undefined,
		json: undefined,
		receivedAt: NOW,
	});
	expectCalls(unframed.length + 7);
});

it("Each call destroys its connection and zeroes the body it read", async () => {
	let destroyed = 0;
	const read: Buffer[] = [];
	// The real pinned connection, with its destroy() counted and the answer's body chunks kept.
	const counted: SiwcNetwork["createPinnedHttpsConnection"] = (...args) => {
		const connection = createPinnedHttpsConnection(...args);
		return {
			options: connection.options,
			guard(request, expired, ready, fail) {
				request.once("response", (response) => {
					response.on("data", (chunk: Buffer) => read.push(chunk));
				});
				connection.guard(request, expired, ready, fail);
			},
			destroy() {
				destroyed += 1;
				connection.destroy();
			},
		};
	};
	const context = { ...base(), network: { ...network, createPinnedHttpsConnection: counted } };
	expect(await front.net(() => discoverSiwc(context))).toEqual(LIVE);
	expect(destroyed).toBe(1);
	expect(read.length).toBeGreaterThan(0);
	expect(read.filter((chunk) => chunk.some((byte) => byte !== 0))).toEqual([]);
	front.answerNext({ status: 302, headers: { location: SIWC_DISCOVERY_URL } });
	const error = await refusal(front.net(() => discoverSiwc(context)));
	expect(error.facts).toEqual({ status: 302, detail: "redirect", sent: true });
	expect(destroyed).toBe(2);
	// Past the limit: the chunks kept so far and the one that broke it are all zeroed.
	const before = read.length;
	front.answerNext({ status: 200, body: "p".repeat(MAX + 1) });
	const large = await refusal(front.net(() => discoverSiwc(context)));
	expect(large.facts).toEqual({ status: 200, detail: "too large", sent: true });
	expect(read.length).toBeGreaterThan(before);
	expect(read.filter((chunk) => chunk.some((byte) => byte !== 0))).toEqual([]);
	expect(destroyed).toBe(3);
	expectCalls(3);
});

it("The caller's deadline", async () => {
	front.answerNext({ hold: true });
	const deadline = new AbortController();
	const call = refusal(discover({ ...base(), deadline: deadline.signal }));
	await front.nextRequest();
	deadline.abort();
	const late = await call;
	expect(late.code).toBe("UNAVAILABLE");
	expect(late.facts).toEqual({ detail: "timeout", sent: true });
	expectCalls(1);
	front.reset();
	const early = await refusal(discover({ ...base(), deadline: AbortSignal.abort() }));
	expect(early.code).toBe("UNAVAILABLE");
	expect(early.facts).toEqual({ detail: "timeout", sent: false });
	expectNoCall();
});

it("Cancellation", async () => {
	front.answerNext({ hold: true });
	const cancel = new AbortController();
	const call = refusal(discover({ ...base(), signal: cancel.signal }));
	await front.nextRequest();
	cancel.abort();
	const late = await call;
	expect(late.code).toBe("UNAVAILABLE");
	expect(late.facts).toEqual({ detail: "aborted", sent: true });
	await vi.waitFor(() => expect(front.open()).toBe(0));
	expectCalls(1);
	front.reset();
	const before = new AbortController();
	const early = await refusal(
		front.net(
			() => discoverSiwc({ ...base(), signal: before.signal }),
			async () => {
				before.abort();
				return [PIN];
			},
		),
	);
	expect(early.code).toBe("UNAVAILABLE");
	expect(early.facts).toEqual({ detail: "aborted", sent: false });
	expectNoCall([HOST]);
	front.reset();
	const already = await refusal(discover({ ...base(), signal: AbortSignal.abort() }));
	expect(already.code).toBe("UNAVAILABLE");
	expect(already.facts).toEqual({ detail: "aborted", sent: false });
	expectNoCall();
});

it("Cancellation: a signal whose own members hide its abort", async () => {
	const cancel = new AbortController();
	const { signal } = cancel;
	// The call follows the signal itself, never what its own members say.
	Object.defineProperty(signal, "addEventListener", { value: () => {} });
	Object.defineProperty(signal, "aborted", { get: () => false });
	front.answerNext({ hold: true });
	const call = refusal(discover({ ...base(), signal, timeoutMs: 5_000 }));
	await front.nextRequest();
	cancel.abort();
	const error = await call;
	expect(error.code).toBe("UNAVAILABLE");
	expect(error.facts).toEqual({ detail: "aborted", sent: true });
	await vi.waitFor(() => expect(front.open()).toBe(0));
	expectCalls(1);
});

it("A held answer is written once its after settles", async () => {
	for (const settle of ["resolve", "reject"] as const) {
		const gate = Promise.withResolvers<unknown>();
		gate.promise.catch(() => {});
		let done = false;
		front.answerNext({ status: 200, body: "{}", after: gate.promise });
		const call = request().finally(() => {
			done = true;
		});
		await front.nextRequest();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(done).toBe(false);
		gate[settle](new Error("DYTEST rejected gate"));
		expect((await call).status).toBe(200);
	}
	expectCalls(2);
});

it("A held answer is written once its after settles: a deadline while it is held", async () => {
	const gate = Promise.withResolvers<void>();
	const deadline = new AbortController();
	front.answerNext({ status: 200, body: "{}", after: gate.promise });
	const call = refusal(request(get(), { ...base(), deadline: deadline.signal }));
	await front.nextRequest();
	deadline.abort();
	const error = await call;
	expect(error.code).toBe("UNAVAILABLE");
	expect(error.facts).toEqual({ detail: "timeout", sent: true });
	await vi.waitFor(() => expect(front.open()).toBe(0));
	expectCalls(1);
	gate.resolve();
});

// Each row: the call, what its error says of sent and status, and how often it dialed the front.
const HAPPENED: readonly (readonly [
	string,
	() => Promise<SiwcAuthError>,
	boolean | undefined,
	number | undefined,
	number,
])[] = [
	[
		"a call of the wrong shape",
		() => refusal(request({ ...get(), maxBytes: 0 })),
		undefined,
		undefined,
		0,
	],
	["a refused URL", () => refusal(request(get(`${ORIGIN}/a?b`))), undefined, undefined, 0],
	[
		"a refused policy",
		() => refusal(request(get(), { ...base(), policy: { ...policy, allowLocal: true } })),
		false,
		undefined,
		0,
	],
	[
		"a resolver that fails",
		() => refusal(front.net(() => siwcAuthRequest(get(), base()), new Error("DYTEST resolve"))),
		false,
		undefined,
		0,
	],
	[
		"a refused answer",
		() =>
			refusal(
				front.net(() => siwcAuthRequest(get(), base()), [{ address: "10.0.0.5", family: 4 }]),
			),
		false,
		undefined,
		0,
	],
	[
		"a TLS failure",
		async () => {
			// A front whose certificate names only guard.example takes the place of the default one.
			await front.close();
			front = await startSiwcAuthFront({ certificateNames: ["guard.example"] });
			return refusal(request());
		},
		false,
		undefined,
		1,
	],
	[
		"a held request whose deadline fires",
		async () => {
			const deadline = new AbortController();
			front.answerNext({ hold: true });
			const call = refusal(request(get(), { ...base(), deadline: deadline.signal }));
			await front.nextRequest();
			deadline.abort();
			return call;
		},
		true,
		undefined,
		1,
	],
	[
		"a redirect",
		() => {
			front.answerNext({ status: 302, headers: { location: SIWC_DISCOVERY_URL } });
			return refusal(request());
		},
		true,
		302,
		1,
	],
	[
		"a gzip body",
		() => {
			front.answerNext({ status: 200, headers: { "content-encoding": "gzip" }, body: "{}" });
			return refusal(request());
		},
		true,
		200,
		1,
	],
	[
		"a 503",
		() => {
			front.answerNext({ status: 503, body: "{}" });
			return refusal(discover());
		},
		true,
		503,
		1,
	],
	[
		"another issuer",
		() => {
			front.answerNext(json({ ...DOCUMENT, issuer: `${ORIGIN}/` }));
			return refusal(discover());
		},
		true,
		200,
		1,
	],
];

it.each(HAPPENED)(
	"Errors carry sent and status as they happened: %s",
	async (_name, provoke, sent, status, dials) => {
		const { facts } = await provoke();
		expect([facts.sent, facts.status]).toEqual([sent, status]);
		expect(["sent" in facts, "status" in facts]).toEqual([
			sent !== undefined,
			status !== undefined,
		]);
		// A TLS failure dials the pin but sends nothing; every other call that dials also sends.
		expect(front.dialed).toEqual(Array.from({ length: dials }, () => DIALED));
		expect(front.connections()).toBe(dials);
	},
);

it("Errors carry sent and status as they happened: a clock that fails once the answer is in", async () => {
	const late: readonly (() => number)[] = [
		() => {
			throw new Error("DYTEST clock");
		},
		() => -1,
		() => 1.5,
	];
	for (const after of late) {
		let reads = 0;
		const failing: Clock = {
			...clock,
			wallMs: () => {
				reads += 1;
				return reads === 1 ? NOW : after();
			},
		};
		front.answerNext({ status: 200, body: "{}" });
		const error = await refusal(request(get(), { ...base(), clock: failing }));
		expect(error.code).toBe("UNAVAILABLE");
		expect(error.facts).toEqual({ status: 200, detail: "network", sent: true });
		expect(reads).toBe(2);
	}
	expectCalls(late.length);
});

it("Request ids and the identifier rule", async () => {
	expect(SIWC_IDENTIFIER.source).toBe(`^[A-Za-z0-9_.[${BACKSLASH}]-]{1,80}$`);
	expect(siwcIdentifier("a".repeat(80))).toBe("a".repeat(80));
	expect(siwcIdentifier("[0]")).toBe("[0]");
	for (const dropped of ["a".repeat(81), "a b", "", 7, null, undefined, ["a"]])
		expect(siwcIdentifier(dropped)).toBeUndefined();
	expect((await request()).requestId).toMatch(/^DYTEST_req_\d+$/);
	const headers: readonly (string | readonly string[])[] = [
		"DYTEST request",
		"a".repeat(81),
		["DYTEST-request-1", "DYTEST-request-2"],
	];
	for (const value of headers) {
		front.answerNext({ status: 200, headers: { "x-request-id": value }, body: "{}" });
		expect(await request()).toMatchObject({ status: 200, requestId: undefined });
	}
	front.answerNext({ status: 200, headers: { "X-Request-Id": "DYTEST-request-1" }, body: "{}" });
	expect((await request()).requestId).toBe("DYTEST-request-1");
	expectCalls(5);
});

it("Request ids and the identifier rule: an error built directly keeps only identifiers", () => {
	for (const value of [`${ELSEWHERE}/DYTEST-code`, "DYTEST code", "a".repeat(81), ""]) {
		const error = new SiwcAuthError("UNAVAILABLE", {
			apiCode: value,
			requestId: value,
			detail: "status",
		});
		expect(error.facts).toEqual({ detail: "status" });
	}
	const named = new SiwcAuthError("REAUTH_REQUIRED", {
		apiCode: "invalid_grant",
		requestId: "DYTEST-request-1",
	});
	expect(named.facts).toEqual({ apiCode: "invalid_grant", requestId: "DYTEST-request-1" });
	expectNoCall();
});

it("No work at import", async () => {
	const connect = vi.spyOn(net.Socket.prototype, "connect");
	try {
		vi.resetModules();
		await import("../src/auth-host.ts");
		await import("../src/discovery.ts");
		await import("../src/registration.ts");
		expect(connect).not.toHaveBeenCalled();
		expect(tripped).toEqual([]);
	} finally {
		connect.mockRestore();
	}
	expectNoCall();
});

it("Structure: the transport, discovery and registration modules", () => {
	const read = (name: string): string =>
		readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
	const sources = ["auth-host.ts", "discovery.ts", "registration.ts"].map(
		(name) => [name, read(`src/${name}`)] as const,
	);
	// No way to the hub's output: no process or console under any name, no module that writes to a
	// file descriptor.
	const output =
		/\b(?:process|console|globalThis|debuglog)\b|["'](?:node:)?(?:fs|process|console)(?:\/[\w/]*)?["']/g;
	for (const [name, text] of sources) {
		expect(text, name).not.toMatch(/\bfetch\s*\(|globalThis\s*[.[]\s*["']?fetch/);
		expect(text, name).not.toMatch(/process\s*[.[]\s*["']?env/);
		expect(
			[...text.matchAll(output)].map(([found]) => found),
			name,
		).toEqual([]);
		expect(/["']node:https["']/.test(text), name).toBe(name === "auth-host.ts");
	}
	// The host ID comes from the crypto generator, never from a counter, the clock or Math.random.
	const registration = read("src/registration.ts");
	expect(registration).toMatch(
		/^import\s*\{[^}]*\brandomUUID\b[^}]*\}\s*from\s*["']node:crypto["']/m,
	);
	expect(registration).not.toMatch(/\bMath\s*[.[]\s*["']?random\b|\bDate\s*[.[]\s*["']?now\b/);
	const manifest = JSON.parse(read("package.json")) as Record<string, Record<string, string>>;
	const linked = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]
		.flatMap((group) => Object.keys(manifest[group] ?? {}))
		.filter((name) => /siwc|dynamic[-_]agent/i.test(name));
	expect(linked).toEqual([]);
	expectNoCall();
});

it("Fixed values match the fake and the protocol's values", () => {
	expect(SIWC_ISSUER).toBe(SIWC_AUTH_ISSUER);
	expect(SIWC_ISSUER_HOST).toBe(SIWC_AUTH_HOST);
	expect(SIWC_RESOURCE).toBe(SIWC_AUTH_RESOURCE);
	expect(SIWC_SCOPES).toEqual(SIWC_AUTH_SCOPES);
	expect(SIWC_PLAN_SCOPE).toBe(SIWC_AUTH_PLAN_SCOPE);
	expect(SIWC_REGISTRATION_CLIENT_ID).toBe(SIWC_AUTH_REGISTRATION_CLIENT);
	expect(SIWC_DISCOVERY_URL).toBe(SIWC_AUTH_ENDPOINTS.discovery);
	expect(SIWC_AUTHORIZATION_ENDPOINT).toBe(SIWC_AUTH_ENDPOINTS.authorization);
	expect(SIWC_FIXED_VALUES).toEqual({
		issuer: "https://auth.openai.com",
		issuerHost: "auth.openai.com",
		authorizationPath: "/api/accounts/authorize",
		apiOrigin: "https://api.openai.com",
		apiHost: "api.openai.com",
		resource: "https://api.openai.com/v1",
		scopes: [
			"openid",
			"profile",
			"email",
			"offline_access",
			"resource.invoke",
			"chatgpt.tokens.use.direct",
		],
		planScope: "chatgpt.tokens.use.direct",
		registrationClientId: "dynamic_agent_client",
		agentNameHint: "DraftYak",
		callback: { host: "127.0.0.1", port: 1455, path: "/auth/callback" },
		windowMs: 600_000,
		authorizationUrlMax: 8_192,
	});
	expect(Object.isFrozen(SIWC_FIXED_VALUES) && Object.isFrozen(SIWC_SCOPES)).toBe(true);
	expectNoCall();
});

it("Positive control", async () => {
	const endpoints = await discover();
	expect(endpoints).toEqual(LIVE);
	expect(Object.isFrozen(endpoints)).toBe(true);
	front.answerNext(json(DOCUMENT));
	expect(await discover()).toEqual(LIVE);
	expectCalls(2);
});

it.each([
	`${ORIGIN}/`,
	`http://${HOST}`,
	"https://AUTH.OPENAI.COM",
	`${ORIGIN}:443`,
	ELSEWHERE,
	`${ORIGIN}.evil.example`,
])("Acceptance: another issuer: %s", async (issuer) => {
	front.fake.enqueueDiscovery({ kind: "issuer", issuer });
	const error = await refusal(discover());
	expect(error.code).toBe("SIGN_IN_FAILED");
	expect(error.facts).toMatchObject({ status: 200, detail: "discovery: issuer", sent: true });
	expectCalls(1);
});

it("Acceptance: another issuer: a document with none", async () => {
	front.answerNext(json(without("issuer")));
	const error = await refusal(discover());
	expect(error.code).toBe("SIGN_IN_FAILED");
	expect(error.facts).toEqual({ status: 200, detail: "discovery: issuer", sent: true });
	expectCalls(1);
});

const OFF_ORIGIN = [
	["another host", `${ELSEWHERE}/DYTEST-endpoint`],
	["another port", `${ORIGIN}:8443/DYTEST-endpoint`],
	["http:", `http://${HOST}/DYTEST-endpoint`],
	["userinfo", `https://user@${HOST}/DYTEST-endpoint`],
	["a query", `${ORIGIN}/DYTEST-endpoint?a=1`],
	["a fragment", `${ORIGIN}/DYTEST-endpoint#a`],
	["a :443 spelling", `${ORIGIN}:443/DYTEST-endpoint`],
	["an upper-case spelling", "https://AUTH.OPENAI.COM/DYTEST-endpoint"],
	...LOOK_ALIKES.map(([name, origin]) => [name, `${origin}/DYTEST-endpoint`] as const),
] as const;

it.each(FIELDS.flatMap((field) => OFF_ORIGIN.map(([name, url]) => [field, name, url] as const)))(
	"Acceptance: an endpoint off the issuer's origin: %s with %s",
	async (field, _name, url) => {
		// The fake scripts visible ASCII only; any other spelling goes out in a raw document.
		if (/^[!-~]+$/.test(url))
			front.fake.enqueueDiscovery({ kind: "endpoint", field: field as "jwks_uri", url });
		else front.answerNext(json({ ...DOCUMENT, [field]: url }));
		const error = await refusal(discover());
		expect(error.code).toBe("SIGN_IN_FAILED");
		expect(error.facts).toMatchObject({ status: 200, detail: `discovery: ${field}`, sent: true });
		expectCalls(1);
	},
);

it.each(FIELDS)("An endpoint needs a path: %s at the issuer's bare root", async (field) => {
	front.fake.enqueueDiscovery({ kind: "endpoint", field: field as "jwks_uri", url: `${ORIGIN}/` });
	const error = await refusal(discover());
	expect(error.code).toBe("SIGN_IN_FAILED");
	expect(error.facts).toMatchObject({ status: 200, detail: `discovery: ${field}`, sent: true });
	expectCalls(1);
});

// The authorization endpoint, which only the owner's browser opens, in spellings a server may read
// as that endpoint.
const AUTHORIZATION_SPELLINGS = [
	["as it is", SIWC_AUTHORIZATION_ENDPOINT],
	["with a trailing slash", `${SIWC_AUTHORIZATION_ENDPOINT}/`],
	["with a repeated slash", `${ORIGIN}/api//accounts/authorize`],
	["with a leading double slash", `${ORIGIN}//api/accounts/authorize`],
	["with several trailing slashes", `${SIWC_AUTHORIZATION_ENDPOINT}///`],
	["with an encoded letter", `${ORIGIN}/api/accounts/authoriz%65`],
	["with encoded slashes", `${ORIGIN}/api%2Faccounts%2fauthorize`],
	["encoded twice", `${ORIGIN}/api/accounts/authoriz%2565`],
	["in upper case", `${ORIGIN}/API/ACCOUNTS/AUTHORIZE`],
	["with one letter in upper case", `${ORIGIN}/api/accounts/Authorize`],
	["with a path parameter", `${SIWC_AUTHORIZATION_ENDPOINT};x`],
	["with a path parameter mid-path", `${ORIGIN}/api;x/accounts/authorize`],
] as const;
const CALLED = [
	["token_endpoint", "token"],
	["revocation_endpoint", "revocation"],
	["jwks_uri", "jwks"],
] as const;

it.each(
	CALLED.flatMap(([field, key]) =>
		AUTHORIZATION_SPELLINGS.map(([name, url]) => [field, name, key, url] as const),
	),
)(
	"An endpoint the hub calls is never the authorization endpoint: %s, %s",
	async (field, _name, key, url) => {
		// The URL parser keeps each spelling as written, so only the endpoint rule refuses it.
		expect(new URL(url).href).toBe(url);
		front.fake.enqueueDiscovery({ kind: "endpoint", field, url });
		const error = await refusal(discover());
		expect(error.code).toBe("SIGN_IN_FAILED");
		expect(error.facts).toMatchObject({ status: 200, detail: `discovery: ${field}`, sent: true });
		expect(checkSiwcEndpoints({ ...LIVE, [key]: url })).toBeUndefined();
		expectCalls(1);
	},
);

// The transport refuses the same spellings, so a caller that builds its own URL can't send there.
it.each(AUTHORIZATION_SPELLINGS)(
	"Refused before DNS: the authorization endpoint %s",
	async (_name, url) => {
		for (const call of [get(url), { ...post([["a", "b"]]), url }]) {
			const error = await refusal(request(call));
			expect([error.code, error.facts]).toEqual(["SIGN_IN_FAILED", { detail: "url" }]);
		}
		expectNoCall();
	},
);

// An escape in an ordinary path is refused too, not only one that spells the authorization path.
it.each([
	["token_endpoint", "token", `${ORIGIN}/api/accounts/oauth/tok%65n`],
	["revocation_endpoint", "revocation", `${ORIGIN}/api/accounts/oauth/revok%65`],
	["jwks_uri", "jwks", `${ORIGIN}/.well-known/jwk%73.json`],
] as const)("An endpoint the hub calls holds no escape: %s", async (field, key, url) => {
	expect(new URL(url).href).toBe(url);
	front.fake.enqueueDiscovery({ kind: "endpoint", field, url });
	const error = await refusal(discover());
	expect(error.code).toBe("SIGN_IN_FAILED");
	expect(error.facts).toMatchObject({ status: 200, detail: `discovery: ${field}`, sent: true });
	expect(checkSiwcEndpoints({ ...LIVE, [key]: url })).toBeUndefined();
	expectCalls(1);
});

it("Acceptance: a missing revocation endpoint", async () => {
	front.fake.enqueueDiscovery({ kind: "remove", field: "revocation_endpoint" });
	const error = await refusal(discover());
	expect(error.code).toBe("SIGN_IN_FAILED");
	expect(error.facts).toMatchObject({ detail: "discovery: revocation_endpoint", sent: true });
	for (const field of FIELDS) {
		front.answerNext(json(without(field)));
		const missing = await refusal(discover());
		expect(missing.code).toBe("SIGN_IN_FAILED");
		expect(missing.facts).toEqual({ status: 200, detail: `discovery: ${field}`, sent: true });
	}
	expectCalls(5);
});

it("The authorization endpoint is pinned", async () => {
	front.fake.enqueueDiscovery(
		{ kind: "endpoint", field: "authorization_endpoint", url: `${ORIGIN}/oauth/authorize` },
		{ kind: "endpoint", field: "token_endpoint", url: `${ORIGIN}/DYTEST-token` },
	);
	const error = await refusal(discover());
	expect(error.code).toBe("SIGN_IN_FAILED");
	expect(error.facts).toMatchObject({ detail: "discovery: authorization_endpoint", sent: true });
	expect(await discover()).toEqual({ ...LIVE, token: `${ORIGIN}/DYTEST-token` });
	expectCalls(2);
});

it("Raw documents through answerNext", async () => {
	const named = { "x-request-id": "DYTEST-request-1" };
	const requestId = "DYTEST-request-1";
	const large = "p".repeat(MAX + 1);
	const cases: readonly (readonly [SiwcAuthFrontAnswer, string, object])[] = [
		[{ status: 404, body: "{}" }, "SIGN_IN_FAILED", { status: 404, detail: "discovery: status" }],
		// The status decides the class of a body refused for its size too.
		[{ status: 404, body: large }, "SIGN_IN_FAILED", { status: 404, detail: "discovery: status" }],
		[{ status: 503, body: large }, "UNAVAILABLE", { status: 503, detail: "status" }],
		// A refusal keeps the answer's request id.
		[
			{ status: 404, headers: named, body: large },
			"SIGN_IN_FAILED",
			{ status: 404, requestId, detail: "discovery: status" },
		],
		[
			{ status: 503, headers: named, body: "{}" },
			"UNAVAILABLE",
			{ status: 503, requestId, detail: "status" },
		],
		[
			{ ...json({ ...DOCUMENT, jwks_uri: 7 }), headers: named },
			"SIGN_IN_FAILED",
			{ status: 200, requestId, detail: "discovery: jwks_uri" },
		],
		[
			{ status: 404, headers: { "content-encoding": "gzip" }, body: "{}" },
			"SIGN_IN_FAILED",
			{ status: 404, detail: "discovery: status" },
		],
		[json(DOCUMENT, 201), "SIGN_IN_FAILED", { status: 201, detail: "discovery: status" }],
		[{ status: 429, body: "{}" }, "UNAVAILABLE", { status: 429, detail: "status" }],
		[{ status: 500, body: "{}" }, "UNAVAILABLE", { status: 500, detail: "status" }],
		[{ status: 503, body: "{}" }, "UNAVAILABLE", { status: 503, detail: "status" }],
		[
			{ status: 503, headers: { "content-encoding": "gzip" }, body: "{}" },
			"UNAVAILABLE",
			{ status: 503, detail: "status" },
		],
		...[
			"DYTEST not JSON",
			"[]",
			JSON.stringify("DYTEST"),
			"null",
			"",
			`${BOM}${JSON.stringify(DOCUMENT)}`,
			Uint8Array.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]),
			`{"issuer":"${ORIGIN}",${JSON.stringify(DOCUMENT).slice(1)}`,
		].map(
			(body) =>
				[
					{ status: 200, body },
					"SIGN_IN_FAILED",
					{ status: 200, detail: "discovery: document" },
				] as const,
		),
		...[7, [`${ORIGIN}/DYTEST-endpoint`], { url: `${ORIGIN}/DYTEST-endpoint` }].map(
			(value) =>
				[
					json({ ...DOCUMENT, jwks_uri: value }),
					"SIGN_IN_FAILED",
					{ status: 200, detail: "discovery: jwks_uri" },
				] as const,
		),
	];
	for (const [answer, code, facts] of cases) {
		front.answerNext(answer);
		const error = await refusal(discover());
		expect([error.code, error.facts]).toEqual([code, { ...facts, sent: true }]);
	}
	expectCalls(cases.length);
});

it("The fault script", async () => {
	const path = SIWC_AUTH_PATHS.discovery;
	front.fake.faults.add({ kind: "rate-limit", retryAfter: 1, path });
	front.fake.faults.add({ kind: "server-error", status: 503, path });
	for (const status of [429, 503]) {
		const error = await refusal(discover());
		expect(error.code).toBe("UNAVAILABLE");
		expect(error.facts).toEqual({ status, detail: "status", sent: true });
	}
	expect(front.fake.faults.pending()).toEqual([]);
	expectCalls(2);
});

it("checkSiwcEndpoints", async () => {
	const found = await discover();
	expect(checkSiwcEndpoints(found)).toEqual(LIVE);
	expect(Object.isFrozen(checkSiwcEndpoints({ ...LIVE }))).toBe(true);
	// The shortest endpoint has one path character, as the stored copy's CHECKs allow.
	expect(checkSiwcEndpoints({ ...LIVE, jwks: `${ORIGIN}/a` })).toEqual({
		...LIVE,
		jwks: `${ORIGIN}/a`,
	});
	const refused: unknown[] = [
		{ ...LIVE, issuer: `${ORIGIN}/` },
		{ ...LIVE, authorization: `${ORIGIN}/oauth/authorize` },
		...["token", "revocation", "jwks"].flatMap((name) =>
			[...OFF_ORIGIN.map(([, url]) => url), `${ORIGIN}/`].map((url) => ({ ...LIVE, [name]: url })),
		),
		{ ...LIVE, token: 7 },
		{ ...LIVE, jwks: undefined },
		{ issuer: LIVE.issuer, authorization: LIVE.authorization, token: LIVE.token, jwks: LIVE.jwks },
		{ ...LIVE, discovery: SIWC_DISCOVERY_URL },
		proxied({ ...LIVE }),
		accessor(LIVE, "token"),
		Object.create(LIVE),
		new Held(LIVE),
		[LIVE],
		JSON.stringify(LIVE),
		null,
		undefined,
	];
	for (const value of refused) expect(checkSiwcEndpoints(value)).toBeUndefined();
	expectCalls(1);
});

it("Errors are content-free", async () => {
	const canary = `${ELSEWHERE}/DYTEST-canary`;
	const provoked: readonly (readonly [SiwcAuthFrontAnswer, string])[] = [
		[{ status: 302, headers: { location: canary } }, "redirect"],
		[json({ ...DOCUMENT, token_endpoint: canary }), "discovery: token_endpoint"],
		[json({ ...DOCUMENT, issuer: canary }), "discovery: issuer"],
		[{ status: 404, body: canary }, "discovery: status"],
		[{ status: 503, headers: { "x-request-id": canary }, body: canary }, "status"],
		[
			{ status: 200, headers: { "x-request-id": "DYTEST canary" }, body: canary },
			"discovery: document",
		],
	];
	for (const [answer, detail] of provoked) {
		front.answerNext(answer);
		const error = await refusal(discover());
		expect(error.facts.detail).toBe(detail);
		expect(Object.keys(error.facts).toSorted()).toEqual(["detail", "sent", "status"]);
		const shown = [error.message, JSON.stringify(error), inspect(error, { depth: 8 }), error.stack];
		for (const text of shown) expect(text).not.toMatch(/canary|elsewhere/i);
	}
	expectCalls(provoked.length);
});

it("The descriptor", () => {
	expect(checkSiwcDescriptor(DESCRIPTOR)).toBeUndefined();
	expect(checkSiwcDescriptor({ ...DESCRIPTOR, scopes: [...SIWC_SCOPES] })).toBeUndefined();
	expect(
		checkSiwcDescriptor({ ...DESCRIPTOR, requiredGrantedScopes: ["email", "openid", "profile"] }),
	).toBeUndefined();
	expectNoCall();
});

it.each([
	["another kind", { ...DESCRIPTOR, kind: "oauth2" }, "kind"],
	["another public issuer", { ...DESCRIPTOR, issuer: "https://auth.example.com" }, "issuer"],
	["a trailing-slash issuer", { ...DESCRIPTOR, issuer: `${ORIGIN}/` }, "issuer"],
	["another resource", { ...DESCRIPTOR, resource: "https://api.openai.com/v2" }, "resource"],
	["five scopes", { ...DESCRIPTOR, scopes: SIWC_SCOPES.slice(1) }, "scopes"],
	["seven scopes", { ...DESCRIPTOR, scopes: [...SIWC_SCOPES, "DYTEST.scope"] }, "scopes"],
	["a repeated scope", { ...DESCRIPTOR, scopes: [...SIWC_SCOPES.slice(1), "profile"] }, "scopes"],
	[
		"six scopes, the plan scope swapped for another",
		{ ...DESCRIPTOR, scopes: [...SIWC_SCOPES.slice(0, 5), "DYTEST.other"] },
		"scopes",
	],
	[
		"six scopes, offline_access swapped for another",
		{
			...DESCRIPTOR,
			scopes: SIWC_SCOPES.map((scope) => (scope === "offline_access" ? "DYTEST.other" : scope)),
		},
		"scopes",
	],
	["scopes that aren't a list", { ...DESCRIPTOR, scopes: SIWC_SCOPES.join(" ") }, "scopes"],
	["a Proxy around the scopes", { ...DESCRIPTOR, scopes: proxied([...SIWC_SCOPES]) }, "scopes"],
	[
		"required scopes that aren't a list",
		{ ...DESCRIPTOR, requiredGrantedScopes: "openid" },
		"requiredGrantedScopes",
	],
	[
		"a Proxy around the required scopes",
		{ ...DESCRIPTOR, requiredGrantedScopes: proxied(["openid"]) },
		"requiredGrantedScopes",
	],
	[
		"a repeated required scope",
		{ ...DESCRIPTOR, requiredGrantedScopes: ["openid", "openid"] },
		"requiredGrantedScopes",
	],
	[
		"the plan scope required",
		{ ...DESCRIPTOR, requiredGrantedScopes: ["openid", SIWC_PLAN_SCOPE] },
		"requiredGrantedScopes",
	],
	[
		"offline_access required",
		{ ...DESCRIPTOR, requiredGrantedScopes: ["offline_access"] },
		"requiredGrantedScopes",
	],
	[
		"resource.invoke required",
		{ ...DESCRIPTOR, requiredGrantedScopes: ["resource.invoke"] },
		"requiredGrantedScopes",
	],
	["an extra member", { ...DESCRIPTOR, tokenEndpoint: `${ORIGIN}/DYTEST-token` }, "kind"],
	["a missing member", { ...DESCRIPTOR, resource: undefined }, "resource"],
	["a Proxy", proxied(DESCRIPTOR), "kind"],
	["another class", new Held(DESCRIPTOR), "kind"],
	["an accessor", accessor(DESCRIPTOR, "issuer"), "issuer"],
	["a list", [DESCRIPTOR], "kind"],
	["nothing", undefined, "kind"],
])("The descriptor: %s", async (_name, auth, member) => {
	const error = await refusal(Promise.resolve().then(() => checkSiwcDescriptor(auth)));
	expect(error.code).toBe("SIGN_IN_FAILED");
	expect(error.facts).toEqual({ detail: `descriptor: ${member}` });
	expectNoCall();
});
