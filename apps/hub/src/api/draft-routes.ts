import type { DraftContent } from "@draftyak/protocol/entities/draft";
import {
	DRAFT_COMMAND_BYTES,
	DRAFT_REQUEST_BYTES,
	DRAFT_RESPONSE_BYTES,
	DraftDiscardRequest,
	type DraftSaveRequest,
	DraftSendRequest,
	ReplyDraftRequest,
} from "@draftyak/protocol/inbox-api";
import { canonicalize, parseStrict } from "@draftyak/protocol/jcs";
import { Ulid } from "@draftyak/protocol/scalars";
import { deviceApiError } from "../authz/errors.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { normalizeDraftContent } from "../drafts/normalize.ts";
import { draftRecord } from "../drafts/revisions.ts";
import type { HubSession } from "../lifecycle/session.ts";
import type { NativeOutboxFooterPolicy } from "./device/outbox-context.ts";
import { DRAFTS_PATH, isReplyDraftPath, SEND_REQUEST_BYTES } from "./draft-paths.ts";
import { createNativeDrafts } from "./drafts.ts";
import { outboxErrorResponse as errorResponse } from "./outbox-policy.ts";
import type { NativeApiResponse } from "./router.ts";
import { createNativeSendRequests } from "./send-requests.ts";
import { captureRequestBytes } from "./settings.ts";

export interface NativeDraftApiRoutes {
	dispatch(
		peer: NativeDevicePeer,
		method: string,
		path: string,
		body: Uint8Array | undefined,
	): NativeApiResponse | undefined;
}

const TARGET =
	/^(?:\?conversationId=([^&]{26})|\/([^/?]{26})(?:(\/revisions)(?:\?afterRev=(0|[1-9][0-9]{0,14}))?|(\/discard)|(\/send-requests))?)$/;
const REPLY = /^\/api\/v1\/messages\/([^/?]{26})\/drafts$/;
const encoder = new TextEncoder();
const isId = (value: string | undefined): value is string => Ulid.safeParse(value).success;

function response(value: object | string | undefined): NativeApiResponse {
	if (value === undefined) return errorResponse("NOT_FOUND");
	if (typeof value === "string") return errorResponse(value);
	const body = encoder.encode(canonicalize(value));
	return body.byteLength > DRAFT_RESPONSE_BYTES
		? errorResponse("UNAVAILABLE")
		: Object.freeze({ status: 200, body });
}

/** Some mail and chat programs end a text at a NUL, so the owner would send less than they see. */
const holdsNul = (content: DraftContent): boolean =>
	content.body.includes("\0") || (content.channel === "email" && content.subject.includes("\0"));

/** The hub normalizes the content here; what it can't store is refused before any read. */
function saveRequest(body: unknown): DraftSaveRequest | undefined {
	try {
		const parsed = parseStrict(captureRequestBytes(body, DRAFT_REQUEST_BYTES));
		const { expectedRev, content } = draftRecord(parsed, ["expectedRev", "content"]);
		if (typeof expectedRev !== "number" || !Number.isSafeInteger(expectedRev) || expectedRev < 1)
			return undefined;
		const normalized = normalizeDraftContent(content);
		return holdsNul(normalized) ? undefined : { expectedRev, content: normalized };
	} catch {
		return undefined;
	}
}

/** What the contract doesn't describe is refused before any read. */
function command<T>(
	schema: { parse(value: unknown): T },
	body: unknown,
	run: (request: T) => object | undefined,
	maxBytes: number = DRAFT_COMMAND_BYTES,
): NativeApiResponse {
	let request: T;
	try {
		request = schema.parse(parseStrict(captureRequestBytes(body, maxBytes)));
	} catch {
		return errorResponse("INVALID_REQUEST");
	}
	return response(run(request));
}

/** The owner's drafts, on the caller's own session. No route here can approve or send. */
export function createNativeDraftApiRoutes(
	session: HubSession,
	footerPolicy?: NativeOutboxFooterPolicy,
): NativeDraftApiRoutes {
	const drafts = createNativeDrafts(session);
	const sends = createNativeSendRequests(session, footerPolicy);
	function reply(
		peer: NativeDevicePeer,
		method: string,
		path: string,
		body: Uint8Array | undefined,
	): NativeApiResponse {
		const [, messageId] = REPLY.exec(path) ?? [];
		return method === "POST" && isId(messageId)
			? command(ReplyDraftRequest, body, (request) => drafts.startReply(peer, messageId, request))
			: errorResponse("INVALID_REQUEST");
	}
	function route(
		peer: NativeDevicePeer,
		method: string,
		target: string,
		body: Uint8Array | undefined,
	): NativeApiResponse {
		const [, conversationId, draftId, revisions, afterRev, discard, sending] =
			TARGET.exec(target) ?? [];
		if (method === "POST" && isId(draftId) && discard !== undefined)
			return command(DraftDiscardRequest, body, (request) =>
				drafts.discard(peer, draftId, request),
			);
		// Only the revision number and the time: the hub knows everything else about the send.
		if (method === "POST" && isId(draftId) && sending !== undefined)
			return command(
				DraftSendRequest,
				body,
				(request) => sends.request(peer, draftId, request),
				SEND_REQUEST_BYTES,
			);
		if (method === "POST" && isId(draftId) && revisions !== undefined && afterRev === undefined) {
			const request = saveRequest(body);
			return request === undefined
				? errorResponse("INVALID_REQUEST")
				: response(drafts.save(peer, draftId, request));
		}
		if (method !== "GET" || body !== undefined || discard !== undefined || sending !== undefined)
			return errorResponse("INVALID_REQUEST");
		if (isId(conversationId)) return response(drafts.list(peer, conversationId));
		if (!isId(draftId)) return errorResponse("INVALID_REQUEST");
		return response(
			revisions === undefined
				? drafts.current(peer, draftId)
				: drafts.revisions(peer, draftId, Number(afterRev ?? 0)),
		);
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
			const isReply = isReplyDraftPath(path);
			if (!isReply && !path.startsWith(DRAFTS_PATH)) return undefined;
			const target = path.slice(DRAFTS_PATH.length);
			// Other complete path segments belong to the surrounding router.
			if (!isReply && /^[A-Za-z0-9_.~-]/.test(target)) return undefined;
			try {
				return isReply ? reply(peer, method, path, body) : route(peer, method, target, body);
			} catch (error) {
				return errorResponse(deviceApiError(error) === "FORBIDDEN" ? "FORBIDDEN" : "UNAVAILABLE");
			}
		},
	});
}
