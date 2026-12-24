import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import type { TimerClock } from "../../hub/src/index.ts";
import { SIWC_CALLBACK, SIWC_WINDOW_MS, siwcIdentifier } from "./auth-host.ts";
import { SiwcSignInError } from "./sign-in-error.ts";

// The sign-in's one-route loopback listener. Ported from spike S7 (src/auth.ts), with every
// request checked on its raw target, so no decoding or dot-segment resolution reaches the route.

export interface SiwcListenerRoute {
	readonly method: "GET";
	readonly path: string;
}
/** The listener's whole dispatch table. */
export const SIWC_LISTENER_ROUTES: readonly SiwcListenerRoute[] = Object.freeze([
	Object.freeze({ method: "GET" as const, path: SIWC_CALLBACK.path }),
]);

export interface SiwcCallbackPage {
	readonly status: number;
	readonly body: string;
}
export const SIWC_CALLBACK_PAGES: {
	readonly received: SiwcCallbackPage;
	readonly cancelled: SiwcCallbackPage;
	readonly foreign: SiwcCallbackPage;
	readonly notFound: SiwcCallbackPage;
	readonly tooLarge: SiwcCallbackPage;
} = Object.freeze({
	received: Object.freeze({
		status: 200,
		body: "DraftYak received the sign-in. You can close this tab.",
	}),
	cancelled: Object.freeze({ status: 200, body: "Sign-in was cancelled. You can close this tab." }),
	foreign: Object.freeze({
		status: 400,
		body: "This sign-in doesn't belong to the one DraftYak started.",
	}),
	notFound: Object.freeze({ status: 404, body: "Not found." }),
	tooLarge: Object.freeze({
		status: 431,
		body: "The request's headers were too large. Clear this browser's cookies for 127.0.0.1, then try again.",
	}),
});

/** The callback as it came: a code with what the query named beside it, or an error. */
export type SiwcCallbackResult =
	| {
			readonly kind: "code";
			readonly code: string;
			readonly clientId?: string;
			readonly issuer?: string;
	  }
	| { readonly kind: "error"; readonly error: string; readonly issuer?: string };

export interface SiwcListenerStats {
	readonly connections: number;
	readonly requests: number;
	readonly notFound: number;
	readonly foreign: number;
	readonly clientErrors: number;
}

export interface SiwcListener {
	readonly port: number;
	readonly redirectUri: string;
	readonly expiresAt: number;
	remainingMs(): number;
	readonly result: Promise<SiwcCallbackResult>;
	readonly closed: Promise<void>;
	close(): void;
	stats(): SiwcListenerStats;
}

export interface SiwcListenerOptions {
	readonly state: string;
	readonly clock: TimerClock;
	readonly port?: number;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
}

const LOOPBACK = "127.0.0.1";
const PROBE_MS = 1_000;
const WAIT_MAX_MS = 15_000;
const CODE = /^[!-~]{1,2048}$/;
const STATE = /^[!-~]{1,512}$/;
const ONCE = ["state", "code", "error", "client_id", "iss"];
const PAGE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
	"content-type": "text/plain; charset=utf-8",
	"cache-control": "no-store",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
	// Drops a service worker or storage left on the callback's origin; "cookies" would reach other
	// programs on 127.0.0.1.
	"clear-site-data": '"storage"',
	connection: "close",
});

const failed = (detail: string): SiwcSignInError =>
	new SiwcSignInError("SIGN_IN_FAILED", { detail });
const inUse = (host: string, port: number): SiwcSignInError =>
	new SiwcSignInError("PORT_IN_USE", { detail: `${host}:${port}` });

// A connect means another program listens there; a refusal, an error or no answer means free.
function held(host: string, port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect({ host, port, timeout: PROBE_MS });
		const done = (answer: boolean): void => {
			socket.destroy();
			resolve(answer);
		};
		socket.once("connect", () => done(true));
		socket.once("timeout", () => done(false));
		socket.once("error", () => done(false));
	});
}

function rawPage(status: number, reason: string, body: string): string {
	const head = Object.entries(PAGE_HEADERS).map(([name, value]) => `${name}: ${value}\r\n`);
	return `HTTP/1.1 ${status} ${reason}\r\n${head.join("")}content-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
}

function sameState(given: string, state: string): boolean {
	const a = Buffer.from(given);
	const b = Buffer.from(state);
	return a.length === b.length && timingSafeEqual(a, b);
}

function hostCount(request: IncomingMessage): { count: number; value: string | undefined } {
	let count = 0;
	let value: string | undefined;
	const raw = request.rawHeaders;
	for (let at = 0; at + 1 < raw.length; at += 2) {
		if (raw[at]?.toLowerCase() !== "host") continue;
		count++;
		value = raw[at + 1];
	}
	return { count, value };
}

function checked(options: SiwcListenerOptions) {
	const { state, clock, signal } = options;
	if (signal?.aborted) throw failed("aborted");
	const port = options.port ?? SIWC_CALLBACK.port;
	const timeoutMs = options.timeoutMs ?? 300_000;
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > SIWC_WINDOW_MS)
		throw failed("malformed");
	if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) throw failed("malformed");
	if (typeof state !== "string" || !STATE.test(state)) throw failed("malformed");
	if (
		typeof clock !== "object" ||
		clock === null ||
		typeof clock.after !== "function" ||
		typeof clock.monotonicMs !== "function" ||
		typeof clock.wallMs !== "function"
	)
		throw failed("malformed");
	return { state, clock, signal, port, timeoutMs };
}

/** Opens the callback listener; nothing is sent anywhere. */
export async function openSiwcListener(options: SiwcListenerOptions): Promise<SiwcListener> {
	const { state, clock, signal, port, timeoutMs } = checked(options);
	if (port !== 0) {
		const [v4, v6] = await Promise.all([held(LOOPBACK, port), held("::1", port)]);
		if (v4) throw inUse(LOOPBACK, port);
		if (v6) throw inUse("[::1]", port);
	}
	if (signal?.aborted) throw failed("aborted");
	const server = createServer({
		// A browser sends every cookie it holds for 127.0.0.1, whichever port set it.
		maxHeaderSize: 65_536,
		headersTimeout: 10_000,
		requestTimeout: 10_000,
		connectionsCheckingInterval: 1_000,
		keepAliveTimeout: 0,
		requireHostHeader: false,
	});
	server.keepAliveTimeout = 0;
	const sockets = new Set<Socket>();
	// Every answer closes its connection, so only a connection's first request is routed.
	const seen = new WeakSet<Socket>();
	const counts = { connections: 0, requests: 0, notFound: 0, foreign: 0, clientErrors: 0 };
	server.on("connection", (socket: Socket) => {
		counts.connections++;
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});
	try {
		await new Promise<void>((resolve, reject) => {
			const refused = (error: NodeJS.ErrnoException): void => {
				reject(
					error.code === "EADDRINUSE" || error.code === "EACCES"
						? inUse(LOOPBACK, port)
						: failed("unavailable"),
				);
			};
			server.once("error", refused);
			server.listen({ host: LOOPBACK, port, exclusive: true }, () => {
				server.removeListener("error", refused);
				resolve();
			});
		});
	} catch (error) {
		server.close();
		throw error;
	}
	server.on("error", () => {});
	if (signal?.aborted) {
		server.close();
		throw failed("aborted");
	}
	const bound = (server.address() as AddressInfo).port;
	const host = `${LOOPBACK}:${bound}`;
	const started = clock.monotonicMs();
	const expiresAt = clock.wallMs() + timeoutMs;
	const outcome = Promise.withResolvers<SiwcCallbackResult>();
	outcome.promise.catch(() => {});
	const closed = Promise.withResolvers<void>();
	const waiting = new AbortController();
	let settled = false;
	let ended = false;
	let answering: Socket | undefined;

	const end = (refusal?: SiwcSignInError): void => {
		if (ended) return;
		ended = true;
		settled = true;
		waiting.abort();
		signal?.removeEventListener("abort", aborted);
		if (refusal) outcome.reject(refusal);
		server.close(() => closed.resolve());
		for (const socket of sockets) if (socket !== answering) socket.destroy();
	};
	const aborted = (): void => end(failed("aborted"));
	signal?.addEventListener("abort", aborted, { once: true });

	const answer = (response: ServerResponse, page: SiwcCallbackPage, after?: () => void): void => {
		const body = page.body;
		response.writeHead(page.status, {
			...PAGE_HEADERS,
			"content-length": String(Buffer.byteLength(body)),
		});
		response.end(body, after);
	};
	const notFound = (response: ServerResponse): void => {
		counts.notFound++;
		answer(response, SIWC_CALLBACK_PAGES.notFound);
	};
	// An HTTP/1.1 request with an Expect header gets the not-found page, never Node's own 100 or 417.
	const expecting = (request: IncomingMessage, response: ServerResponse): void => {
		counts.requests++;
		seen.add(request.socket);
		notFound(response);
	};
	server.on("checkContinue", expecting);
	server.on("checkExpectation", expecting);

	server.on("clientError", (error: NodeJS.ErrnoException, socket: Socket) => {
		counts.clientErrors++;
		if (error.code === "ECONNRESET" || !socket.writable) {
			socket.destroy();
			return;
		}
		const { tooLarge } = SIWC_CALLBACK_PAGES;
		const page =
			error.code === "HPE_HEADER_OVERFLOW"
				? rawPage(tooLarge.status, "Request Header Fields Too Large", tooLarge.body)
				: rawPage(400, "Bad Request", SIWC_CALLBACK_PAGES.notFound.body);
		socket.end(page, () => socket.destroy());
	});

	server.on("request", (request: IncomingMessage, response: ServerResponse) => {
		counts.requests++;
		const again = seen.has(request.socket);
		seen.add(request.socket);
		if (settled || again) return notFound(response);
		const target = request.url ?? "";
		const mark = target.indexOf("?");
		const path = mark === -1 ? target : target.slice(0, mark);
		const hosts = hostCount(request);
		const routed =
			target.startsWith("/") &&
			!target.includes("#") &&
			hosts.count === 1 &&
			hosts.value === host &&
			SIWC_LISTENER_ROUTES.some((route) => route.method === request.method && route.path === path);
		if (!routed) return notFound(response);
		const query = new URLSearchParams(mark === -1 ? "" : target.slice(mark + 1));
		const given = query.get("state");
		if (
			ONCE.some((name) => query.getAll(name).length > 1) ||
			given === null ||
			!sameState(given, state)
		) {
			counts.foreign++;
			return answer(response, SIWC_CALLBACK_PAGES.foreign);
		}
		const error = query.get("error");
		const code = query.get("code");
		const clientId = query.get("client_id");
		const issuer = query.get("iss");
		settled = true;
		answering = request.socket;
		let result: SiwcCallbackResult;
		let page: SiwcCallbackPage;
		if (error !== null || code === null || code === "" || !CODE.test(code)) {
			const reason =
				error !== null
					? (siwcIdentifier(error) ?? "unknown")
					: code === null || code === ""
						? "no_code"
						: "malformed";
			result = Object.freeze({
				kind: "error",
				error: reason,
				...(issuer !== null && { issuer }),
			});
			page = SIWC_CALLBACK_PAGES.cancelled;
		} else {
			result = Object.freeze({
				kind: "code",
				code,
				...(clientId !== null && { clientId }),
				...(issuer !== null && { issuer }),
			});
			page = SIWC_CALLBACK_PAGES.received;
		}
		outcome.resolve(result);
		answer(response, page, () => {
			answering = undefined;
			request.socket.destroy();
		});
		end();
	});

	void (async () => {
		while (!ended) {
			const left = started + timeoutMs - clock.monotonicMs();
			if (left <= 0) return end(failed("timeout"));
			try {
				await clock.after(Math.min(WAIT_MAX_MS, Math.ceil(left)), waiting.signal);
			} catch {
				// A clock that can't wait can't end the window, so the listener ends now.
				if (!waiting.signal.aborted) end(failed("unavailable"));
				return;
			}
		}
	})();

	return Object.freeze({
		port: bound,
		redirectUri: `http://${host}${SIWC_CALLBACK.path}`,
		expiresAt,
		remainingMs: () => Math.min(timeoutMs, Math.max(0, started + timeoutMs - clock.monotonicMs())),
		result: outcome.promise,
		closed: closed.promise,
		close: () => end(failed("closed")),
		stats: () => Object.freeze({ ...counts }),
	});
}
