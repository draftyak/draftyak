import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { TLSSocket } from "node:tls";
import { types } from "node:util";
import {
	BootstrapRequest,
	BootstrapStatus,
	checkApiErrorBytes,
	checkRouteLength,
	checkRouteRequestBytes,
	checkRouteResponseBytes,
	DEVICE_API_ERRORS,
	DeviceStatus,
	PairingWindow,
	PairingWindowRequest,
	SendReview,
	SyncPause,
} from "@draftyak/protocol/device-api";
import {
	checkHubRuntimeRequestBytes,
	checkHubRuntimeResponseBytes,
	checkHubRuntimeRouteLength,
	SchedulingStatus,
} from "@draftyak/protocol/hub-runtime";
import { canonicalize, parseStrict } from "@draftyak/protocol/jcs";
import {
	decodePairingPayload,
	MAX_CLAIM_BYTES,
	MAX_REVEAL_BYTES,
	PairingRefusal,
	type PairingRefusalCode,
	PairingResult,
} from "@draftyak/protocol/pairing";
import { Ulid } from "@draftyak/protocol/scalars";
import { ScheduledSummary } from "@draftyak/protocol/scheduled-summary";
import { deviceApiError } from "../../authz/errors.ts";
import {
	type GmailRelayRequest,
	type GmailRelayResult,
	gmailRelayAnswer,
	gmailRelayBytes,
	gmailRelayRoute,
	isGmailRelayRoute,
	readGmailRelay,
} from "../../channels/gmail/connection/flow-routes.ts";
import { GmailFlowError } from "../../channels/gmail/connection/flow-values.ts";
import { ChallengeError } from "../../identity/challenges-support.ts";
import { DevicePairingRefusal } from "../../identity/devices-pairing.ts";
import type { ModuleAnswer } from "../../identity/pending-admin/registered.ts";
import {
	isNativeHttpPath,
	type NativeHttpDispatch,
	NativeHttpRequestError,
	nativeHttpResponseBytes,
	readNativeHttpOperation,
} from "../native-http.ts";
import {
	type AdminDeviceRequest,
	type AdminDeviceResult,
	adminDeviceRequestBytes,
	adminDeviceRouteMethod,
	encodeAdminDeviceResult,
	isAdminDeviceRoute,
	matchAdminDeviceRoute,
	readAdminDeviceRequest,
} from "./admin-routes.ts";
import {
	type AuthorityDeviceRequest,
	type AuthorityDeviceResult,
	authorityDeviceRequestBytes,
	authorityDeviceRouteMethod,
	encodeAuthorityDeviceResult,
	isAuthorityDeviceRoute,
	matchAuthorityDeviceRoute,
	readAuthorityDeviceRequest,
} from "./authority-routes.ts";
import {
	encodeOperationAuthorization,
	OPERATION_AUTHORIZATION_ROUTE,
	type OperationAuthorizationRequest,
	operationAuthorizationId,
} from "./authorization-route.ts";

export type NativeDeviceRequest =
	| { readonly route: "status" }
	| { readonly route: "scheduling" }
	| { readonly route: "scheduling-outbox" }
	| { readonly route: "send-review"; readonly id: string }
	| { readonly route: "bootstrap"; readonly body: BootstrapRequest }
	| { readonly route: "sync-pause"; readonly body: SyncPause }
	| { readonly route: "pairing-window"; readonly body: PairingWindowRequest }
	// The listener owns these bytes and clears them once dispatch settles.
	| { readonly route: "pairing-claim"; readonly body: Uint8Array }
	| { readonly route: "pairing-reveal"; readonly body: Uint8Array }
	| OperationAuthorizationRequest
	| AdminDeviceRequest
	| AuthorityDeviceRequest
	| GmailRelayRequest;
export type NativeDeviceRouteResult =
	| DeviceStatus
	| SendReview
	| SchedulingStatus
	| ScheduledSummary
	| SyncPause
	| PairingWindow
	| PairingResult
	| ModuleAnswer
	| AdminDeviceResult
	| AuthorityDeviceResult
	| GmailRelayResult
	| undefined;

type Route = NativeDeviceRequest["route"];
type Phase = "initial" | "opener" | "reveal";
interface Retention {
	readonly phase: "opener" | "reveal";
	readonly deadline: number;
}

export const nativeDeviceStatusRoute: {
	readonly route: "status";
	readonly method: "GET";
	readonly path: "/device/v1/status";
} = Object.freeze({
	route: "status",
	method: "GET",
	path: "/device/v1/status",
} as const);

const HEADER_BYTES = 8192;
const HEADER_COUNT = 16;
const REQUEST_BYTES = 1024;
const SEND_REVIEW_PREFIX = "/device/v1/outbox/";
const SEND_REVIEW_SUFFIX = "/snapshot";
const REQUEST_MS = 10_000;
const CLOSE_GRACE_MS = 250;
// A transport bound from the public five-minute contract, never a new native window lifetime.
const PAIRING_WINDOW_MS = 300_000;
const attached = new WeakSet<TLSSocket>();

type RefusalCode =
	| "INVALID_REQUEST"
	| "FORBIDDEN"
	| "NOT_FOUND"
	| "TOO_LARGE"
	| "UNAVAILABLE"
	| PairingRefusalCode;
class RouteRefusal extends Error {
	readonly code: RefusalCode;
	constructor(code: RefusalCode) {
		super(code);
		this.code = code;
	}
}
const refuse = (code: RefusalCode): never => {
	throw new RouteRefusal(code);
};

function headers(
	request: IncomingMessage,
	names: (host: string | undefined) => boolean,
): ReadonlyMap<string, string> {
	if (request.httpVersion !== "1.1" || request.rawHeaders.length % 2 !== 0)
		return refuse("INVALID_REQUEST");
	if (request.rawHeaders.length / 2 > HEADER_COUNT) return refuse("TOO_LARGE");
	const captured = new Map<string, string>();
	for (let index = 0; index < request.rawHeaders.length; index += 2) {
		const name = request.rawHeaders[index]?.toLowerCase();
		const value = request.rawHeaders[index + 1];
		if (!name || value === undefined || captured.has(name)) return refuse("INVALID_REQUEST");
		captured.set(name, value);
	}
	if (!names(captured.get("host")) || captured.has("origin")) return refuse("FORBIDDEN");
	// The client certificate is the only credential here; a bearer or cookie never stands in.
	if (captured.has("authorization") || captured.has("cookie")) return refuse("FORBIDDEN");
	for (const name of captured.keys()) {
		if (
			name === "forwarded" ||
			name === "via" ||
			name === "x-real-ip" ||
			name === "x-original-url" ||
			name === "x-rewrite-url" ||
			name.startsWith("x-forwarded-") ||
			name.startsWith("proxy-")
		)
			return refuse("FORBIDDEN");
	}
	if (captured.has("transfer-encoding") || captured.has("expect") || captured.has("upgrade"))
		return refuse("INVALID_REQUEST");
	return captured;
}

function sendReviewId(target: string | undefined): string {
	if (
		target === undefined ||
		!target.startsWith(SEND_REVIEW_PREFIX) ||
		!target.endsWith(SEND_REVIEW_SUFFIX)
	)
		return refuse("NOT_FOUND");
	const id = Ulid.safeParse(target.slice(SEND_REVIEW_PREFIX.length, -SEND_REVIEW_SUFFIX.length));
	if (!id.success) return refuse("INVALID_REQUEST");
	return id.data;
}

function match(request: IncomingMessage): Route {
	const target = request.url;
	if (target === undefined || !target.startsWith("/") || target.startsWith("//"))
		return refuse("FORBIDDEN");
	if (target === nativeDeviceStatusRoute.path) {
		if (request.method !== nativeDeviceStatusRoute.method) return refuse("INVALID_REQUEST");
		return nativeDeviceStatusRoute.route;
	}
	if (target === "/device/v1/scheduling") {
		if (request.method !== "GET") return refuse("INVALID_REQUEST");
		return "scheduling";
	}
	if (target === "/device/v1/scheduling/outbox") {
		if (request.method !== "GET") return refuse("INVALID_REQUEST");
		return "scheduling-outbox";
	}
	if (target === "/device/v1/sync/pause") {
		if (request.method !== "POST") return refuse("INVALID_REQUEST");
		return "sync-pause";
	}
	if (target === "/device/v1/bootstrap") {
		if (request.method !== "POST") return refuse("INVALID_REQUEST");
		return "bootstrap";
	}
	if (target.startsWith(SEND_REVIEW_PREFIX) && target.endsWith(SEND_REVIEW_SUFFIX)) {
		if (request.method !== "GET") return refuse("INVALID_REQUEST");
		sendReviewId(target);
		return "send-review";
	}
	if (target === "/device/v1/pairing/windows") {
		if (request.method !== "POST") return refuse("INVALID_REQUEST");
		return "pairing-window";
	}
	if (target === "/pair/v1/claim") {
		if (request.method !== "POST") return refuse("INVALID_REQUEST");
		return "pairing-claim";
	}
	if (target === "/pair/v1/reveal") {
		if (request.method !== "POST") return refuse("INVALID_REQUEST");
		return "pairing-reveal";
	}
	const authorized = operationAuthorizationId(target);
	if (authorized !== undefined) {
		if (request.method !== OPERATION_AUTHORIZATION_ROUTE.method || authorized === null)
			return refuse("INVALID_REQUEST");
		return OPERATION_AUTHORIZATION_ROUTE.id;
	}
	const admin = matchAdminDeviceRoute(target);
	if (admin !== undefined) {
		if (request.method !== adminDeviceRouteMethod(admin)) return refuse("INVALID_REQUEST");
		return admin;
	}
	const authority = matchAuthorityDeviceRoute(target);
	if (authority !== undefined) {
		if (request.method !== authorityDeviceRouteMethod(authority)) return refuse("INVALID_REQUEST");
		return authority;
	}
	const relay = gmailRelayRoute(target);
	if (relay !== undefined) {
		if (request.method !== "POST") return refuse("INVALID_REQUEST");
		return relay;
	}
	return refuse("NOT_FOUND");
}

function bodyRefusal(route: Route): RefusalCode {
	if (route === "pairing-claim") return "PAIR_CLAIM_INVALID";
	if (route === "pairing-reveal") return "PAIR_REVEAL_INVALID";
	return "TOO_LARGE";
}

function contentLength(captured: ReadonlyMap<string, string>, limit: number, route: Route): number {
	const text = captured.get("content-length");
	if (text === undefined || !/^(?:0|[1-9][0-9]*)$/.test(text)) {
		if (route === "pairing-claim" || route === "pairing-reveal") return refuse(bodyRefusal(route));
		return refuse("INVALID_REQUEST");
	}
	if (text.length > String(limit).length || Number(text) > limit) return refuse(bodyRefusal(route));
	return Number(text);
}

/** Clears a refused request's unread body, which Node still delivers. */
function discard(request: IncomingMessage): void {
	request.on("data", (chunk: unknown) => {
		if (Buffer.isBuffer(chunk)) chunk.fill(0);
	});
}

function receive(
	request: IncomingMessage,
	expected: number,
	limit: number,
	tooLarge: RefusalCode,
): Promise<Uint8Array> {
	return new Promise((resolve, reject) => {
		const { socket } = request;
		const chunks: Buffer[] = [];
		let total = 0;
		let settled = false;
		const cleanup = (): void => {
			request.off("data", data);
			request.off("end", end);
			request.off("aborted", aborted);
			request.off("error", error);
			request.off("close", close);
			socket.off("close", close);
			for (const chunk of chunks) chunk.fill(0);
		};
		const fail = (reason: unknown): void => {
			if (settled) return;
			settled = true;
			request.pause();
			cleanup();
			reject(reason);
		};
		const data = (chunk: unknown): void => {
			if (!Buffer.isBuffer(chunk)) {
				fail(new RouteRefusal("INVALID_REQUEST"));
				return;
			}
			total += chunk.byteLength;
			chunks.push(chunk);
			if (total > limit || total > expected) fail(new RouteRefusal(tooLarge));
		};
		const end = (): void => {
			if (settled) return;
			if (!request.complete || total !== expected) {
				fail(new RouteRefusal("INVALID_REQUEST"));
				return;
			}
			settled = true;
			const body = Buffer.concat(chunks, total);
			cleanup();
			resolve(body);
		};
		const aborted = (): void => fail(new RouteRefusal("INVALID_REQUEST"));
		const error = (): void => fail(new RouteRefusal("INVALID_REQUEST"));
		const close = (): void => aborted();
		request.on("data", data);
		request.once("end", end);
		request.once("aborted", aborted);
		request.once("error", error);
		request.once("close", close);
		// Once a response has finished, Node no longer tells its request that the socket closed.
		socket.once("close", close);
	});
}

/** Parses the bytes in place: checkRouteRequestBytes would leave a copy that nothing can clear. */
function parseBody(route: Route, bytes: Uint8Array): unknown {
	try {
		if (checkRouteLength(route, "request", bytes.byteLength)) return parseStrict(bytes);
	} catch {}
	return refuse("INVALID_REQUEST");
}

function errorBody(code: string): { readonly status: number; readonly body: Buffer } {
	const pairing = PairingRefusal.safeParse({ code });
	if (pairing.success)
		return { status: 403, body: Buffer.from(canonicalize(pairing.data), "utf8") };
	const status = DEVICE_API_ERRORS[code];
	if (status === undefined) return errorBody("UNAVAILABLE");
	const body = Buffer.from(JSON.stringify({ code }), "utf8");
	if (!checkApiErrorBytes(body, status)) return errorBody("UNAVAILABLE");
	return { status, body };
}

function failureCode(error: unknown): string {
	try {
		if (types.isProxy(error)) return "UNAVAILABLE";
		if (
			error instanceof RouteRefusal ||
			error instanceof NativeHttpRequestError ||
			error instanceof GmailFlowError
		)
			return error.code;
		if (error instanceof DevicePairingRefusal) {
			const code: unknown = Object.getOwnPropertyDescriptor(error, "code")?.value;
			const parsed = PairingRefusal.safeParse({ code });
			if (parsed.success) return parsed.data.code;
		}
		if (error instanceof ChallengeError) return error.wire;
		return deviceApiError(error);
	} catch {
		return "UNAVAILABLE";
	}
}

/** Internal composition only: the context supplies its original TLS socket and private dispatch. */
export function attachNativeDeviceHttp(
	socket: TLSSocket,
	dispatch: (request: NativeDeviceRequest) => Promise<NativeDeviceRouteResult>,
	nativeEvents?: (request: IncomingMessage, socket: TLSSocket, head: Buffer) => void,
	refusal?: (method: string | undefined, target: string | undefined) => string | undefined,
	nativeHttp?: NativeHttpDispatch,
	names: (host: string | undefined) => boolean = (host) => host === `127.0.0.1:${socket.localPort}`,
): void {
	if (!(socket instanceof TLSSocket)) return;
	if (
		!socket.encrypted ||
		socket.destroyed ||
		attached.has(socket) ||
		typeof dispatch !== "function"
	) {
		socket.destroy();
		return;
	}
	const port = socket.localPort;
	if (!Number.isSafeInteger(port) || port === undefined || port <= 0 || port > 65535) {
		socket.destroy();
		return;
	}
	attached.add(socket);
	const born = performance.now();
	let phase: Phase = "initial";
	let retainedUntil: number | undefined;
	let closed = false;
	let upgraded = false;
	let ending = false;
	let inFlight = false;
	let responding = false;
	let current: ServerResponse | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let closeTimer: ReturnType<typeof setTimeout> | undefined;
	const destroy = (): void => {
		if (!socket.destroyed) socket.destroy();
	};
	const finishSocket = (): void => {
		if (upgraded) return;
		closeTimer ??= setTimeout(destroy, CLOSE_GRACE_MS);
		try {
			if (!socket.writableEnded) socket.end();
		} catch {
			destroy();
		}
	};
	const arm = (deadline: number): void => {
		if (upgraded) return;
		if (timer !== undefined) clearTimeout(timer);
		timer = setTimeout(
			() => {
				if (upgraded) return;
				if (ending || responding || (!inFlight && phase !== "initial")) destroy();
				else failure("UNAVAILABLE");
			},
			Math.max(0, Math.ceil(deadline - performance.now())),
		);
	};
	const send = (
		response: ServerResponse,
		status: number,
		body: Buffer | undefined,
		retention?: Retention,
	): void => {
		response.once("error", destroy);
		if (
			upgraded ||
			closed ||
			ending ||
			responding ||
			socket.destroyed ||
			!socket.writable ||
			response.headersSent
		) {
			destroy();
			return;
		}
		responding = true;
		ending = retention === undefined;
		response.shouldKeepAlive = retention !== undefined;
		try {
			const output: Record<string, string | number> = {
				connection: retention === undefined ? "close" : "keep-alive",
				"cache-control": "no-store",
				"x-content-type-options": "nosniff",
			};
			if (body !== undefined) {
				output["content-type"] = "application/json; charset=utf-8";
				output["content-length"] = body.byteLength;
			}
			response.writeHead(status, output);
			response.once("finish", () => {
				responding = false;
				if (!retention) return finishSocket();
				phase = retention.phase;
				retainedUntil = retention.deadline;
				inFlight = false;
				current = undefined;
				arm(retention.deadline);
			});
			response.end(body);
		} catch {
			destroy();
		}
	};
	const failure = (code: string, response = current): void => {
		if (upgraded) {
			destroy();
			return;
		}
		if (closed || socket.destroyed) return;
		const { status, body } = errorBody(code);
		if (response) {
			send(response, status, body);
			return;
		}
		if (ending || responding || !socket.writable) {
			destroy();
			return;
		}
		ending = true;
		const head = [
			`HTTP/1.1 ${status} Error`,
			"Content-Type: application/json; charset=utf-8",
			`Content-Length: ${body.byteLength}`,
			"Connection: close",
			"Cache-Control: no-store",
			"",
			"",
		].join("\r\n");
		closeTimer ??= setTimeout(destroy, CLOSE_GRACE_MS);
		try {
			socket.end(Buffer.concat([Buffer.from(head, "ascii"), body]));
		} catch {
			destroy();
		}
	};
	const server = createServer({ maxHeaderSize: HEADER_BYTES, insecureHTTPParser: false });
	server.maxHeadersCount = 0;
	// Our phase deadlines replace automatic non-JSON timeout responses.
	server.requestTimeout = 0;
	server.headersTimeout = 0;
	server.timeout = 0;
	server.keepAliveTimeout = 0;
	socket.once("close", () => {
		closed = true;
		if (timer !== undefined) clearTimeout(timer);
		if (closeTimer !== undefined) clearTimeout(closeTimer);
	});
	socket.on("error", destroy);
	server.on("error", destroy);
	server.on("clientError", (error, stream) => {
		// Node attaches the packet that failed to parse; it can hold the body before the error.
		(error as { rawPacket?: Uint8Array }).rawPacket?.fill(0);
		if (stream !== socket) return destroy();
		failure(
			(error as NodeJS.ErrnoException).code === "HPE_HEADER_OVERFLOW"
				? "TOO_LARGE"
				: "INVALID_REQUEST",
		);
	});
	const refuseExpectation = (request: IncomingMessage, response: ServerResponse): void => {
		discard(request);
		failure("INVALID_REQUEST", response);
	};
	server.on("checkContinue", refuseExpectation);
	server.on("checkExpectation", refuseExpectation);
	server.on("upgrade", (request, stream, head) => {
		if (
			stream !== socket ||
			request.socket !== socket ||
			!Buffer.isBuffer(head) ||
			upgraded ||
			inFlight ||
			responding ||
			ending ||
			closed ||
			socket.destroyed ||
			!socket.writable ||
			current !== undefined ||
			phase !== "initial" ||
			performance.now() >= born + REQUEST_MS
		)
			return destroy();
		if (typeof nativeEvents !== "function") return failure("FORBIDDEN");
		// As for every request, an unknown device can't tell which paths exist.
		try {
			const refused = refusal?.(request.method, request.url);
			if (refused !== undefined) return failure(refused);
		} catch (error) {
			return failure(failureCode(error));
		}
		upgraded = true;
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
		if (closeTimer !== undefined) {
			clearTimeout(closeTimer);
			closeTimer = undefined;
		}
		try {
			nativeEvents(request, socket, head);
		} catch {
			destroy();
		}
	});
	server.on("connect", () => failure("FORBIDDEN"));
	server.on("request", (request, response) => {
		response.once("error", destroy);
		request.once("error", destroy);
		if (upgraded || inFlight || responding || ending || closed || phase === "opener") {
			discard(request);
			return destroy();
		}
		inFlight = true;
		current = response;
		const deadline = Math.min(performance.now() + REQUEST_MS, retainedUntil ?? Infinity);
		arm(deadline);
		let held: Uint8Array | undefined;
		const handle = async (): Promise<void> => {
			const captured = headers(request, names);
			const target = request.url;
			const refused = refusal?.(request.method, target);
			if (refused !== undefined) {
				discard(request);
				return failure(refused, response);
			}
			if (nativeHttp !== undefined && phase === "initial" && isNativeHttpPath(target)) {
				const operation = await readNativeHttpOperation(request);
				if (closed || ending || socket.destroyed) return;
				return nativeHttp(
					operation,
					(result) => send(response, result.status, nativeHttpResponseBytes(operation, result)),
					deadline,
				);
			}
			const route = match(request);
			if (phase === "reveal" && route !== "pairing-reveal") return refuse("FORBIDDEN");
			if (phase === "initial" && route === "pairing-reveal") return refuse("PAIR_WINDOW_CLOSED");
			if (route === "pairing-window" || route === "pairing-claim") {
				const connection = captured.get("connection");
				if (connection !== undefined && connection !== "keep-alive")
					return refuse("INVALID_REQUEST");
			}
			if (isAdminDeviceRoute(route)) {
				const limit = adminDeviceRequestBytes(route);
				if (limit === 0 && captured.has("content-length")) return refuse("INVALID_REQUEST");
				const bytes = await receive(
					request,
					limit === 0 ? 0 : contentLength(captured, limit, route),
					limit,
					bodyRefusal(route),
				);
				held = bytes;
				const asked =
					readAdminDeviceRequest(route, target ?? "", bytes) ?? refuse("INVALID_REQUEST");
				if (closed || ending || socket.destroyed) return;
				const result = await dispatch(asked);
				if (closed || ending || socket.destroyed) return;
				return send(response, 200, encodeAdminDeviceResult(asked, result) ?? refuse("UNAVAILABLE"));
			}
			if (isAuthorityDeviceRoute(route)) {
				const limit = authorityDeviceRequestBytes(route);
				if (limit === 0 && captured.has("content-length")) return refuse("INVALID_REQUEST");
				const bytes = await receive(
					request,
					limit === 0 ? 0 : contentLength(captured, limit, route),
					limit,
					bodyRefusal(route),
				);
				const asked = readAuthorityDeviceRequest(route, bytes) ?? refuse("INVALID_REQUEST");
				if (closed || ending || socket.destroyed) return;
				const result = (await dispatch(asked)) ?? refuse("NOT_FOUND");
				if (closed || ending || socket.destroyed) return;
				return send(
					response,
					200,
					encodeAuthorityDeviceResult(route, result) ?? refuse("UNAVAILABLE"),
				);
			}
			if (route === "operation-authorization") {
				if (captured.has("content-length")) return refuse("INVALID_REQUEST");
				await receive(request, 0, 0, "TOO_LARGE");
				const id = operationAuthorizationId(target ?? "") ?? refuse("INVALID_REQUEST");
				if (closed || ending || socket.destroyed) return;
				const answer = (await dispatch(Object.freeze({ route, id }))) as ModuleAnswer;
				if (closed || ending || socket.destroyed) return;
				const body = encodeOperationAuthorization(answer) ?? refuse("UNAVAILABLE");
				return send(response, answer.status, body);
			}
			let parsed: NativeDeviceRequest;
			if (
				route === "status" ||
				route === "send-review" ||
				route === "scheduling" ||
				route === "scheduling-outbox"
			) {
				if (captured.has("content-length")) return refuse("INVALID_REQUEST");
				const bytes = await receive(request, 0, 0, "TOO_LARGE");
				const absent =
					route === "scheduling" || route === "scheduling-outbox"
						? checkHubRuntimeRequestBytes(route, undefined)
						: checkRouteRequestBytes(route, undefined);
				if (bytes.byteLength !== 0 || !absent) return refuse("INVALID_REQUEST");
				parsed =
					route === "send-review"
						? Object.freeze({ route, id: sendReviewId(target) })
						: Object.freeze({ route });
			} else {
				const limit =
					route === "pairing-claim"
						? MAX_CLAIM_BYTES
						: route === "pairing-reveal"
							? MAX_REVEAL_BYTES
							: isGmailRelayRoute(route)
								? gmailRelayBytes(route)
								: REQUEST_BYTES;
				const bytes = await receive(
					request,
					contentLength(captured, limit, route),
					limit,
					bodyRefusal(route),
				);
				held = bytes;
				if (route === "sync-pause") {
					const body = SyncPause.safeParse(parseBody(route, bytes));
					if (!body.success) return refuse("INVALID_REQUEST");
					parsed = Object.freeze({ route, body: Object.freeze(body.data) });
				} else if (route === "bootstrap") {
					const body = BootstrapRequest.safeParse(parseBody(route, bytes));
					if (!body.success) return refuse("INVALID_REQUEST");
					parsed = Object.freeze({ route, body: Object.freeze(body.data) });
				} else if (route === "pairing-window") {
					const body = PairingWindowRequest.safeParse(parseBody(route, bytes));
					if (!body.success) return refuse("INVALID_REQUEST");
					parsed = Object.freeze({ route, body: Object.freeze(body.data) });
				} else if (isGmailRelayRoute(route)) {
					parsed = readGmailRelay(route, bytes);
				} else {
					// The window reads these bytes itself, so that it can count a malformed claim.
					parsed = Object.freeze({ route, body: bytes });
				}
			}
			if (closed || ending || socket.destroyed) return;
			const operationStarted = performance.now();
			const result = await dispatch(parsed);
			if (closed || ending || socket.destroyed) return;
			if (route === "pairing-reveal") {
				if (result !== undefined) return refuse("UNAVAILABLE");
				return send(response, 204, undefined);
			}
			if (isGmailRelayRoute(route)) return send(response, 200, gmailRelayAnswer(route, result));
			if (route === "send-review" && result === undefined) return refuse("NOT_FOUND");
			const checked =
				route === "status"
					? DeviceStatus.safeParse(result)
					: route === "sync-pause"
						? SyncPause.safeParse(result)
						: route === "scheduling"
							? SchedulingStatus.safeParse(result)
							: route === "scheduling-outbox"
								? ScheduledSummary.safeParse(result)
								: route === "send-review"
									? SendReview.safeParse(result)
									: route === "bootstrap"
										? BootstrapStatus.safeParse(result)
										: route === "pairing-window"
											? PairingWindow.safeParse(result)
											: PairingResult.safeParse(result);
			if (!checked.success) return refuse("UNAVAILABLE");
			if (
				parsed.route === "send-review" &&
				(!("id" in checked.data) || checked.data.id !== parsed.id)
			)
				return refuse("UNAVAILABLE");
			const encoded = canonicalize(checked.data);
			if (
				(route === "send-review" &&
					!checkRouteLength(route, "response", Buffer.byteLength(encoded))) ||
				((route === "scheduling" || route === "scheduling-outbox") &&
					!checkHubRuntimeRouteLength(route, "response", Buffer.byteLength(encoded)))
			)
				return refuse("UNAVAILABLE");
			const body = Buffer.from(encoded, "utf8");
			if (route === "scheduling" || route === "scheduling-outbox") {
				if (!checkHubRuntimeResponseBytes(route, body)) return refuse("UNAVAILABLE");
			} else if (
				route === "status" ||
				route === "sync-pause" ||
				route === "send-review" ||
				route === "bootstrap" ||
				route === "pairing-window"
			) {
				if (!checkRouteResponseBytes(route, body)) return refuse("UNAVAILABLE");
			}
			if (route === "pairing-window") {
				const window = PairingWindow.parse(checked.data);
				const wall = Date.now();
				const payload = decodePairingPayload(window.pairingCode, wall);
				const now = performance.now();
				const deadline = Math.min(now + payload.exp - wall, operationStarted + PAIRING_WINDOW_MS);
				if (deadline <= now) return refuse("UNAVAILABLE");
				return send(response, 200, body, { phase: "opener", deadline });
			}
			if (route === "pairing-claim") {
				const deadline = born + PAIRING_WINDOW_MS;
				if (deadline <= performance.now()) return refuse("PAIR_WINDOW_CLOSED");
				return send(response, 200, body, { phase: "reveal", deadline });
			}
			send(response, 200, body);
		};
		void handle()
			.finally(() => held?.fill(0))
			.catch((error: unknown) => {
				discard(request);
				failure(failureCode(error), response);
			});
	});
	arm(born + REQUEST_MS);
	// Only the original accepted TLS connection is composed; there is no listen or bind call.
	server.emit("connection", socket);
}
