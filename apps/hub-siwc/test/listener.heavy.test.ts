import fs from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { format, inspect } from "node:util";
import { afterAll, afterEach, beforeAll, expect, it, type TestContext, vi } from "vitest";
import {
	BLOCKED_LOOPBACK_PORTS,
	captureEgressPolicy,
	egressPort,
	HUB_DENIED_PORTS,
	validateEgressAnswers,
} from "../../hub/src/index.ts";
import { SIWC_CALLBACK } from "../src/auth-host.ts";
import { openSiwcListener, SIWC_CALLBACK_PAGES, SIWC_LISTENER_ROUTES } from "../src/listener.ts";
import { SiwcSignInError } from "../src/sign-in-error.ts";
import { manualClock } from "./support/manual-clock.ts";
import { acquirePortLock, type PortLock } from "./support/port-lock.ts";
import { cliSignIn, closeSharedFront, harness, sharedFront } from "./support/sign-in-harness.ts";
import { SIWC_AUTH_PATHS } from "./support/siwc-auth-front.ts";

// The real callback port, 127.0.0.1:1455, bound only here and only under the machine-wide lock, so
// two runs on one machine wait for each other. The unit tier checks the same rules on OS ports.

// Every attempt the hub makes here, whether or not it reached the auth fake: each one's values are
// secrets that no case's output may hold.
const attempts = vi.hoisted(
	() => [] as Readonly<Record<"state" | "nonce" | "verifier" | "challenge", string>>[],
);
vi.mock("../src/authorize-url.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/authorize-url.ts")>();
	return {
		...actual,
		newSiwcAttempt: () => {
			const attempt = actual.newSiwcAttempt();
			attempts.push(attempt);
			return attempt;
		},
	};
});

const PORT = SIWC_CALLBACK.port;
const LABEL = "hub-callback-1455";
let lock: PortLock | undefined;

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

beforeAll(async () => {
	lock = await acquirePortLock({ label: LABEL });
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
afterEach(async () => {
	const issued = (await sharedFront()).fake.issued();
	const text = written.splice(0).join("\n");
	for (const secret of [
		...attempts.flatMap(({ state, nonce, verifier, challenge }) => [
			state,
			nonce,
			verifier,
			challenge,
		]),
		...issued.codes,
		...issued.accessTokens,
		...issued.refreshTokens,
		...issued.idTokens,
		"/auth/callback?",
	])
		expect(text).not.toContain(secret);
});
afterAll(async () => {
	process.off("warning", warned);
	vi.restoreAllMocks();
	await closeSharedFront();
	lock?.release();
});

// What a connect to 1455 meets: a listener, a refusal, or no answer within a second.
const probe = (host: string): Promise<"held" | "free" | "silent"> =>
	new Promise((resolve) => {
		const socket = connect({ host, port: PORT, timeout: 1_000 });
		const done = (answer: "held" | "free" | "silent"): void => {
			socket.destroy();
			resolve(answer);
		};
		socket.once("connect", () => done("held"));
		socket.once("timeout", () => done("silent"));
		socket.once("error", () => done("free"));
	});

// Held only when a connect is taken, as the listener's own probe counts it.
const held = async (host: string): Promise<boolean> => (await probe(host)) === "held";

// Released once a connect is refused; one that gets no answer is tried again.
async function released(host: string): Promise<boolean> {
	for (let tries = 0; tries < 5; tries++) {
		const answer = await probe(host);
		if (answer !== "silent") return answer === "free";
	}
	return false;
}

// Under the lock, a held 1455 is another program's: the case is skipped, which --strict fails.
async function freeOrSkip(ctx: TestContext): Promise<void> {
	if ((await held("127.0.0.1")) || (await held("::1")))
		ctx.skip(`127.0.0.1:${PORT} or [::1]:${PORT} is held by another program`);
}

async function hold(host: string): Promise<Server> {
	const server = createServer((socket) => socket.destroy());
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen({ host, port: PORT, exclusive: true }, () => resolve());
	});
	return server;
}
const release = (server: Server): Promise<void> =>
	new Promise((resolve) => server.close(() => resolve()));

function send(text: string): Promise<{ status: number; body: string }> {
	return new Promise((resolve) => {
		const socket = connect({ host: "127.0.0.1", port: PORT });
		const chunks: Buffer[] = [];
		socket.on("data", (chunk: Buffer) => chunks.push(chunk));
		socket.on("error", () => {});
		socket.once("close", () => {
			const text = Buffer.concat(chunks).toString("latin1");
			const split = text.indexOf("\r\n\r\n");
			resolve({
				status: Number(text.split("\r\n")[0]?.split(" ")[1] ?? 0),
				body: split === -1 ? "" : text.slice(split + 4),
			});
		});
		socket.write(text);
	});
}

const PORT_LINE =
	"Another program is using port 1455 on this computer, so the sign-in can't start. Close it and try again.";

// With 1455 held: the listener alone, then a whole CLI sign-in on the default port, which is
// refused before any request.
async function refusedOn(host: string, detail: string): Promise<void> {
	const holder = await hold(host);
	try {
		const error = await openSiwcListener({ state: "s".repeat(43), clock: manualClock() }).then(
			() => undefined,
			(thrown: unknown) => thrown,
		);
		expect(error).toBeInstanceOf(SiwcSignInError);
		expect((error as SiwcSignInError).code).toBe("PORT_IN_USE");
		expect((error as SiwcSignInError).facts).toEqual({ detail });
		const h = await harness({ defaultPort: true });
		try {
			const ran = await cliSignIn(h);
			expect(ran.result).toEqual({ ok: false, code: "PORT_IN_USE", notices: [PORT_LINE] });
			expect(ran.notices).toEqual([PORT_LINE]);
			expect(h.front.requests).toEqual([]);
			expect(h.front.resolved).toEqual([]);
			expect(h.front.dialed).toEqual([]);
			expect(h.signIn.flow(h.opIds[0] ?? "")).toEqual({ state: "port-in-use" });
		} finally {
			await h.close();
		}
	} finally {
		await release(holder);
	}
	expect(await released("127.0.0.1")).toBe(true);
}

it("1455 held on 127.0.0.1", async (ctx) => {
	await freeOrSkip(ctx);
	await refusedOn("127.0.0.1", "127.0.0.1:1455");
});

it("1455 held on 0.0.0.0", async (ctx) => {
	await freeOrSkip(ctx);
	await refusedOn("0.0.0.0", "127.0.0.1:1455");
});

it("requires:ipv6-loopback: 1455 held on [::1]", {
	tags: ["requires:ipv6-loopback"],
}, async (ctx) => {
	await freeOrSkip(ctx);
	await refusedOn("::1", "[::1]:1455");
});

it("A full sign-in on 1455", async (ctx) => {
	await freeOrSkip(ctx);
	const h = await harness({ defaultPort: true });
	try {
		const ran = await cliSignIn(h);
		const callback = "http://127.0.0.1:1455/auth/callback";
		expect(new URL(ran.url ?? "").searchParams.get("redirect_uri")).toBe(callback);
		const forms = h.front.requests
			.filter((entry) => entry.target === SIWC_AUTH_PATHS.token)
			.map((entry) => new URLSearchParams(Buffer.from(entry.body).toString()));
		expect(forms.map((form) => form.get("redirect_uri"))).toEqual([callback]);
		expect(ran.result).toMatchObject({ ok: true, ownerAction: false });
	} finally {
		await h.close();
	}
	expect(await released("127.0.0.1")).toBe(true);
});

it("The route snapshot on the real port", async (ctx) => {
	await freeOrSkip(ctx);
	const state = "r".repeat(43);
	const listener = await openSiwcListener({ state, clock: manualClock() });
	try {
		expect(listener.port).toBe(PORT);
		expect(listener.redirectUri).toBe("http://127.0.0.1:1455/auth/callback");
		expect(SIWC_LISTENER_ROUTES).toEqual([{ method: "GET", path: "/auth/callback" }]);
		const host = "127.0.0.1:1455";
		const other = await send(`GET /auth HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
		expect(other).toEqual(SIWC_CALLBACK_PAGES.notFound);
		const answer = await send(
			`GET /auth/callback?state=${state}&code=code-1455 HTTP/1.1\r\nHost: ${host}\r\n\r\n`,
		);
		expect(answer).toEqual(SIWC_CALLBACK_PAGES.received);
		expect(await listener.result).toEqual({ kind: "code", code: "code-1455" });
	} finally {
		listener.close();
		await listener.closed;
	}
	expect(await released("127.0.0.1")).toBe(true);
});

it("The egress guard refuses 127.0.0.1:1455", async (ctx) => {
	await freeOrSkip(ctx);
	expect(BLOCKED_LOOPBACK_PORTS).toContain(PORT);
	expect(HUB_DENIED_PORTS).toContain(PORT);
	const listener = await openSiwcListener({ state: "e".repeat(43), clock: manualClock() });
	try {
		for (const policy of [
			{ deniedAddresses: [], deniedPorts: [] },
			{ deniedAddresses: [], deniedPorts: [], allowLocal: true },
		]) {
			expect(captureEgressPolicy(policy).deniedPorts).toContain(PORT);
			expect(() => egressPort(PORT, policy)).toThrow();
		}
		expect(() => egressPort(PORT + 1, { deniedAddresses: [], deniedPorts: [] })).not.toThrow();
		expect(() =>
			validateEgressAnswers([{ address: "127.0.0.1", family: 4 }], {
				deniedAddresses: [],
				deniedPorts: [],
			}),
		).toThrow();
		expect(await held("127.0.0.1")).toBe(true);
	} finally {
		listener.close();
		await listener.closed;
	}
});

it("Another program holds 1455", async (ctx) => {
	await freeOrSkip(ctx);
	expect(lock).toBeDefined();
	const owner = JSON.parse(fs.readFileSync(`${lock?.path}.owner`, "utf8")) as {
		pid: number;
		label: string;
	};
	expect(owner).toMatchObject({ pid: process.pid, label: LABEL });
});
