import type { LookupOptions } from "node:dns";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { createSecureContext } from "node:tls";
import {
	createSiwcAuthFake,
	SIWC_AUTH_ACCOUNT,
	SIWC_AUTH_ENDPOINTS,
	SIWC_AUTH_HOST,
	SIWC_AUTH_IDENTITY_ONLY,
	SIWC_AUTH_ISSUER,
	SIWC_AUTH_NO_PLAN,
	SIWC_AUTH_PATHS,
	SIWC_AUTH_PLAN_SCOPE,
	SIWC_AUTH_REGISTRATION_CLIENT,
	SIWC_AUTH_RESOURCE,
	SIWC_AUTH_SCOPES,
	type SiwcAuthAccount,
	type SiwcAuthFake,
} from "../../../../packages/fakes-siwc/src/siwc-auth.ts";
import { SIWC_API_HOST } from "../../../../packages/protocol-siwc/src/siwc-l2.ts";
import type { PinnedAddress } from "../../../hub/src/index.ts";
import { withNetworkTestHooks } from "../../../hub/src/plugins/broker/network/test-context.ts";
import { createTlsFixture } from "../../../hub/test/plugins/broker/tls-fixture.ts";

// The hub's real pinned path in front of the in-memory auth fake: a TLS server on loopback that
// answers for the auth host, and for the API host once a case serves it, and the network test hooks
// that send the pinned dial to it.

export {
	createSiwcAuthFake,
	SIWC_AUTH_ACCOUNT,
	SIWC_AUTH_ENDPOINTS,
	SIWC_AUTH_HOST,
	SIWC_AUTH_IDENTITY_ONLY,
	SIWC_AUTH_ISSUER,
	SIWC_AUTH_NO_PLAN,
	SIWC_AUTH_PATHS,
	SIWC_AUTH_PLAN_SCOPE,
	SIWC_AUTH_REGISTRATION_CLIENT,
	SIWC_AUTH_RESOURCE,
	SIWC_AUTH_SCOPES,
	type SiwcAuthAccount,
	type SiwcAuthFake,
};

export interface SiwcAuthFrontRequest {
	readonly method: string;
	readonly target: string;
	readonly host: string | undefined;
	readonly headers: Readonly<IncomingHttpHeaders>;
	readonly body: Uint8Array;
}

/** A scripted answer: written as given or raw, held, dropped, stalled, or once `after` settles. */
export interface SiwcAuthFrontAnswer {
	readonly status?: number;
	readonly headers?: Readonly<Record<string, string | readonly string[]>>;
	readonly body?: string | Uint8Array;
	readonly hold?: boolean;
	readonly drop?: boolean;
	/** Writes the head and the body as far as given, and never ends the answer. */
	readonly stall?: boolean;
	/** The answer's bytes, head and framing included, written as given; the connection then ends. */
	readonly raw?: string | Uint8Array;
	readonly after?: PromiseLike<unknown>;
}

export type SiwcAuthFrontAnswers =
	| readonly PinnedAddress[]
	| Error
	| ((host: string, signal: AbortSignal) => Promise<readonly PinnedAddress[]>);

export interface SiwcAuthFront {
	readonly fake: SiwcAuthFake;
	readonly port: number;
	readonly requests: readonly SiwcAuthFrontRequest[];
	readonly sni: readonly string[];
	readonly resolved: readonly string[];
	readonly dialed: readonly (PinnedAddress & { readonly port: number })[];
	readonly lookups: readonly Pick<LookupOptions, "family" | "hints">[];
	handshakes(): number;
	connections(): number;
	/** The connections still open. */
	open(): number;
	answerNext(...answers: readonly SiwcAuthFrontAnswer[]): void;
	/** Answers for the API host from now on; until then that host has no address. */
	serveApi(fetch: (url: string, init: RequestInit) => Promise<Response>): void;
	nextRequest(): Promise<SiwcAuthFrontRequest>;
	net<T>(work: () => T, answers?: SiwcAuthFrontAnswers): T;
	reset(): void;
	close(): Promise<void>;
}

const BODY_MAX_BYTES = 65_536;
const NOT_FORWARDED = new Set(
	"host connection keep-alive transfer-encoding content-length te trailer upgrade".split(" "),
);
const FRAMING = new Set(["content-length", "transfer-encoding", "connection"]);

// The request body, or undefined when it is over the cap.
function received(req: IncomingMessage): Promise<Buffer | undefined> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size <= BODY_MAX_BYTES) chunks.push(chunk);
		});
		req.once("end", () => resolve(size > BODY_MAX_BYTES ? undefined : Buffer.concat(chunks)));
		req.once("error", reject);
	});
}

function gone(res: ServerResponse): boolean {
	return res.destroyed || res.writableEnded || res.socket === null || res.socket.destroyed;
}

async function script(answer: SiwcAuthFrontAnswer, res: ServerResponse): Promise<void> {
	if (answer.drop === true) {
		res.socket?.destroy();
		return;
	}
	if (answer.hold === true) return;
	if (answer.after !== undefined) {
		const settled = (): void => {};
		await Promise.resolve(answer.after).then(settled, settled);
		if (gone(res)) return;
	}
	if (answer.raw !== undefined) {
		res.socket?.end(answer.raw);
		return;
	}
	const raw: string[] = [];
	for (const [name, value] of Object.entries(answer.headers ?? {}))
		for (const item of typeof value === "string" ? [value] : value) raw.push(name, item);
	res.writeHead(answer.status ?? 200, raw);
	if (answer.stall !== true) {
		res.end(answer.body ?? "");
		return;
	}
	res.flushHeaders();
	if (answer.body !== undefined) res.write(answer.body);
}

export async function startSiwcAuthFront(
	options: { readonly fake?: SiwcAuthFake; readonly certificateNames?: readonly string[] } = {},
): Promise<SiwcAuthFront> {
	const fake = options.fake ?? createSiwcAuthFake();
	const tls = await createTlsFixture(options.certificateNames ?? [SIWC_AUTH_HOST, SIWC_API_HOST]);
	const requests: SiwcAuthFrontRequest[] = [];
	const sni: string[] = [];
	const resolved: string[] = [];
	const dialed: (PinnedAddress & { readonly port: number })[] = [];
	const lookups: Pick<LookupOptions, "family" | "hints">[] = [];
	const queue: SiwcAuthFrontAnswer[] = [];
	const waiters: ((request: SiwcAuthFrontRequest) => void)[] = [];
	const sockets = new Set<Socket>();
	let handshakes = 0;
	let connections = 0;
	let handed = 0;
	let api: Parameters<SiwcAuthFront["serveApi"]>[0] | undefined;
	let closing: Promise<void> | undefined;
	const served = (host: string | undefined): boolean =>
		host === SIWC_AUTH_HOST || (host === SIWC_API_HOST && api !== undefined);

	const serve = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const body = await received(req);
		const entry: SiwcAuthFrontRequest = Object.freeze({
			method: req.method ?? "",
			target: req.url ?? "",
			host: req.headers.host,
			headers: Object.freeze({ ...req.headers }),
			body: new Uint8Array(body ?? []),
		});
		requests.push(entry);
		const waiter = waiters.shift();
		if (waiter !== undefined) {
			handed = requests.length;
			waiter(entry);
		}
		if (body === undefined || !served(entry.host)) {
			res.writeHead(body === undefined ? 413 : 421, ["content-length", "0"]).end();
			return;
		}
		const scripted = queue.shift();
		if (scripted !== undefined) return script(scripted, res);
		const left = new AbortController();
		res.once("close", () => left.abort());
		const headers = new Headers();
		for (const [name, value] of Object.entries(req.headers)) {
			if (NOT_FORWARDED.has(name) || value === undefined) continue;
			for (const item of typeof value === "string" ? [value] : value) headers.append(name, item);
		}
		const init = {
			method: entry.method,
			headers,
			body: entry.method === "GET" ? undefined : new Uint8Array(body),
			redirect: "manual",
			signal: left.signal,
		} as const;
		const response =
			entry.host === SIWC_API_HOST && api !== undefined
				? await api(`https://${SIWC_API_HOST}${entry.target}`, init)
				: await fake.fetch(entry.target, init);
		const bytes = new Uint8Array(await response.arrayBuffer());
		const raw: string[] = [];
		response.headers.forEach((value, name) => {
			if (!FRAMING.has(name)) raw.push(name, value);
		});
		if (!gone(res)) res.writeHead(response.status, raw).end(bytes);
	};

	const server = createServer(
		{
			key: tls.key,
			cert: tls.cert,
			SNICallback(name, callback) {
				sni.push(name);
				callback(null, createSecureContext({ key: tls.key, cert: tls.cert }));
			},
		},
		(req, res) => {
			// A dropped answer, or a caller that left, ends the connection without one.
			serve(req, res).catch(() => req.socket.destroy());
		},
	);
	server.on("connection", (socket: Socket) => {
		connections += 1;
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});
	server.on("secureConnection", () => {
		handshakes += 1;
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});
	const { port } = server.address() as AddressInfo;

	return {
		fake,
		port,
		requests,
		sni,
		resolved,
		dialed,
		lookups,
		handshakes: () => handshakes,
		connections: () => connections,
		open: () => sockets.size,
		answerNext(...answers) {
			queue.push(...answers);
		},
		serveApi(fetch) {
			api = fetch;
		},
		nextRequest() {
			const ready = requests[handed];
			if (ready === undefined) return new Promise((resolve) => waiters.push(resolve));
			handed += 1;
			return Promise.resolve(ready);
		},
		net(work, answers = [{ address: "8.8.8.8", family: 4 }]) {
			return withNetworkTestHooks(
				{
					ca: tls.ca,
					resolve: async (host, signal) => {
						resolved.push(host);
						if (!served(host)) throw new Error(`The front doesn't answer for ${host}`);
						if (answers instanceof Error) throw answers;
						return typeof answers === "function" ? answers(host, signal) : answers;
					},
					dial: (pin, to) => {
						dialed.push({ ...pin, port: to });
						return { address: "127.0.0.1", family: 4, port };
					},
					lookupObserved: ({ family, hints }) => {
						lookups.push({ family, hints });
					},
				},
				work,
			);
		},
		reset() {
			for (const list of [requests, sni, resolved, dialed, lookups, queue, waiters])
				list.length = 0;
			handshakes = 0;
			connections = 0;
			handed = 0;
		},
		close() {
			closing ??= new Promise((resolve) => {
				server.close(() => resolve());
				for (const socket of sockets) socket.destroy();
			});
			return closing;
		},
	};
}
