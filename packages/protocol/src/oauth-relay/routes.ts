import type * as z from "zod";
import {
	checkFlowLength,
	checkFlowValue,
	type FlowContract,
	type FlowDirection,
	type FlowRoute,
	flowRoute,
	flowRouteAllows,
	receiveFlow,
} from "../device-api/flow-routes.ts";
import {
	GmailFlowAuthorization,
	GmailFlowAuthorizeRequest,
	GmailFlowClientRequest,
	GmailFlowRelayRequest,
	GmailFlowView,
	OAUTH_RELAY_RESPONSE_BYTES,
} from "./fields.ts";

export type OAuthRelayRouteId = "client" | "authorize" | "relay";
export interface OAuthRelayRoute extends FlowRoute<OAuthRelayRouteId> {}
const route = (
	id: OAuthRelayRouteId,
	request: string,
	requestBytes: number,
	response: string,
): OAuthRelayRoute =>
	flowRoute("gmail", id, request, requestBytes, response, OAUTH_RELAY_RESPONSE_BYTES);
export const OAUTH_RELAY_ROUTES: readonly OAuthRelayRoute[] = Object.freeze([
	route("client", "GmailFlowClientRequest", 32_768, "GmailFlowView"),
	route("authorize", "GmailFlowAuthorizeRequest", 512, "GmailFlowAuthorization"),
	route("relay", "GmailFlowRelayRequest", 2048, "GmailFlowView"),
]);
/** The schemas the routes name, for the JSON Schema export. Check values with the route checks. */
export const OAUTH_RELAY_SCHEMAS: Readonly<Record<string, z.ZodType>> = Object.freeze({
	GmailFlowClientRequest,
	GmailFlowAuthorizeRequest,
	GmailFlowRelayRequest,
	GmailFlowAuthorization,
	GmailFlowView,
});

export interface OAuthRelayRequests {
	readonly client: GmailFlowClientRequest;
	readonly authorize: GmailFlowAuthorizeRequest;
	readonly relay: GmailFlowRelayRequest;
}
export interface OAuthRelayResponses {
	readonly client: GmailFlowView;
	readonly authorize: GmailFlowAuthorization;
	readonly relay: GmailFlowView;
}

/** A fixed message: it never carries a submitted value, member name or parser detail. */
export class OAuthRelayRefused extends Error {
	override name = "OAuthRelayRefused";
	constructor() {
		super("OAuth relay data refused");
	}
}

const contract: FlowContract = Object.freeze({
	routes: OAUTH_RELAY_ROUTES,
	schemas: OAUTH_RELAY_SCHEMAS,
	view: "GmailFlowView",
});

export function checkOAuthRelayLength(
	routeId: string,
	direction: FlowDirection,
	byteLength: number,
): boolean {
	return checkFlowLength(contract, routeId, direction, byteLength);
}
export const checkOAuthRelayRequest = (routeId: string, value: unknown): boolean =>
	checkFlowValue(contract, routeId, "request", value);
export const checkOAuthRelayResponse = (routeId: string, value: unknown): boolean =>
	checkFlowValue(contract, routeId, "response", value);
export const checkOAuthRelayRequestBytes = (routeId: string, bytes: Uint8Array): boolean =>
	receiveFlow(contract, routeId, "request", bytes) !== undefined;
export const checkOAuthRelayResponseBytes = (routeId: string, bytes: Uint8Array): boolean =>
	receiveFlow(contract, routeId, "response", bytes) !== undefined;

export function parseOAuthRelayRequestBytes<K extends OAuthRelayRouteId>(
	routeId: K,
	bytes: Uint8Array,
): OAuthRelayRequests[K] {
	const value = receiveFlow(contract, routeId, "request", bytes);
	if (value === undefined) throw new OAuthRelayRefused();
	return value as OAuthRelayRequests[K];
}
export function parseOAuthRelayResponseBytes<K extends OAuthRelayRouteId>(
	routeId: K,
	bytes: Uint8Array,
): OAuthRelayResponses[K] {
	const value = receiveFlow(contract, routeId, "response", bytes);
	if (value === undefined) throw new OAuthRelayRefused();
	return value as OAuthRelayResponses[K];
}

/** A known, non-revoked device confirmed in the current epoch that holds the route's capability. */
export function oauthRelayRouteAllows(routeId: string, peer: unknown): boolean {
	return flowRouteAllows(contract, routeId, peer);
}
