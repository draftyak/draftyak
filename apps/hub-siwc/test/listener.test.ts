import { randomBytes } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { connect, createServer, type Server, type Socket } from "node:net";
import { format, inspect } from "node:util";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { SIWC_WINDOW_MS } from "../src/auth-host.ts";
import {
	openSiwcListener,
	SIWC_CALLBACK_PAGES,
	SIWC_LISTENER_ROUTES,
	type SiwcCallbackPage,
	type SiwcListener,
	type SiwcListenerOptions,
} from "../src/listener.ts";
import { SiwcSignInError } from "../src/sign-in-error.ts";
import { type ManualClock, manualClock } from "./support/manual-clock.ts";

// The listener's server as the test sees it: each listen's options, and a bind error to force.
const binds = vi.hoisted(() => ({
	options: [] as unknown[],
	fail: undefined as string | undefined,
}));
vi.mock("node:http", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:http")>();
	const createServer = (...args: unknown[]): ReturnType<typeof actual.createServer> => {
		const server = Reflect.apply(actual.createServer, actual, args) as ReturnType<
			typeof actual.createServer
		>;
		const listen = server.listen;
		server.listen = ((...given: unknown[]) => {
			binds.options.push(given[0]);
			const code = binds.fail;
			if (code === undefined) return Reflect.apply(listen, server, given);
			process.nextTick(() => server.emit("error", Object.assign(new Error(code), { code })));
			return server;
		}) as typeof server.listen;
		return server;
	};
	return { ...actual, createServer };
});

const STATE = randomBytes(32).toString("base64url");
const opened: SiwcListener[] = [];
const holders: Server[] = [];

// Everything written while a case runs: both output streams, the console and process warnings.
const written: string[] = [];
const CONSOLE = [
	"assert",
	"count",
	"debug",
	"dir",
	"dirxml",
	"error",
	"group",
	"groupCollapsed",
	"info",
	"log",
	"table",
	"timeEnd",
	"timeLog",
	"trace",
	"warn",
] as const;
const warned = (warning: Error): void => {
	written.push(inspect(warning));
};

// No output may hold what a callback carries: the state, a code or the callback's target.
function canaries(output: readonly string[]): void {
	const text = output.join("\n");
	for (const secret of [STATE, "code-0001", "code-0002", "/auth/callback?"])
		expect(text).not.toContain(secret);
}

beforeAll(() => {
	for (const method of CONSOLE)
		vi.spyOn(console, method).mockImplementation((...data: unknown[]) => {
			written.push(format(...data));
		});
	for (const stream of [process.stdout, process.stderr])
		vi.spyOn(stream, "write").mockImplementation((chunk: string | Uint8Array) => {
			written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
			return true;
		});
	process.on("warning", warned);
});

afterAll(() => {
	process.off("warning", warned);
	vi.restoreAllMocks();
});

afterEach(async () => {
	for (const listener of opened.splice(0)) {
		listener.close();
		await listener.closed;
	}
	for (const server of holders.splice(0))
		await new Promise<void>((resolve) => server.close(() => resolve()));
	canaries(written.splice(0));
});

async function open(
	options: Partial<SiwcListenerOptions> & { clock?: ManualClock } = {},
): Promise<SiwcListener & { clock: ManualClock }> {
	const clock = options.clock ?? manualClock();
	const listener = await openSiwcListener({ state: STATE, port: 0, ...options, clock });
	opened.push(listener);
	return { ...listener, clock };
}

interface Answer {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly lines: readonly string[];
	readonly body: string;
}

function parse(text: string): Answer {
	const split = text.indexOf("\r\n\r\n");
	if (split === -1) return { status: 0, headers: {}, lines: [], body: "" };
	const [first = "", ...lines] = text.slice(0, split).split("\r\n");
	const headers: Record<string, string> = {};
	for (const line of lines) {
		const colon = line.indexOf(":");
		headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
	}
	return { status: Number(first.split(" ")[1]), headers, lines, body: text.slice(split + 4) };
}

function send(port: number, text: string): Promise<Answer> {
	return new Promise((resolve) => {
		const socket = connect({ host: "127.0.0.1", port });
		const chunks: Buffer[] = [];
		socket.on("data", (chunk: Buffer) => chunks.push(chunk));
		socket.on("error", () => {});
		socket.once("close", () => resolve(parse(Buffer.concat(chunks).toString("latin1"))));
		socket.write(text);
	});
}

// One request: the answer, and whether the listener closed the connection within a second of it.
function exchange(port: number, text: string): Promise<Answer & { readonly closed: boolean }> {
	return new Promise((resolve) => {
		const socket = connect({ host: "127.0.0.1", port });
		const chunks: Buffer[] = [];
		let timer: NodeJS.Timeout | undefined;
		const done = (closed: boolean): void => {
			clearTimeout(timer);
			socket.destroy();
			resolve({ ...parse(Buffer.concat(chunks).toString("latin1")), closed });
		};
		socket.on("data", (chunk: Buffer) => {
			chunks.push(chunk);
			timer ??= setTimeout(() => done(false), 1_000);
		});
		socket.on("error", () => {});
		socket.once("close", () => done(true));
		socket.write(text);
	});
}

const request = (target: string, host: string | null, method = "GET"): string =>
	`${method} ${target} HTTP/1.1\r\n${host === null ? "" : `Host: ${host}\r\n`}${
		method === "POST" || method === "PUT" ? "Content-Length: 0\r\n" : ""
	}\r\n`;

function get(listener: SiwcListener, target: string, method = "GET"): Promise<Answer> {
	return send(listener.port, request(target, `127.0.0.1:${listener.port}`, method));
}

const callback = (query: string): string => `/auth/callback?${query}`;
const valid = (code = "code-0001", extra = ""): string =>
	callback(`state=${STATE}&code=${code}${extra}`);

const TOO_LARGE = {
	status: 431,
	body: "The request's headers were too large. Clear this browser's cookies for 127.0.0.1, then try again.",
};

// A browser's navigation to the callback, with every cookie it holds for 127.0.0.1.
const navigation = (port: number, target: string, cookie: string): string =>
	[
		`GET ${target} HTTP/1.1`,
		`Host: 127.0.0.1:${port}`,
		"User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/142.0.0.0 Safari/537.36",
		"Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
		"Accept-Encoding: gzip, deflate, br, zstd",
		"Accept-Language: en-US,en;q=0.9",
		`Cookie: ${cookie}`,
		"\r\n",
	].join("\r\n");

// `size` bytes of cookies as a browser joins them, each at most 4,096 bytes of name and value.
function jar(size: number): string {
	let text = "";
	for (let at = 0; text.length < size; at++)
		text += `${at === 0 ? "" : "; "}c${at}=${"v".repeat(4_090)}`;
	return text.slice(0, size);
}

function expectPage(answer: Answer, page: { status: number; body: string }): void {
	expect(answer.status).toBe(page.status);
	expect(answer.body).toBe(page.body);
	expectHeaders(answer);
}

function expectHeaders(answer: Answer): void {
	expect(answer.headers).toMatchObject({
		"content-type": "text/plain; charset=utf-8",
		"cache-control": "no-store",
		"referrer-policy": "no-referrer",
		"x-content-type-options": "nosniff",
		"clear-site-data": '"storage"',
		connection: "close",
	});
}

async function refusal(work: Promise<unknown>): Promise<SiwcSignInError> {
	const error = await work.then(
		() => undefined,
		(thrown: unknown) => thrown,
	);
	expect(error).toBeInstanceOf(SiwcSignInError);
	return error as SiwcSignInError;
}

async function hold(host: string, port = 0, ipv6Only?: boolean): Promise<number> {
	const server = createServer();
	holders.push(server);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen({ host, port, ...(ipv6Only !== undefined && { ipv6Only }) }, () => resolve());
	});
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("no port");
	return address.port;
}

function rebinds(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const server = createServer();
		server.once("error", () => resolve(false));
		server.listen({ host: "127.0.0.1", port, exclusive: true }, () =>
			server.close(() => resolve(true)),
		);
	});
}

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen({ host: "127.0.0.1", port: 0 }, resolve));
	const address = server.address();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	if (address === null || typeof address === "string") throw new Error("no port");
	return address.port;
}

const settledYet = async (promise: Promise<unknown>): Promise<boolean> => {
	let done = false;
	promise.then(
		() => {
			done = true;
		},
		() => {
			done = true;
		},
	);
	await new Promise((resolve) => setImmediate(resolve));
	return done;
};

it("The route snapshot", async () => {
	expect(Object.isFrozen(SIWC_LISTENER_ROUTES)).toBe(true);
	expect(SIWC_LISTENER_ROUTES.every((route) => Object.isFrozen(route))).toBe(true);
	expect(SIWC_LISTENER_ROUTES).toEqual([{ method: "GET", path: "/auth/callback" }]);
	const listener = await open();
	for (const target of ["/", "/favicon.ico", "/auth/start", "/callback"])
		expectPage(await get(listener, target), SIWC_CALLBACK_PAGES.notFound);
	expect(SIWC_CALLBACK_PAGES.notFound).toEqual({ status: 404, body: "Not found." });
	expect(await settledYet(listener.result)).toBe(false);
});

it("A valid callback", async () => {
	const listener = await open();
	const answer = await get(listener, valid("code-0001", "&client_id=client-0001"));
	expectPage(answer, SIWC_CALLBACK_PAGES.received);
	expect(await listener.result).toEqual({
		kind: "code",
		code: "code-0001",
		clientId: "client-0001",
	});
	await listener.closed;
	expect(await rebinds(listener.port)).toBe(true);
	const issued = await open();
	await get(issued, valid("code-0002", "&iss=https%3A%2F%2Fauth.openai.com"));
	expect(await issued.result).toEqual({
		kind: "code",
		code: "code-0002",
		issuer: "https://auth.openai.com",
	});
});

it("Every answer carries the page headers", async () => {
	const listener = await open();
	expectPage(await get(listener, "/nowhere"), SIWC_CALLBACK_PAGES.notFound);
	expectPage(await get(listener, callback("state=other&code=c")), SIWC_CALLBACK_PAGES.foreign);
	const big = `GET ${valid()} HTTP/1.1\r\nHost: 127.0.0.1:${listener.port}\r\nX-Big: ${"a".repeat(70_000)}\r\n\r\n`;
	expectPage(await send(listener.port, big), TOO_LARGE);
	const malformed = await send(listener.port, "NOT AN HTTP REQUEST\r\n\r\n");
	expect(malformed.status).toBe(400);
	expect(malformed.body).toBe("Not found.");
	expectHeaders(malformed);
	for (const value of ["x", "100-continue"]) {
		const asked = `GET ${valid()} HTTP/1.1\r\nHost: 127.0.0.1:${listener.port}\r\nExpect: ${value}\r\n\r\n`;
		const answer = await exchange(listener.port, asked);
		expectPage(answer, SIWC_CALLBACK_PAGES.notFound);
		expect(answer.closed).toBe(true);
	}
	expect(await settledYet(listener.result)).toBe(false);
	expectPage(await get(listener, valid()), SIWC_CALLBACK_PAGES.received);
});

it("Every answer clears the origin's storage and never its cookies", async () => {
	const listener = await open();
	const port = listener.port;
	const host = `127.0.0.1:${port}`;
	const asked = `GET ${valid()} HTTP/1.1\r\nHost: ${host}\r\nExpect: 100-continue\r\n\r\n`;
	const answers = [
		await get(listener, "/nowhere"),
		await get(listener, callback("state=other&code=c")),
		await send(port, asked),
		await send(port, navigation(port, valid(), jar(65_536))),
		await send(port, "NOT AN HTTP REQUEST\r\n\r\n"),
	];
	const cancelled = await open();
	answers.push(await get(cancelled, callback(`state=${STATE}&error=access_denied`)));
	answers.push(await get(listener, valid()));
	expect(answers.map((answer) => answer.status)).toEqual([404, 400, 404, 431, 400, 200, 200]);
	for (const answer of answers) {
		const cleared = answer.lines.filter((line) => /^clear-site-data:/i.test(line));
		expect(cleared).toEqual(['clear-site-data: "storage"']);
		expect(answer.lines.join("\r\n")).not.toMatch(/cookies/i);
	}
});

it("An error callback is cancelled", async () => {
	const denied = await open();
	expectPage(
		await get(denied, callback(`state=${STATE}&error=access_denied`)),
		SIWC_CALLBACK_PAGES.cancelled,
	);
	expect(await denied.result).toEqual({ kind: "error", error: "access_denied" });
	const beside = await open();
	expectPage(
		await get(beside, callback(`state=${STATE}&error=access_denied&code=code-0001`)),
		SIWC_CALLBACK_PAGES.cancelled,
	);
	expect(await beside.result).toEqual({ kind: "error", error: "access_denied" });
	const issued = await open();
	await get(
		issued,
		callback(`state=${STATE}&error=access_denied&iss=https%3A%2F%2Fauth.openai.com`),
	);
	expect(await issued.result).toEqual({
		kind: "error",
		error: "access_denied",
		issuer: "https://auth.openai.com",
	});
});

it("No usable code", async () => {
	const cases: [string, string][] = [
		[`state=${STATE}`, "no_code"],
		[`state=${STATE}&code=`, "no_code"],
		[`state=${STATE}&code=a%20b`, "malformed"],
		[`state=${STATE}&code=${"c".repeat(2_049)}`, "malformed"],
		[`state=${STATE}&code=%C3%A9`, "malformed"],
		[`state=${STATE}&error=not%20an%20identifier`, "unknown"],
		[`state=${STATE}&error=${"e".repeat(81)}`, "unknown"],
	];
	for (const [query, error] of cases) {
		const listener = await open();
		expectPage(await get(listener, callback(query)), SIWC_CALLBACK_PAGES.cancelled);
		expect(await listener.result).toEqual({ kind: "error", error });
	}
	const longest = await open();
	await get(longest, valid("c".repeat(2_048)));
	expect(await longest.result).toEqual({ kind: "code", code: "c".repeat(2_048) });
});

it("A foreign state", async () => {
	const listener = await open();
	for (const query of [
		"state=wrong&code=c",
		"code=c",
		"state=&code=c",
		`state=${STATE}x&code=c`,
		`state=${STATE.slice(1)}&code=c`,
		`state=${STATE.slice(0, -1)}${STATE.endsWith("A") ? "B" : "A"}&code=c`,
	])
		expectPage(await get(listener, callback(query)), SIWC_CALLBACK_PAGES.foreign);
	expect(await settledYet(listener.result)).toBe(false);
	expect(listener.stats().foreign).toBe(6);
	await get(listener, valid());
	expect(await listener.result).toMatchObject({ kind: "code" });
});

it("Repeated parameters", async () => {
	const listener = await open();
	for (const extra of [
		`&state=${STATE}`,
		"&code=again",
		"&error=a&error=b",
		"&client_id=a&client_id=b",
		"&iss=a&iss=b",
	])
		expectPage(await get(listener, valid("c", extra)), SIWC_CALLBACK_PAGES.foreign);
	expect(await settledYet(listener.result)).toBe(false);
	await get(listener, valid());
	expect(await listener.result).toMatchObject({ kind: "code" });
});

it("Paths are compared on the raw target", async () => {
	const listener = await open();
	const query = `?state=${STATE}&code=c`;
	for (const path of [
		"/",
		"/auth",
		"/auth/callback/",
		"/AUTH/CALLBACK",
		"//auth/callback",
		"/auth/callback%2F",
		"/auth/callback%3F",
		"/auth/callback;x",
		"/x/../auth/callback",
		"/auth/./callback",
		"/x/%2e%2e/auth/callback",
	])
		expectPage(await get(listener, `${path}${query}`), SIWC_CALLBACK_PAGES.notFound);
	expect(await settledYet(listener.result)).toBe(false);
	await get(listener, `/auth/callback${query}`);
	expect(await listener.result).toMatchObject({ kind: "code" });
});

it("The query comes from the raw target", async () => {
	const listener = await open();
	for (const target of [
		`/auth/callback%3Fstate=${STATE}&code=c`,
		`/auth/callback%3Fstate=${STATE}%26code=c?x=1`,
		`/auth%2Fcallback?state=${STATE}&code=c`,
	])
		expectPage(await get(listener, target), SIWC_CALLBACK_PAGES.notFound);
	expect(await settledYet(listener.result)).toBe(false);
	expect(listener.stats().foreign).toBe(0);
});

it("A target with '#' is not routed", async () => {
	const listener = await open();
	for (const target of [
		valid("code-0001#frag"),
		`${valid()}#`,
		callback(`code=c#&state=${STATE}`),
		callback(`state=${STATE}#&code=c`),
	])
		expectPage(await get(listener, target), SIWC_CALLBACK_PAGES.notFound);
	expect(await settledYet(listener.result)).toBe(false);
	expect(listener.stats()).toMatchObject({ requests: 4, notFound: 4, foreign: 0 });
	expectPage(await get(listener, valid()), SIWC_CALLBACK_PAGES.received);
	expect(await listener.result).toEqual({ kind: "code", code: "code-0001" });
});

it("Other methods", async () => {
	const listener = await open();
	for (const method of ["POST", "HEAD", "PUT", "DELETE", "OPTIONS"]) {
		const answer = await get(listener, valid(), method);
		expect(answer.status).toBe(404);
		expectHeaders(answer);
	}
	expect(await settledYet(listener.result)).toBe(false);
	expect(listener.stats().notFound).toBe(5);
});

it("CONNECT closes the connection unanswered", async () => {
	const listener = await open();
	const host = `127.0.0.1:${listener.port}`;
	const tunnel = `CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\n\r\n`;
	const answer = await exchange(listener.port, tunnel);
	expect(answer).toMatchObject({ status: 0, body: "", closed: true });
	expect(listener.stats()).toEqual({
		connections: 1,
		requests: 0,
		notFound: 0,
		foreign: 0,
		clientErrors: 0,
	});
	expect(await settledYet(listener.result)).toBe(false);
	expectPage(await get(listener, valid()), SIWC_CALLBACK_PAGES.received);
	expect(await listener.result).toEqual({ kind: "code", code: "code-0001" });
});

it("Other Hosts", async () => {
	const listener = await open();
	const port = listener.port;
	for (const host of [
		`localhost:${port}`,
		"127.0.0.1",
		`127.0.0.1:${port + 1}`,
		`[::1]:${port}`,
		`127.0.0.1.:${port}`,
		`LOCALHOST:${port}`,
		` 127.0.0.1:${port}x`,
	])
		expectPage(await send(port, request(valid(), host)), SIWC_CALLBACK_PAGES.notFound);
	expectPage(await send(port, request(valid(), null)), SIWC_CALLBACK_PAGES.notFound);
	const two = `GET ${valid()} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: 127.0.0.1:${port}\r\n\r\n`;
	expectPage(await send(port, two), SIWC_CALLBACK_PAGES.notFound);
	expect(await settledYet(listener.result)).toBe(false);
});

it("Absolute-form and asterisk-form targets", async () => {
	const listener = await open();
	const host = `127.0.0.1:${listener.port}`;
	for (const text of [
		request(`http://${host}${valid()}`, host),
		request("*", host, "OPTIONS"),
		request("*", host),
	])
		expectPage(await send(listener.port, text), SIWC_CALLBACK_PAGES.notFound);
	expect(await settledYet(listener.result)).toBe(false);
});

it("Oversized or malformed requests", async () => {
	const listener = await open();
	const host = `127.0.0.1:${listener.port}`;
	const overflow = await send(
		listener.port,
		`GET ${valid()} HTTP/1.1\r\nHost: ${host}\r\nX-Big: ${"b".repeat(70_000)}\r\n\r\n`,
	);
	expectPage(overflow, TOO_LARGE);
	for (const text of [
		"GARBAGE\r\n\r\n",
		`GET ${valid()} HTTP/9.9\r\nHost: ${host}\r\n\r\n`,
		`GET ${valid()} HTTP/1.1\r\nHost ${host}\r\n\r\n`,
	]) {
		const answer = await send(listener.port, text);
		expect(answer.status).toBe(400);
		expect(answer.body).toBe("Not found.");
		expectHeaders(answer);
	}
	await new Promise<void>((resolve) => {
		const socket = connect({ host: "127.0.0.1", port: listener.port });
		socket.on("error", () => {});
		socket.once("connect", () => {
			socket.write("GET /auth/callback?st");
			socket.resetAndDestroy();
		});
		socket.once("close", () => resolve());
	});
	expect(await settledYet(listener.result)).toBe(false);
	await get(listener, valid());
	expect(await listener.result).toMatchObject({ kind: "code" });
});

it("A browser's cookies for 127.0.0.1 under the header cap", async () => {
	const code = "c".repeat(2_048);
	// Cookies that alone fill an 8 KiB header cap, and 60,000 bytes that still leave room for the
	// longest callback.
	for (const size of [8_192, 60_000]) {
		const listener = await open();
		const answer = await send(listener.port, navigation(listener.port, valid(code), jar(size)));
		expectPage(answer, SIWC_CALLBACK_PAGES.received);
		expect(await listener.result).toEqual({ kind: "code", code });
	}
});

it("Headers over the cap get the cookie page and settle nothing", async () => {
	const listener = await open();
	const answer = await send(listener.port, navigation(listener.port, valid(), jar(65_536)));
	expectPage(answer, TOO_LARGE);
	expect(await settledYet(listener.result)).toBe(false);
	expect(listener.stats()).toMatchObject({ requests: 0, clientErrors: 1 });
	expectPage(await get(listener, valid()), SIWC_CALLBACK_PAGES.received);
	expect(await listener.result).toEqual({ kind: "code", code: "code-0001" });
	expect(SIWC_CALLBACK_PAGES.tooLarge).toEqual(TOO_LARGE);
});

it("After the first callback", async () => {
	const listener = await open();
	const host = `127.0.0.1:${listener.port}`;
	const two = request(valid("first"), host) + request(valid("second"), host);
	const answer = await send(listener.port, two);
	expectPage(answer, SIWC_CALLBACK_PAGES.received);
	expect(await listener.result).toEqual({ kind: "code", code: "first" });
	await listener.closed;
	const stats = listener.stats();
	expect(stats.notFound).toBe(stats.requests - 1);
	const replay = await send(listener.port, request(valid("first"), host));
	expect(replay.status).toBe(0);
	expect(await listener.result).toEqual({ kind: "code", code: "first" });
});

it("A callback pipelined behind another request is not routed", async () => {
	const listener = await open();
	const host = `127.0.0.1:${listener.port}`;
	const asked = `GET ${valid()} HTTP/1.1\r\nHost: ${host}\r\nExpect: 100-continue\r\n\r\n`;
	const firsts: [string, SiwcCallbackPage][] = [
		[request(callback("state=other&code=c"), host), SIWC_CALLBACK_PAGES.foreign],
		[request("/nowhere", host), SIWC_CALLBACK_PAGES.notFound],
		[asked, SIWC_CALLBACK_PAGES.notFound],
	];
	for (const [first, page] of firsts) {
		expectPage(await send(listener.port, first + request(valid(), host)), page);
		expect(await settledYet(listener.result)).toBe(false);
	}
	expect(listener.stats()).toMatchObject({ connections: 3, requests: 6, foreign: 1, notFound: 5 });
	expectPage(await get(listener, valid()), SIWC_CALLBACK_PAGES.received);
	expect(await listener.result).toEqual({ kind: "code", code: "code-0001" });
});

it("A slow client", async () => {
	const listener = await open();
	const slow = connect({ host: "127.0.0.1", port: listener.port });
	slow.on("error", () => {});
	const gone = new Promise<void>((resolve) => slow.once("close", () => resolve()));
	await new Promise<void>((resolve) => slow.once("connect", () => resolve()));
	slow.write(`GET /auth/callback?state=${STATE}`);
	await get(listener, valid());
	expect(await listener.result).toMatchObject({ kind: "code" });
	await gone;
	await listener.closed;
});

it("Headers that never end are cut off at 10 s", { timeout: 25_000 }, async () => {
	const listener = await open();
	const began = performance.now();
	const cut = await new Promise<{ answer: Answer; ms: number }>((resolve) => {
		const socket = connect({ host: "127.0.0.1", port: listener.port });
		const chunks: Buffer[] = [];
		socket.on("data", (chunk: Buffer) => chunks.push(chunk));
		socket.on("error", () => {});
		socket.once("close", () =>
			resolve({
				answer: parse(Buffer.concat(chunks).toString("latin1")),
				ms: performance.now() - began,
			}),
		);
		socket.write(`GET ${valid()} HTTP/1.1\r\nHost: 127.0.0.1:${listener.port}\r\n`);
	});
	expect(cut.ms).toBeGreaterThanOrEqual(9_500);
	// The cut lands near 10 s; 20 s allows for a loaded host, and Node's own 30 s check still fails.
	expect(cut.ms).toBeLessThan(20_000);
	expect(cut.answer.status).toBe(400);
	expect(cut.answer.body).toBe("Not found.");
	expectHeaders(cut.answer);
	expect(await settledYet(listener.result)).toBe(false);
	expectPage(await get(listener, valid()), SIWC_CALLBACK_PAGES.received);
	expect(await listener.result).toEqual({ kind: "code", code: "code-0001" });
});

it("A holder on 127.0.0.1 or 0.0.0.0", async () => {
	for (const host of ["127.0.0.1", "0.0.0.0"]) {
		const port = await hold(host);
		let probes = 0;
		holders.at(-1)?.on("connection", () => probes++);
		const error = await refusal(open({ port }));
		expect(error.code).toBe("PORT_IN_USE");
		expect(error.facts).toEqual({ detail: `127.0.0.1:${port}` });
		expect(error.message).toBe("sign-in: PORT_IN_USE");
		// The connect probe reached the holder, whatever the bind would have done.
		for (let waited = 0; probes === 0 && waited < 100; waited++)
			await new Promise((resolve) => setTimeout(resolve, 10));
		expect(probes).toBe(1);
	}
});

it("A refused bind", async () => {
	const port = await freePort();
	const cases: [string, string, { detail: string }][] = [
		["EADDRINUSE", "PORT_IN_USE", { detail: `127.0.0.1:${port}` }],
		["EACCES", "PORT_IN_USE", { detail: `127.0.0.1:${port}` }],
		["EADDRNOTAVAIL", "SIGN_IN_FAILED", { detail: "unavailable" }],
	];
	try {
		for (const [code, refused, facts] of cases) {
			binds.fail = code;
			const error = await refusal(open({ port }));
			expect([error.code, error.facts]).toEqual([refused, facts]);
		}
	} finally {
		binds.fail = undefined;
	}
	expect(await rebinds(port)).toBe(true);
});

it("requires:ipv6-loopback: a holder on [::1]", { tags: ["requires:ipv6-loopback"] }, async () => {
	const port = await hold("::1");
	const error = await refusal(open({ port }));
	expect(error.code).toBe("PORT_IN_USE");
	expect(error.facts).toEqual({ detail: `[::1]:${port}` });
});

it("requires:ipv6-loopback: an IPv6-only holder on [::]", {
	tags: ["requires:ipv6-loopback"],
}, async () => {
	const port = await hold("::", 0, true);
	const error = await refusal(open({ port }));
	expect(error.facts).toEqual({ detail: `[::1]:${port}` });
});

it("requires:ipv6-loopback: a dual-stack holder on [::]", {
	tags: ["requires:ipv6-loopback"],
}, async () => {
	const port = await hold("::", 0, false);
	const error = await refusal(open({ port }));
	expect(error.facts).toEqual({ detail: `127.0.0.1:${port}` });
});

it("Probes run in parallel on real time", async () => {
	const port = await freePort();
	const clock = manualClock();
	const listener = await open({ port, clock });
	expect(listener.port).toBe(port);
	expect(clock.waits).toEqual([15_000]);
	expect(clock.pending()).toBe(1);
	expect(await settledYet(listener.result)).toBe(false);
});

it("A second listener on the port", async () => {
	const port = await freePort();
	const first = await open({ port });
	const error = await refusal(open({ port }));
	expect(error.code).toBe("PORT_IN_USE");
	expect(error.facts).toEqual({ detail: `127.0.0.1:${port}` });
	await get(first, valid());
	expect(await first.result).toMatchObject({ kind: "code" });
});

// The client sockets this process opens while `work` runs.
async function connects(work: () => Promise<unknown>): Promise<number> {
	let count = 0;
	const seen = (): void => {
		count++;
	};
	subscribe("net.client.socket", seen);
	try {
		await work();
	} finally {
		unsubscribe("net.client.socket", seen);
	}
	return count;
}

it("Port 0", async () => {
	let listener: SiwcListener | undefined;
	const probes = await connects(async () => {
		listener = await open({ port: 0 });
	});
	expect(probes).toBe(0);
	expect(binds.options.at(-1)).toEqual({ host: "127.0.0.1", port: 0, exclusive: true });
	expect(listener?.port).toBeGreaterThan(0);
	expect(listener?.redirectUri).toBe(`http://127.0.0.1:${listener?.port}/auth/callback`);
	const port = await freePort();
	expect(await connects(() => open({ port }))).toBe(2);
});

it("A probe with no answer gives up after 1 s and counts the port as free", async () => {
	const port = await freePort();
	const timeouts: unknown[] = [];
	const destroyed: boolean[] = [];
	const silent = (message: unknown): void => {
		const { socket } = message as { socket: Socket };
		process.nextTick(() => {
			timeouts.push(socket.timeout);
			socket.emit("timeout");
			destroyed.push(socket.destroyed);
		});
	};
	subscribe("net.client.socket", silent);
	let listener: SiwcListener | undefined;
	try {
		listener = await open({ port });
	} finally {
		unsubscribe("net.client.socket", silent);
	}
	expect(timeouts).toEqual([1_000, 1_000]);
	expect(destroyed).toEqual([true, true]);
	expect(listener?.port).toBe(port);
});

function reaches(host: string, port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect({ host, port, timeout: 2_000 });
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("timeout", () => {
			socket.destroy();
			resolve(false);
		});
		socket.once("error", () => resolve(false));
	});
}

it("Only 127.0.0.1 is bound", async (ctx) => {
	if (!(await reaches("127.0.0.2", await hold("0.0.0.0"))))
		ctx.skip("127.0.0.2 is not reachable on this host, so a wider bind can't be seen");
	const listener = await open({ port: 0 });
	expect(await reaches("127.0.0.2", listener.port)).toBe(false);
	expectPage(await get(listener, valid()), SIWC_CALLBACK_PAGES.received);
	expect(await listener.result).toEqual({ kind: "code", code: "code-0001" });
});

it("Every ending releases the port", async () => {
	const endings: [string, (listener: SiwcListener & { clock: ManualClock }) => Promise<void>][] = [
		["success", async (listener) => void (await get(listener, valid()))],
		["error", async (listener) => void (await get(listener, callback(`state=${STATE}&error=x`)))],
		["close", async (listener) => listener.close()],
		[
			"deadline",
			async (listener) => {
				listener.clock.advance(300_000);
				listener.clock.fire();
			},
		],
	];
	for (const [name, finish] of endings) {
		const listener = await open();
		await finish(listener);
		await listener.result.catch(() => undefined);
		await listener.closed;
		expect(await rebinds(listener.port), name).toBe(true);
		expect(listener.clock.pending(), name).toBe(0);
		const before = await listener.result.then(
			(value) => value,
			(error: SiwcSignInError) => error.facts.detail,
		);
		listener.close();
		const after = await listener.result.then(
			(value) => value,
			(error: SiwcSignInError) => error.facts.detail,
		);
		expect(after, name).toEqual(before);
		if (name === "close") expect(before).toBe("closed");
		if (name === "deadline") expect(before).toBe("timeout");
	}
	const controller = new AbortController();
	const listener = await open({ signal: controller.signal });
	controller.abort();
	expect((await refusal(listener.result)).facts).toEqual({ detail: "aborted" });
	await listener.closed;
	expect(await rebinds(listener.port)).toBe(true);
	expect(listener.clock.pending()).toBe(0);
	const port = await freePort();
	const early = new AbortController();
	early.abort();
	expect((await refusal(open({ port, signal: early.signal }))).facts).toEqual({
		detail: "aborted",
	});
	expect(await rebinds(port)).toBe(true);
	const binding = new AbortController();
	const bindClock = manualClock();
	const bound = open({ port: 0, signal: binding.signal, clock: bindClock });
	binding.abort();
	expect((await refusal(bound)).facts).toEqual({ detail: "aborted" });
	expect(bindClock.pending()).toBe(0);
	const broken = { ...manualClock(), after: () => Promise.reject(new Error("no timer")) };
	const stalled = await open({ clock: broken });
	expect(await settledYet(stalled.result)).toBe(true);
	expect((await refusal(stalled.result)).facts).toEqual({ detail: "unavailable" });
	await stalled.closed;
	expect(await rebinds(stalled.port)).toBe(true);
});

it("Rejections hold no attempt value", async () => {
	const rejected: SiwcSignInError[] = [];
	const closing = await open();
	closing.close();
	rejected.push(await refusal(closing.result));
	const clock = manualClock();
	const timed = await open({ clock });
	clock.advance(300_000);
	clock.fire();
	rejected.push(await refusal(timed.result));
	const controller = new AbortController();
	const aborted = await open({ signal: controller.signal });
	controller.abort();
	rejected.push(await refusal(aborted.result));
	const broken = { ...manualClock(), after: () => Promise.reject(new Error("no timer")) };
	const stalled = await open({ clock: broken });
	rejected.push(await refusal(stalled.result));
	expect(rejected.map((error) => error.facts.detail)).toEqual([
		"closed",
		"timeout",
		"aborted",
		"unavailable",
	]);
	for (const error of rejected) {
		expect(error.cause).toBeUndefined();
		const text = `${inspect(error, { depth: 4 })}\n${JSON.stringify(error)}`;
		for (const secret of [STATE, "/auth/callback", "127.0.0.1"]) expect(text).not.toContain(secret);
	}
});

it("The window on the injected clock", async () => {
	const clock = manualClock();
	const listener = await open({ clock, timeoutMs: 300_000 });
	clock.advance(299_999);
	clock.fire();
	expect(await settledYet(listener.result)).toBe(false);
	expect(clock.waits).toEqual([15_000, 1]);
	clock.advance(1);
	clock.fire();
	expect((await refusal(listener.result)).facts).toEqual({ detail: "timeout" });
	const stepped = manualClock();
	const window = await open({ clock: stepped, timeoutMs: 40_500 });
	for (let at = 0; at < 3; at++) {
		stepped.advance(15_000);
		stepped.fire();
		await new Promise((resolve) => setImmediate(resolve));
	}
	expect((await refusal(window.result)).facts).toEqual({ detail: "timeout" });
	expect(stepped.waits).toEqual([15_000, 15_000, 10_500]);
	for (const waits of [clock.waits, stepped.waits])
		for (const ms of waits) {
			expect(Number.isSafeInteger(ms)).toBe(true);
			expect(ms).toBeLessThanOrEqual(15_000);
		}
	const fractional = manualClock();
	const part = await open({ clock: fractional, timeoutMs: 100 });
	fractional.advance(99.5);
	fractional.fire();
	await new Promise((resolve) => setImmediate(resolve));
	expect(fractional.waits).toEqual([100, 1]);
	part.close();
	const port = await freePort();
	for (const timeoutMs of [0, -1, 1.5, SIWC_WINDOW_MS + 1, Number.NaN]) {
		const error = await refusal(open({ port, timeoutMs }));
		expect(error.code).toBe("SIGN_IN_FAILED");
		expect(error.facts).toEqual({ detail: "malformed" });
	}
	for (const bad of [-1, 65_536, 1.5])
		expect((await refusal(open({ port: bad }))).facts).toEqual({ detail: "malformed" });
	for (const state of ["", "s".repeat(513), "a b"])
		expect((await refusal(open({ port, state }))).facts).toEqual({ detail: "malformed" });
	expect(await rebinds(port)).toBe(true);
	const widest = await open({ timeoutMs: SIWC_WINDOW_MS });
	expect(widest.remainingMs()).toBe(SIWC_WINDOW_MS);
});

it("expiresAt and remainingMs", async () => {
	const clock = manualClock();
	const start = clock.wallMs();
	const listener = await open({ clock, timeoutMs: 300_000 });
	expect(listener.expiresAt).toBe(start + 300_000);
	expect(listener.remainingMs()).toBe(300_000);
	clock.advance(1_000);
	expect(listener.remainingMs()).toBe(299_000);
	clock.advance(400_000);
	expect(listener.remainingMs()).toBe(0);
	expect(listener.expiresAt).toBe(start + 300_000);
});

it("The window counts monotonic time only", async () => {
	const clock = manualClock();
	const start = clock.wallMs();
	const listener = await open({ clock, timeoutMs: 300_000 });
	clock.stepWall(-3_600_000);
	clock.advance(299_999);
	clock.fire();
	expect(await settledYet(listener.result)).toBe(false);
	expect(clock.waits).toEqual([15_000, 1]);
	expect(listener.remainingMs()).toBe(1);
	clock.stepWall(7_200_000);
	expect(listener.remainingMs()).toBe(1);
	expect(listener.expiresAt).toBe(start + 300_000);
	clock.fire();
	expect(await settledYet(listener.result)).toBe(false);
	clock.advance(1);
	clock.fire();
	expect((await refusal(listener.result)).facts).toEqual({ detail: "timeout" });
	expect(listener.expiresAt).toBe(start + 300_000);
});

it("An aborted signal", async () => {
	const port = await hold("127.0.0.1");
	const controller = new AbortController();
	controller.abort();
	const error = await refusal(open({ port, signal: controller.signal }));
	expect(error.code).toBe("SIGN_IN_FAILED");
	expect(error.facts).toEqual({ detail: "aborted" });
});
