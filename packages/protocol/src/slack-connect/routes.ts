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
import { SlackFlowTokensRequest, SlackFlowView } from "./fields.ts";

export type SlackConnectRouteId = "tokens";
export interface SlackConnectRoute extends FlowRoute<SlackConnectRouteId> {}
export const SLACK_CONNECT_ROUTES: readonly SlackConnectRoute[] = Object.freeze([
	flowRoute("slack", "tokens", "SlackFlowTokensRequest", 8192, "SlackFlowView", 8192),
]);
/** The schemas the route names, for the JSON Schema export. Check values with the route checks. */
export const SLACK_CONNECT_SCHEMAS: Readonly<Record<string, z.ZodType>> = Object.freeze({
	SlackFlowTokensRequest,
	SlackFlowView,
});

/** A fixed message: it never carries a submitted value, member name or parser detail. */
export class SlackConnectRefused extends Error {
	override name = "SlackConnectRefused";
	constructor() {
		super("Slack connect data refused");
	}
}

const contract: FlowContract = Object.freeze({
	routes: SLACK_CONNECT_ROUTES,
	schemas: SLACK_CONNECT_SCHEMAS,
	view: "SlackFlowView",
});

export function checkSlackConnectLength(
	routeId: string,
	direction: FlowDirection,
	byteLength: number,
): boolean {
	return checkFlowLength(contract, routeId, direction, byteLength);
}
export const checkSlackConnectRequest = (routeId: string, value: unknown): boolean =>
	checkFlowValue(contract, routeId, "request", value);
export const checkSlackConnectResponse = (routeId: string, value: unknown): boolean =>
	checkFlowValue(contract, routeId, "response", value);
export const checkSlackConnectRequestBytes = (routeId: string, bytes: Uint8Array): boolean =>
	receiveFlow(contract, routeId, "request", bytes) !== undefined;
export const checkSlackConnectResponseBytes = (routeId: string, bytes: Uint8Array): boolean =>
	receiveFlow(contract, routeId, "response", bytes) !== undefined;

export function parseSlackConnectRequestBytes(
	routeId: SlackConnectRouteId,
	bytes: Uint8Array,
): SlackFlowTokensRequest {
	const value = receiveFlow(contract, routeId, "request", bytes);
	if (value === undefined) throw new SlackConnectRefused();
	return value as SlackFlowTokensRequest;
}
export function parseSlackConnectResponseBytes(
	routeId: SlackConnectRouteId,
	bytes: Uint8Array,
): SlackFlowView {
	const value = receiveFlow(contract, routeId, "response", bytes);
	if (value === undefined) throw new SlackConnectRefused();
	return value as SlackFlowView;
}

/** A known, non-revoked device confirmed in the current epoch that holds the route's capability. */
export function slackConnectRouteAllows(routeId: string, peer: unknown): boolean {
	return flowRouteAllows(contract, routeId, peer);
}
