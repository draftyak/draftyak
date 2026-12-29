import {
	Accepted,
	Challenge,
	ChallengeRequest,
	checkRouteRequestBytes,
	checkRouteResponseBytes,
	DEVICE_API_ROUTES,
	type DeviceApiRoute,
	OperationCreated,
	OperationRequest,
	OperationReview,
	SignedEnvelope,
} from "@draftyak/protocol/device-api";
import { canonicalize, parseStrict } from "@draftyak/protocol/jcs";
import { Ulid } from "@draftyak/protocol/scalars";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import type {
	PendingAdminService,
	PendingAdminStatement,
} from "../../identity/pending-admin/service.ts";

type StatementRoute = "send-approval" | "pair-confirmation" | "admin";
const STATEMENTS: Readonly<Record<StatementRoute, PendingAdminStatement>> = Object.freeze({
	"send-approval": "approval.send.v1",
	"pair-confirmation": "pair-confirm.v1",
	admin: "admin.v1",
});

/** What the approval window may ask over the device channel. */
export type AdminDeviceRequest =
	| { readonly route: "new-operation"; readonly body: OperationRequest }
	| { readonly route: "operation-review"; readonly id: string }
	| { readonly route: "challenge"; readonly body: ChallengeRequest }
	| { readonly route: StatementRoute; readonly body: SignedEnvelope };
export type AdminDeviceRoute = AdminDeviceRequest["route"];
export type AdminDeviceResult = OperationCreated | OperationReview | Challenge | Accepted;

interface Contract<T> {
	safeParse(value: unknown): { readonly success: boolean; readonly data?: T | undefined };
}
const REVIEW_PREFIX = "/device/v1/operations/";
const BODIES: Readonly<
	Record<
		Exclude<AdminDeviceRoute, "operation-review">,
		Contract<OperationRequest | ChallengeRequest | SignedEnvelope>
	>
> = Object.freeze({
	"new-operation": OperationRequest,
	challenge: ChallengeRequest,
	"send-approval": SignedEnvelope,
	"pair-confirmation": SignedEnvelope,
	admin: SignedEnvelope,
});
const RESULTS: Readonly<Record<AdminDeviceRoute, Contract<AdminDeviceResult>>> = Object.freeze({
	"new-operation": OperationCreated,
	"operation-review": OperationReview,
	challenge: Challenge,
	"send-approval": Accepted,
	"pair-confirmation": Accepted,
	admin: Accepted,
});
const CATALOGUE: ReadonlyMap<string, DeviceApiRoute> = new Map(
	DEVICE_API_ROUTES.filter(({ id }) => Object.hasOwn(RESULTS, id)).map((route) => [
		route.id,
		route,
	]),
);
const PATHS: ReadonlyMap<string, AdminDeviceRoute> = new Map(
	[...CATALOGUE.values()].map(({ id, path }) => [path, id as AdminDeviceRoute]),
);

export const isAdminDeviceRoute = (route: string): route is AdminDeviceRoute =>
	CATALOGUE.has(route);
export const isAdminDeviceRequest = (request: {
	readonly route: string;
}): request is AdminDeviceRequest => isAdminDeviceRoute(request.route);

export function matchAdminDeviceRoute(target: string): AdminDeviceRoute | undefined {
	if (!target.startsWith(REVIEW_PREFIX)) return PATHS.get(target);
	return target.includes("/", REVIEW_PREFIX.length) ? undefined : "operation-review";
}
export function adminDeviceRouteMethod(route: AdminDeviceRoute): string | undefined {
	return CATALOGUE.get(route)?.method;
}
export function adminDeviceRequestBytes(route: AdminDeviceRoute): number {
	return CATALOGUE.get(route)?.requestBytes ?? 0;
}

/** The request as its contract reads it; undefined for anything else. */
export function readAdminDeviceRequest(
	route: AdminDeviceRoute,
	target: string,
	bytes: Uint8Array,
): AdminDeviceRequest | undefined {
	if (route === "operation-review") {
		const id = Ulid.safeParse(target.slice(REVIEW_PREFIX.length)).data;
		return id === undefined || bytes.byteLength > 0 ? undefined : Object.freeze({ route, id });
	}
	if (!checkRouteRequestBytes(route, bytes)) return undefined;
	const body = BODIES[route].safeParse(parseStrict(bytes));
	return body.success
		? (Object.freeze({ route, body: Object.freeze(body.data) }) as AdminDeviceRequest)
		: undefined;
}

/** The answer's bytes, only in its contract's shape and about the very thing asked for. */
export function encodeAdminDeviceResult(
	request: AdminDeviceRequest,
	result: unknown,
): Buffer | undefined {
	const answer = RESULTS[request.route].safeParse(result).data;
	if (!answer) return undefined;
	if (request.route === "operation-review" && answer.id !== request.id) return undefined;
	if (
		request.route === "challenge" &&
		(answer.id !== request.body.id || !("kind" in answer) || answer.kind !== request.body.kind)
	)
		return undefined;
	const bytes = Buffer.from(canonicalize(answer), "utf8");
	return checkRouteResponseBytes(request.route, bytes) ? bytes : undefined;
}

export async function dispatchAdminDeviceRequest(
	service: PendingAdminService,
	peer: NativeDevicePeer,
	request: AdminDeviceRequest,
): Promise<AdminDeviceResult> {
	switch (request.route) {
		case "new-operation":
			return service.open(peer, request.body);
		case "operation-review":
			return service.review(peer, request.id);
		case "challenge":
			return service.challenge(peer, request.body);
		default:
			return service.accept(peer, STATEMENTS[request.route], request.body);
	}
}
