import { INBOX_RESPONSE_BYTES, PageCursor } from "@draftyak/protocol/inbox-api";
import { canonicalize } from "@draftyak/protocol/jcs";
import { Ulid } from "@draftyak/protocol/scalars";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import type { HubSession } from "../lifecycle/session.ts";
import { createNativeMailReads, MailReadError } from "./mail.ts";
import {
	CONVERSATION_MESSAGES_PATH,
	CONVERSATIONS_PATH,
	isMailPath,
	MESSAGE_BODY_PATH,
} from "./mail-paths.ts";
import type { NativeApiErrorCode, NativeApiResponse } from "./router.ts";

export interface NativeMailApiRoutes {
	dispatch(
		peer: NativeDevicePeer,
		method: string,
		path: string,
		body: Uint8Array | undefined,
	): NativeApiResponse | undefined;
}

export interface NativeMailApiRouteDescriptor {
	readonly operationId: "pageConversations" | "pageMessages" | "getMessageBody";
	readonly method: "GET";
	readonly path:
		| typeof CONVERSATIONS_PATH
		| typeof CONVERSATION_MESSAGES_PATH
		| typeof MESSAGE_BODY_PATH;
	readonly request: Readonly<{ schemaRef: null; maxBytes: 0 }>;
	readonly response: Readonly<{
		schemaRef:
			| "draftyak.inbox-api.ConversationPage"
			| "draftyak.inbox-api.MessagePage"
			| "draftyak.inbox-api.MessageBody";
		maxBytes: number;
	}>;
	readonly errors: ReadonlyArray<
		Readonly<{ status: 400 | 403 | 404 | 503; code: NativeApiErrorCode }>
	>;
	readonly security: Readonly<{ nativeOnly: true; capability: "read" }>;
}

// Longer than any of the three requests can be, so nothing else is matched against them.
const MAX_PATH = 128;
const CONVERSATIONS =
	/^\/api\/v1\/conversations\?accountId=([0-9A-Z]{26})(?:&before=([0-9A-Z.]{1,43}))?$/;
const MESSAGES =
	/^\/api\/v1\/conversations\/([0-9A-Z]{26})\/messages(?:\?before=([0-9A-Z.]{1,43}))?$/;
const BODY = /^\/api\/v1\/messages\/([0-9A-Z]{26})\/body$/;
const encoder = new TextEncoder();
const statuses = Object.freeze({
	INVALID_REQUEST: 400,
	FORBIDDEN: 403,
	NOT_FOUND: 404,
	UNAVAILABLE: 503,
} as const);

const errors = Object.freeze([
	Object.freeze({ status: 400, code: "INVALID_REQUEST" } as const),
	Object.freeze({ status: 403, code: "FORBIDDEN" } as const),
	Object.freeze({ status: 404, code: "NOT_FOUND" } as const),
	Object.freeze({ status: 503, code: "UNAVAILABLE" } as const),
]);

function descriptor(
	operationId: NativeMailApiRouteDescriptor["operationId"],
	path: NativeMailApiRouteDescriptor["path"],
	schemaRef: NativeMailApiRouteDescriptor["response"]["schemaRef"],
): NativeMailApiRouteDescriptor {
	return Object.freeze({
		operationId,
		method: "GET",
		path,
		request: Object.freeze({ schemaRef: null, maxBytes: 0 }),
		response: Object.freeze({ schemaRef, maxBytes: INBOX_RESPONSE_BYTES }),
		errors,
		security: Object.freeze({ nativeOnly: true, capability: "read" }),
	});
}
export const NATIVE_MAIL_API_ROUTE_DESCRIPTORS: readonly NativeMailApiRouteDescriptor[] =
	Object.freeze([
		descriptor("pageConversations", CONVERSATIONS_PATH, "draftyak.inbox-api.ConversationPage"),
		descriptor("pageMessages", CONVERSATION_MESSAGES_PATH, "draftyak.inbox-api.MessagePage"),
		descriptor("getMessageBody", MESSAGE_BODY_PATH, "draftyak.inbox-api.MessageBody"),
	]);

function errorResponse(code: NativeApiErrorCode): NativeApiResponse {
	return Object.freeze({ status: statuses[code], body: encoder.encode(`{"code":"${code}"}`) });
}

function response(value: object | undefined): NativeApiResponse {
	if (value === undefined) return errorResponse("NOT_FOUND");
	const body = encoder.encode(canonicalize(value));
	return body.byteLength > INBOX_RESPONSE_BYTES
		? errorResponse("UNAVAILABLE")
		: Object.freeze({ status: 200, body });
}

/** Mail reads for the paired owner device; they share the router's original Session. */
export function createNativeMailApiRoutes(session: HubSession): NativeMailApiRoutes {
	const reads = createNativeMailReads(session);
	return Object.freeze({
		dispatch(
			peer: NativeDevicePeer,
			method: string,
			path: string,
			body: Uint8Array | undefined,
		): NativeApiResponse | undefined {
			if (typeof method !== "string" || typeof path !== "string")
				return errorResponse("INVALID_REQUEST");
			if (!isMailPath(path)) return undefined;
			if (method !== "GET" || body !== undefined || path.length > MAX_PATH)
				return errorResponse("INVALID_REQUEST");
			const page = CONVERSATIONS.exec(path) ?? MESSAGES.exec(path);
			const [, id, before] = page ?? BODY.exec(path) ?? [];
			if (
				!Ulid.safeParse(id).success ||
				(before !== undefined && !PageCursor.safeParse(before).success)
			)
				return errorResponse("INVALID_REQUEST");
			const requested = id as string;
			try {
				if (page === null) return response(reads.getMessageBody(peer, requested));
				if (path.startsWith(`${CONVERSATIONS_PATH}?`))
					return response(reads.pageConversations(peer, requested, before ?? null));
				return response(reads.pageMessages(peer, requested, before ?? null));
			} catch (error) {
				return errorResponse(error instanceof MailReadError ? error.code : "UNAVAILABLE");
			}
		},
	});
}
