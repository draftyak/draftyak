import {
	AttachmentPart,
	AttachmentPartRequest,
	checkRouteRequestBytes,
	checkRouteResponseBytes,
	DEVICE_API_ROUTES,
	type DeviceApiRoute,
} from "@draftyak/protocol/device-api";
import { canonicalize, parseStrict } from "@draftyak/protocol/jcs";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import type { NativeAttachments } from "../attachments.ts";

/** What the app itself fetches of one message. A page only names it and never gets the answer. */
export type MessageDeviceRequest = {
	readonly route: "attachment-part";
	readonly body: AttachmentPartRequest;
};
export type MessageDeviceRoute = MessageDeviceRequest["route"];
export type MessageDeviceResult = AttachmentPart;

interface Contract<T> {
	safeParse(value: unknown): { readonly success: boolean; readonly data?: T | undefined };
}
const BODIES: Readonly<Record<MessageDeviceRoute, Contract<MessageDeviceRequest["body"]>>> =
	Object.freeze({ "attachment-part": AttachmentPartRequest });
const RESULTS: Readonly<Record<MessageDeviceRoute, Contract<MessageDeviceResult>>> = Object.freeze({
	"attachment-part": AttachmentPart,
});
const CATALOGUE: ReadonlyMap<string, DeviceApiRoute> = new Map(
	DEVICE_API_ROUTES.filter(({ id }) => Object.hasOwn(RESULTS, id)).map((route) => [
		route.id,
		route,
	]),
);
const PATHS: ReadonlyMap<string, MessageDeviceRoute> = new Map(
	[...CATALOGUE.values()].map(({ id, path }) => [path, id as MessageDeviceRoute]),
);

export const isMessageDeviceRoute = (route: string): route is MessageDeviceRoute =>
	CATALOGUE.has(route);
export const isMessageDeviceRequest = (request: {
	readonly route: string;
}): request is MessageDeviceRequest => isMessageDeviceRoute(request.route);

export function matchMessageDeviceRoute(target: string): MessageDeviceRoute | undefined {
	return PATHS.get(target);
}
export function messageDeviceRouteMethod(route: MessageDeviceRoute): string | undefined {
	return CATALOGUE.get(route)?.method;
}
export function messageDeviceRequestBytes(route: MessageDeviceRoute): number {
	return CATALOGUE.get(route)?.requestBytes ?? 0;
}

/** The request as its contract reads it; undefined for anything else. */
export function readMessageDeviceRequest(
	route: MessageDeviceRoute,
	bytes: Uint8Array,
): MessageDeviceRequest | undefined {
	if (!checkRouteRequestBytes(route, bytes)) return undefined;
	const body = BODIES[route].safeParse(parseStrict(bytes)).data;
	return body && Object.freeze({ route, body: Object.freeze(body) });
}

/** The answer's bytes, only in its contract's shape and with everything that the request named. */
export function encodeMessageDeviceResult(
	{ route, body }: MessageDeviceRequest,
	result: unknown,
): Buffer | undefined {
	const answer = RESULTS[route].safeParse(result).data;
	if (!answer) return undefined;
	const named = new Map<string, unknown>(Object.entries(answer));
	if (Object.entries(body).some(([key, value]) => named.get(key) !== value)) return undefined;
	const bytes = Buffer.from(canonicalize(answer), "utf8");
	return checkRouteResponseBytes(route, bytes) ? bytes : undefined;
}

/** Undefined when the hub has nothing to answer that this device may know. */
export function dispatchMessageDeviceRequest(
	attachments: NativeAttachments,
	peer: NativeDevicePeer,
	request: MessageDeviceRequest,
): Promise<MessageDeviceResult | undefined> {
	return attachments.part(peer, request.body);
}
