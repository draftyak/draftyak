import { canonicalize, parseStrict } from "@draftyak/protocol/jcs";
import {
	checkOAuthRelayLength,
	checkOAuthRelayResponseBytes,
	type GmailFlowAuthorization,
	OAUTH_RELAY_ROUTES,
	OAUTH_RELAY_SCHEMAS,
	type OAuthRelayRequests,
	type OAuthRelayRoute,
	type OAuthRelayRouteId,
} from "@draftyak/protocol/oauth-relay";
import type { NativeDevicePeer } from "../../../authz/native-peer.ts";
import {
	GmailFlowError,
	type GmailFlowErrorCode,
	type GmailFlowStatus,
	refuseFlow,
} from "./flow-values.ts";
import type { GmailSignIn } from "./sign-in.ts";

const BASE = "/api/v1/accounts/gmail/flow";
export const GMAIL_FLOW_REQUEST_BYTES = 1024;
const RESPONSE_BYTES = 4096;

interface FlowRoute {
	readonly operationId: "startGmailFlow" | "getGmailFlow" | "cancelGmailFlow";
	readonly method: "GET" | "POST";
	/** The request body in the API's document; null takes none. */
	readonly schemaRef: "draftyak.native.GmailFlowStart" | "draftyak.native.GmailFlowCancel" | null;
	readonly call: (signIn: GmailSignIn, peer: NativeDevicePeer, body: unknown) => GmailFlowStatus;
}
const API_ROUTES: ReadonlyMap<string, FlowRoute> = new Map<string, FlowRoute>([
	[
		`${BASE}/start`,
		{
			operationId: "startGmailFlow",
			method: "POST",
			schemaRef: "draftyak.native.GmailFlowStart",
			call: (signIn, peer, body) => signIn.start(peer, body),
		},
	],
	[
		`${BASE}/current`,
		{
			operationId: "getGmailFlow",
			method: "GET",
			schemaRef: null,
			call: (signIn, peer) => signIn.current(peer) ?? refuseFlow("NOT_FOUND"),
		},
	],
	[
		`${BASE}/cancel`,
		{
			operationId: "cancelGmailFlow",
			method: "POST",
			schemaRef: "draftyak.native.GmailFlowCancel",
			call: (signIn, peer, body) => signIn.cancel(peer, body),
		},
	],
]);
type Refusal = Exclude<GmailFlowErrorCode, "STALE">;
const STATUS: Readonly<Record<Refusal, 400 | 403 | 404 | 503>> = Object.freeze({
	INVALID_REQUEST: 400,
	FORBIDDEN: 403,
	NOT_FOUND: 404,
	UNAVAILABLE: 503,
});

export interface GmailFlowApiRouteDescriptor extends Pick<FlowRoute, "operationId" | "method"> {
	readonly path: string;
	readonly request: Readonly<{ schemaRef: FlowRoute["schemaRef"]; maxBytes: number }>;
	readonly response: Readonly<{ schemaRef: "draftyak.native.GmailFlowStatus"; maxBytes: number }>;
	readonly errors: ReadonlyArray<Readonly<{ status: 400 | 403 | 404 | 503; code: Refusal }>>;
	readonly security: Readonly<{ nativeOnly: true; capability: "admin" }>;
}
const ERRORS: GmailFlowApiRouteDescriptor["errors"] = Object.freeze(
	(Object.keys(STATUS) as Refusal[]).map((code) => Object.freeze({ status: STATUS[code], code })),
);
/** The routes above, for the hub API's route list and its document. */
export const GMAIL_FLOW_API_ROUTE_DESCRIPTORS: readonly GmailFlowApiRouteDescriptor[] =
	Object.freeze(
		[...API_ROUTES].map(([path, { operationId, method, schemaRef }]) =>
			Object.freeze({
				operationId,
				method,
				path,
				request: Object.freeze({
					schemaRef,
					maxBytes: schemaRef === null ? 0 : GMAIL_FLOW_REQUEST_BYTES,
				}),
				response: Object.freeze({
					schemaRef: "draftyak.native.GmailFlowStatus",
					maxBytes: RESPONSE_BYTES,
				}),
				errors: ERRORS,
				security: Object.freeze({ nativeOnly: true, capability: "admin" }),
			}),
		),
	);

export interface GmailFlowApiResponse {
	readonly status: 200 | 400 | 403 | 404 | 503;
	readonly body: Uint8Array;
}

/** Whether this hub API request carries a flow request body. */
export function hasGmailFlowBody(method: string, path: string): boolean {
	return method === "POST" && API_ROUTES.get(path)?.method === "POST";
}

function requestValue(route: FlowRoute, body: Uint8Array | undefined): unknown {
	if (route.method === "GET") return body === undefined ? undefined : refuseFlow("INVALID_REQUEST");
	if (body === undefined || body.byteLength > GMAIL_FLOW_REQUEST_BYTES)
		return refuseFlow("INVALID_REQUEST");
	try {
		return parseStrict(body);
	} catch {
		return refuseFlow("INVALID_REQUEST");
	}
}

/** Serves start, current and cancel; undefined leaves any other path to its own handler. */
export function dispatchGmailFlow(
	signIn: () => GmailSignIn,
	peer: NativeDevicePeer,
	method: string,
	path: string,
	body: Uint8Array | undefined,
): GmailFlowApiResponse | undefined {
	const route = API_ROUTES.get(path);
	if (route === undefined) return undefined;
	try {
		if (route.method !== method) return refuseFlow("INVALID_REQUEST");
		const value = requestValue(route, body);
		const answer = Buffer.from(canonicalize(route.call(signIn(), peer, value)));
		if (answer.byteLength > RESPONSE_BYTES) return refuseFlow("UNAVAILABLE");
		return Object.freeze({ status: 200, body: answer });
	} catch (error) {
		// This API has no answer for a step that came too late.
		const code =
			error instanceof GmailFlowError && error.code !== "STALE" ? error.code : "UNAVAILABLE";
		return Object.freeze({ status: STATUS[code], body: Buffer.from(`{"code":"${code}"}`) });
	}
}

/** One step of the relay contract, its body already checked. */
export type GmailRelayRequest = {
	readonly [K in OAuthRelayRouteId]: {
		readonly route: `gmail-flow-${K}`;
		readonly body: OAuthRelayRequests[K];
	};
}[OAuthRelayRouteId];
export type GmailRelayRoute = GmailRelayRequest["route"];
export type GmailRelayResult = GmailFlowStatus | GmailFlowAuthorization;

const RELAY_ROUTES = new Map<string, OAuthRelayRoute>(
	OAUTH_RELAY_ROUTES.map((entry) => [`gmail-flow-${entry.id}`, entry]),
);
function relayRoute(route: GmailRelayRoute): OAuthRelayRoute {
	return RELAY_ROUTES.get(route) ?? refuseFlow("NOT_FOUND");
}
/** The relay step at this device API path. */
export function gmailRelayRoute(path: string): GmailRelayRoute | undefined {
	const id = OAUTH_RELAY_ROUTES.find((entry) => entry.path === path)?.id;
	return id === undefined ? undefined : `gmail-flow-${id}`;
}
export function isGmailRelayRoute(route: string): route is GmailRelayRoute {
	return RELAY_ROUTES.has(route);
}
export function isGmailRelay(request: { readonly route: string }): request is GmailRelayRequest {
	return isGmailRelayRoute(request.route);
}
export function gmailRelayBytes(route: GmailRelayRoute): number {
	return relayRoute(route).requestBytes;
}

/**
 * Reads a relay step and wipes the received bytes, which may hold a client secret or a code. They
 * are parsed in place: parseOAuthRelayRequestBytes would leave a copy that nothing can clear.
 */
export function readGmailRelay(route: GmailRelayRoute, bytes: Uint8Array): GmailRelayRequest {
	try {
		const { id, request } = relayRoute(route);
		if (!checkOAuthRelayLength(id, "request", bytes.byteLength)) refuseFlow("INVALID_REQUEST");
		const body =
			OAUTH_RELAY_SCHEMAS[request]?.parse(parseStrict(bytes)) ?? refuseFlow("INVALID_REQUEST");
		return Object.freeze({ route, body }) as GmailRelayRequest;
	} catch {
		return refuseFlow("INVALID_REQUEST");
	} finally {
		bytes.fill(0);
	}
}
export function dispatchGmailRelay(
	signIn: GmailSignIn,
	peer: NativeDevicePeer,
	request: GmailRelayRequest,
): GmailRelayResult {
	if (request.route === "gmail-flow-client") return signIn.bindClient(peer, request.body);
	if (request.route === "gmail-flow-authorize") return signIn.authorize(peer, request.body);
	return signIn.relay(peer, request.body);
}
/** The answer's bytes, if they fit the contract. */
export function gmailRelayAnswer(route: GmailRelayRoute, result: unknown): Buffer {
	const answer = Buffer.from(canonicalize(result));
	return checkOAuthRelayResponseBytes(relayRoute(route).id, answer)
		? answer
		: refuseFlow("UNAVAILABLE");
}
