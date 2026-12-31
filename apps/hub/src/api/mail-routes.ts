import { INBOX_RESPONSE_BYTES, PageCursor } from "@draftyak/protocol/inbox-api";
import { canonicalize, parseStrict } from "@draftyak/protocol/jcs";
import { Ulid } from "@draftyak/protocol/scalars";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { draftRecord } from "../drafts/revisions.ts";
import type { HubSession } from "../lifecycle/session.ts";
import { createNativeMailReads, MailReadError } from "./mail.ts";
import {
	CONVERSATION_MESSAGES_PATH,
	CONVERSATIONS_PATH,
	isMailPath,
	MAIL_SEARCH_PATH,
	MAIL_SEARCH_REQUEST_BYTES,
	MESSAGE_BODY_PATH,
} from "./mail-paths.ts";
import type { NativeApiErrorCode, NativeApiResponse } from "./router.ts";
import { captureRequestBytes } from "./settings.ts";

export interface NativeMailApiRoutes {
	dispatch(
		peer: NativeDevicePeer,
		method: string,
		path: string,
		body: Uint8Array | undefined,
	): NativeApiResponse | undefined;
}

export interface NativeMailApiRouteDescriptor {
	readonly operationId: "pageConversations" | "pageMessages" | "getMessageBody" | "searchMail";
	readonly method: "GET" | "POST";
	readonly path:
		| typeof CONVERSATIONS_PATH
		| typeof CONVERSATION_MESSAGES_PATH
		| typeof MESSAGE_BODY_PATH
		| typeof MAIL_SEARCH_PATH;
	readonly request: Readonly<{
		schemaRef: "draftyak.native.MailSearchRequest" | null;
		maxBytes: number;
	}>;
	readonly response: Readonly<{
		schemaRef:
			| "draftyak.inbox-api.ConversationPage"
			| "draftyak.inbox-api.MessagePage"
			| "draftyak.inbox-api.MessageBody"
			| "draftyak.native.MailSearchPage";
		maxBytes: number;
	}>;
	readonly errors: ReadonlyArray<
		Readonly<{ status: 400 | 403 | 404 | 503; code: NativeApiErrorCode }>
	>;
	readonly security: Readonly<{ nativeOnly: true; capability: "read" }>;
}

// Longer than any of these requests can be, so nothing else is matched against them.
const MAX_PATH = 128;
const CONVERSATIONS =
	/^\/api\/v1\/conversations\?accountId=([0-9A-Z]{26})(?:&before=([0-9A-Z.]{1,43}))?$/;
const MESSAGES =
	/^\/api\/v1\/conversations\/([0-9A-Z]{26})\/messages(?:\?before=([0-9A-Z.]{1,43}))?$/;
const BODY = /^\/api\/v1\/messages\/([0-9A-Z]{26})\/body$/;
/** The message whose text the path asks for, if it is such a path. */
export const requestedMessageBody = (path: string): string | undefined => BODY.exec(path)?.[1];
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
	request: NativeMailApiRouteDescriptor["request"] = { schemaRef: null, maxBytes: 0 },
): NativeMailApiRouteDescriptor {
	return Object.freeze({
		operationId,
		method: request.schemaRef === null ? "GET" : "POST",
		path,
		request: Object.freeze({ ...request }),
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
		// The query stands in the body: an address may end up in a log or a history.
		descriptor("searchMail", MAIL_SEARCH_PATH, "draftyak.native.MailSearchPage", {
			schemaRef: "draftyak.native.MailSearchRequest",
			maxBytes: MAIL_SEARCH_REQUEST_BYTES,
		}),
	]);

function errorResponse(code: NativeApiErrorCode): NativeApiResponse {
	return Object.freeze({ status: statuses[code], body: encoder.encode(`{"code":"${code}"}`) });
}

/** The answer for a stored message without its text, which its channel may still fetch. */
export const TEXT_MISSING: NativeApiResponse = errorResponse("NOT_FOUND");
/** What a device gets instead once nobody could fetch the text. */
export const TEXT_LATER: NativeApiResponse = errorResponse("UNAVAILABLE");

function response(value: object | null | undefined): NativeApiResponse {
	if (value === null) return TEXT_MISSING;
	if (value === undefined) return errorResponse("NOT_FOUND");
	const body = encoder.encode(canonicalize(value));
	return body.byteLength > INBOX_RESPONSE_BYTES
		? errorResponse("UNAVAILABLE")
		: Object.freeze({ status: 200, body });
}

/** Exactly these three members; what they hold is checked where the mail is read. */
function searchRequest(body: unknown): { accountId: string; query: string; before: string | null } {
	try {
		const parsed = parseStrict(captureRequestBytes(body, MAIL_SEARCH_REQUEST_BYTES));
		return draftRecord(parsed, ["accountId", "query", "before"]) as ReturnType<
			typeof searchRequest
		>;
	} catch {
		throw new MailReadError("INVALID_REQUEST");
	}
}

/** Mail reads for the paired owner device; they share the router's original Session. */
export function createNativeMailApiRoutes(session: HubSession): NativeMailApiRoutes {
	const reads = createNativeMailReads(session);
	function answered(read: () => object | null | undefined): NativeApiResponse {
		try {
			return response(read());
		} catch (error) {
			return errorResponse(error instanceof MailReadError ? error.code : "UNAVAILABLE");
		}
	}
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
			if (method === "POST" && path === MAIL_SEARCH_PATH)
				return answered(() => {
					const { accountId, query, before } = searchRequest(body);
					return reads.searchMail(peer, accountId, query, before);
				});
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
			return answered(() => {
				if (page === null) return reads.getMessageBody(peer, requested);
				return path.startsWith(`${CONVERSATIONS_PATH}?`)
					? reads.pageConversations(peer, requested, before ?? null)
					: reads.pageMessages(peer, requested, before ?? null);
			});
		},
	});
}
