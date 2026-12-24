import { canonicalize } from "@draftyak/protocol/jcs";
import { Ulid } from "@draftyak/protocol/scalars";
import { deviceApiError } from "../authz/errors.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import type { HubSession } from "../lifecycle/session.ts";
import type { NativeApiErrorCode, NativeApiResponse } from "./router.ts";
import { createSchedulingNotice, type SchedulingNotice } from "./scheduling-notice.ts";
import {
	createSchedulingOutbox,
	type NativeSchedulingSources,
	type OutboxCancelResult,
	type ScheduledSendPage,
} from "./scheduling-outbox.ts";
import {
	cancelledOutboxId,
	OUTBOX_CANCEL_PATH,
	SCHEDULED_PAGE_MAX_BYTES,
	SCHEDULED_SENDS_PATH,
	SCHEDULING_BASE,
	SCHEDULING_MAX_BYTES,
	SCHEDULING_NOTICE_PATH,
} from "./scheduling-paths.ts";

const CURSOR = `${SCHEDULED_SENDS_PATH}?afterId=`;
const MAX_PATH = 128;

export interface NativeSchedulingApiRoutes {
	dispatch(
		peer: NativeDevicePeer,
		method: string,
		path: string,
		body: Uint8Array | undefined,
	): NativeApiResponse | undefined;
}
export interface NativeSchedulingApiRouteDescriptor {
	readonly operationId:
		| "getSchedulingNotice"
		| "acknowledgeSchedulingNotice"
		| "pageScheduledSends"
		| "cancelOutboxItem";
	readonly method: "GET" | "PUT" | "POST";
	readonly path:
		| typeof SCHEDULING_NOTICE_PATH
		| typeof SCHEDULED_SENDS_PATH
		| typeof OUTBOX_CANCEL_PATH;
	readonly request: Readonly<{ schemaRef: null; maxBytes: 0 }>;
	readonly response: Readonly<{
		schemaRef:
			| "draftyak.native.SchedulingNotice"
			| "draftyak.native.ScheduledSendPage"
			| "draftyak.native.OutboxCancelResult";
		maxBytes: number;
	}>;
	readonly errors: ReadonlyArray<
		Readonly<{ status: 400 | 403 | 404 | 503; code: NativeApiErrorCode }>
	>;
	readonly security: Readonly<{ nativeOnly: true; capability: "read" | "draft" | "admin" }>;
}

const invalid = Object.freeze({ status: 400, code: "INVALID_REQUEST" } as const);
const forbidden = Object.freeze({ status: 403, code: "FORBIDDEN" } as const);
const notFound = Object.freeze({ status: 404, code: "NOT_FOUND" } as const);
const unavailable = Object.freeze({ status: 503, code: "UNAVAILABLE" } as const);
const noBody = Object.freeze({ schemaRef: null, maxBytes: 0 } as const);

function descriptor(
	operationId: NativeSchedulingApiRouteDescriptor["operationId"],
	method: NativeSchedulingApiRouteDescriptor["method"],
	path: NativeSchedulingApiRouteDescriptor["path"],
	schemaRef: NativeSchedulingApiRouteDescriptor["response"]["schemaRef"],
	capability: NativeSchedulingApiRouteDescriptor["security"]["capability"],
): NativeSchedulingApiRouteDescriptor {
	return Object.freeze({
		operationId,
		method,
		path,
		request: noBody,
		response: Object.freeze({
			schemaRef,
			maxBytes:
				schemaRef === "draftyak.native.ScheduledSendPage"
					? SCHEDULED_PAGE_MAX_BYTES
					: SCHEDULING_MAX_BYTES,
		}),
		errors: Object.freeze(
			schemaRef === "draftyak.native.OutboxCancelResult"
				? [invalid, forbidden, notFound, unavailable]
				: [invalid, forbidden, unavailable],
		),
		security: Object.freeze({ nativeOnly: true, capability }),
	});
}

/** No route here asks for a PIN: none of them can approve, schedule or send. */
export const NATIVE_SCHEDULING_API_ROUTE_DESCRIPTORS: readonly NativeSchedulingApiRouteDescriptor[] =
	Object.freeze([
		descriptor(
			"getSchedulingNotice",
			"GET",
			SCHEDULING_NOTICE_PATH,
			"draftyak.native.SchedulingNotice",
			"read",
		),
		descriptor(
			"acknowledgeSchedulingNotice",
			"PUT",
			SCHEDULING_NOTICE_PATH,
			"draftyak.native.SchedulingNotice",
			"admin",
		),
		descriptor(
			"pageScheduledSends",
			"GET",
			SCHEDULED_SENDS_PATH,
			"draftyak.native.ScheduledSendPage",
			"read",
		),
		descriptor(
			"cancelOutboxItem",
			"POST",
			OUTBOX_CANCEL_PATH,
			"draftyak.native.OutboxCancelResult",
			"draft",
		),
	]);

const encoder = new TextEncoder();
function errorResponse({
	status,
	code,
}: NativeSchedulingApiRouteDescriptor["errors"][number]): NativeApiResponse {
	return Object.freeze({ status, body: encoder.encode(`{"code":"${code}"}`) });
}
function response(
	value: SchedulingNotice | ScheduledSendPage | OutboxCancelResult,
	maxBytes = SCHEDULING_MAX_BYTES,
): NativeApiResponse {
	const body = encoder.encode(canonicalize(value));
	return body.byteLength > maxBytes
		? errorResponse(unavailable)
		: Object.freeze({ status: 200, body });
}

/** Saved schedules, withdrawal and the one-time notice, on the caller's own session. */
export function createNativeSchedulingApiRoutes(
	session: HubSession,
	sources?: NativeSchedulingSources,
): NativeSchedulingApiRoutes {
	const notice = createSchedulingNotice(session);
	const outbox = sources === undefined ? undefined : createSchedulingOutbox(session, sources);
	function route(peer: NativeDevicePeer, method: string, path: string): NativeApiResponse {
		if (path === SCHEDULING_NOTICE_PATH) {
			if (method === "GET") return response(notice.get(peer));
			if (method === "PUT") return response(notice.acknowledge(peer));
			return errorResponse(invalid);
		}
		const cursor = path.startsWith(CURSOR) ? path.slice(CURSOR.length) : undefined;
		if (method === "GET" && (path === SCHEDULED_SENDS_PATH || cursor !== undefined)) {
			if (cursor !== undefined && !Ulid.safeParse(cursor).success) return errorResponse(invalid);
			return outbox === undefined
				? errorResponse(unavailable)
				: response(outbox.page(peer, cursor ?? null), SCHEDULED_PAGE_MAX_BYTES);
		}
		const outboxId = method === "POST" ? cancelledOutboxId(path) : undefined;
		if (outboxId === undefined || !Ulid.safeParse(outboxId).success) return errorResponse(invalid);
		if (outbox === undefined) return errorResponse(unavailable);
		const result = outbox.cancel(peer, outboxId);
		return result === undefined ? errorResponse(notFound) : response(result);
	}
	return Object.freeze({
		dispatch(
			peer: NativeDevicePeer,
			method: string,
			path: string,
			body: Uint8Array | undefined,
		): NativeApiResponse | undefined {
			if (typeof method !== "string" || typeof path !== "string") return errorResponse(invalid);
			if (!path.startsWith(SCHEDULING_BASE)) return undefined;
			if (body !== undefined || path.length > MAX_PATH) return errorResponse(invalid);
			try {
				return route(peer, method, path);
			} catch (error) {
				return errorResponse(deviceApiError(error) === "FORBIDDEN" ? forbidden : unavailable);
			}
		},
	});
}
