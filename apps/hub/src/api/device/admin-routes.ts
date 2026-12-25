import {
	Accepted,
	BackupFile,
	BackupPart,
	BackupPartRequest,
	Challenge,
	ChallengeRequest,
	checkRouteLength,
	checkRouteResponseBytes,
	DEVICE_API_ROUTES,
	type DeviceApiRoute,
	decodeDeviceStatement,
	OperationCreated,
	OperationRequest,
	OperationReview,
	OperationSecret,
	OperationSecretHeld,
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
	| { readonly route: "backup-file"; readonly id: string }
	| { readonly route: "backup-part"; readonly body: BackupPartRequest }
	| { readonly route: "operation-secret"; readonly id: string; readonly body: OperationSecret }
	| { readonly route: "challenge"; readonly body: ChallengeRequest }
	| { readonly route: StatementRoute; readonly body: SignedEnvelope };
export type AdminDeviceRoute = AdminDeviceRequest["route"];
export type AdminDeviceResult =
	| OperationCreated
	| OperationReview
	| OperationSecretHeld
	| Challenge
	| Accepted
	| BackupFile
	| BackupPart;

interface Contract<T> {
	safeParse(value: unknown): { readonly success: boolean; readonly data?: T | undefined };
}
const REVIEW_PREFIX = "/device/v1/operations/";
const BACKUP_SUFFIX = "/backup";
const SECRET_SUFFIX = "/secret";
const BODIES: Readonly<
	Record<
		Exclude<AdminDeviceRoute, "operation-review" | "backup-file">,
		Contract<
			OperationRequest | OperationSecret | ChallengeRequest | SignedEnvelope | BackupPartRequest
		>
	>
> = Object.freeze({
	"new-operation": OperationRequest,
	"operation-secret": OperationSecret,
	"backup-part": BackupPartRequest,
	challenge: ChallengeRequest,
	"send-approval": SignedEnvelope,
	"pair-confirmation": SignedEnvelope,
	admin: SignedEnvelope,
});
const RESULTS: Readonly<Record<AdminDeviceRoute, Contract<AdminDeviceResult>>> = Object.freeze({
	"new-operation": OperationCreated,
	"operation-review": OperationReview,
	"backup-file": BackupFile,
	"backup-part": BackupPart,
	"operation-secret": OperationSecretHeld,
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
	if (target.endsWith(BACKUP_SUFFIX)) return "backup-file";
	if (target.endsWith(SECRET_SUFFIX)) return "operation-secret";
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
	if (route === "operation-review" || route === "backup-file") {
		const end = route === "backup-file" ? -BACKUP_SUFFIX.length : undefined;
		const id = Ulid.safeParse(target.slice(REVIEW_PREFIX.length, end)).data;
		return id === undefined || bytes.byteLength > 0 ? undefined : Object.freeze({ route, id });
	}
	const id =
		route === "operation-secret"
			? Ulid.safeParse(target.slice(REVIEW_PREFIX.length, -SECRET_SUFFIX.length)).data
			: undefined;
	if (route === "operation-secret" && id === undefined) return undefined;
	const body = BODIES[route].safeParse(parseBody(route, bytes)).data;
	// A signed statement is read only on the route of its kind.
	if (
		!body ||
		("statement" in body &&
			!decodeDeviceStatement(STATEMENTS[route as StatementRoute], body.statement))
	)
		return undefined;
	return Object.freeze({
		route,
		...(id === undefined ? {} : { id }),
		body: Object.freeze(body),
	}) as AdminDeviceRequest;
}
/** Parses the bytes in place: checkRouteRequestBytes would leave a copy that nothing can clear. */
function parseBody(route: AdminDeviceRoute, bytes: Uint8Array): unknown {
	try {
		return checkRouteLength(route, "request", bytes.byteLength) ? parseStrict(bytes) : undefined;
	} catch {
		return undefined;
	}
}

/** The answer's bytes, only in its contract's shape and about the very thing asked for. */
export function encodeAdminDeviceResult(
	request: AdminDeviceRequest,
	result: unknown,
): Buffer | undefined {
	const answer = RESULTS[request.route].safeParse(result).data;
	if (!answer) return undefined;
	if ("id" in request && answer.id !== request.id) return undefined;
	if (
		request.route === "backup-part" &&
		(answer.id !== request.body.id ||
			!("offset" in answer) ||
			answer.offset !== request.body.offset)
	)
		return undefined;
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
	sent?: () => Promise<unknown>,
): Promise<AdminDeviceResult> {
	switch (request.route) {
		case "new-operation":
			await service.locate(peer, request.body);
			return service.open(peer, request.body);
		case "operation-review":
			return service.review(peer, request.id);
		case "backup-file":
			return service.backupFile(peer, request.id);
		case "backup-part":
			return service.backupPart(peer, request.body, sent);
		case "operation-secret":
			return service.secret(peer, request.id, request.body);
		case "challenge":
			await service.locate(peer, request.body);
			return service.challenge(peer, request.body);
		default:
			return service.accept(peer, STATEMENTS[request.route], request.body);
	}
}
