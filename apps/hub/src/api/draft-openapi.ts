import {
	DRAFT_COMMAND_BYTES,
	DRAFT_REQUEST_BYTES,
	DRAFT_RESPONSE_BYTES,
	INBOX_RESPONSE_BYTES,
} from "@draftyak/protocol/inbox-api";
import { DRAFTS_PATH, OUTBOX_PATH, SEND_REQUEST_BYTES } from "./draft-paths.ts";
import { OUTBOX_GET_ROUTE_POLICY } from "./outbox-policy.ts";
import type { NativeApiErrorCode } from "./router.ts";

const DRAFTS = "draftyak.inbox-api.ConversationDrafts";
const CURRENT = "draftyak.draft-read.CurrentDraft";
const REVISIONS = "draftyak.inbox-api.DraftRevisionPage";
const SAVE = "draftyak.inbox-api.DraftSaveRequest";
const SAVED = "draftyak.inbox-api.DraftSaveResult";
const REPLY = "draftyak.inbox-api.ReplyDraftRequest";
const STARTED = "draftyak.inbox-api.ReplyDraftResult";
const DISCARD = "draftyak.inbox-api.DraftDiscardRequest";
const DISCARDED = "draftyak.inbox-api.DraftDiscardResult";
const SEND = "draftyak.inbox-api.DraftSendRequest";
const ASKED = "draftyak.inbox-api.DraftSendResult";
const OUTBOX = "draftyak.inbox-api.OutboxPage";
const ITEM = "draftyak.entities.OutboxItem";
export const DRAFT_API_SCHEMA_IDS: readonly string[] = Object.freeze([
	DRAFTS,
	CURRENT,
	REVISIONS,
	SAVE,
	SAVED,
	REPLY,
	STARTED,
	DISCARD,
	DISCARDED,
	SEND,
	ASKED,
	OUTBOX,
	ITEM,
]);

export interface NativeDraftApiRouteDescriptor {
	readonly operationId: string;
	readonly method: "GET" | "POST";
	readonly path: string;
	readonly request: Readonly<{ schemaRef: string | null; maxBytes: number }>;
	readonly response: Readonly<{ schemaRef: string; maxBytes: number }>;
	readonly errors: ReadonlyArray<
		Readonly<{ status: 400 | 403 | 404 | 503; code: NativeApiErrorCode }>
	>;
	readonly security: Readonly<{ nativeOnly: true; capability: "read" | "draft" }>;
}
export interface DraftApiParameter {
	readonly name:
		| "conversationId"
		| "messageId"
		| "draftId"
		| "afterRev"
		| "accountId"
		| "before"
		| "outboxId";
	readonly in: "path" | "query";
	readonly required: boolean;
}
export interface DescribedDraftRoute {
	readonly route: NativeDraftApiRouteDescriptor;
	readonly description: string;
	readonly parameters: readonly DraftApiParameter[];
}

const noBody = Object.freeze({ schemaRef: null, maxBytes: 0 });
const invalid = Object.freeze({ status: 400, code: "INVALID_REQUEST" } as const);
const forbidden = Object.freeze({ status: 403, code: "FORBIDDEN" } as const);
const notFound = Object.freeze({ status: 404, code: "NOT_FOUND" } as const);
const unavailable = Object.freeze({ status: 503, code: "UNAVAILABLE" } as const);
const point = Object.freeze([invalid, forbidden, notFound, unavailable]);
const draftId = Object.freeze({ name: "draftId", in: "path", required: true } as const);

function route(
	operationId: string,
	path: string,
	schemaRef: string,
	maxBytes: number,
	more: Partial<NativeDraftApiRouteDescriptor> = {},
): NativeDraftApiRouteDescriptor {
	return Object.freeze({
		operationId,
		method: "GET",
		path,
		request: noBody,
		response: Object.freeze({ schemaRef, maxBytes }),
		errors: point,
		security: Object.freeze({ nativeOnly: true, capability: "read" } as const),
		...more,
	});
}

/** What makes a route a change: the draft right and a request of its own. */
const change = (schemaRef: string, maxBytes: number): Partial<NativeDraftApiRouteDescriptor> => ({
	method: "POST",
	request: Object.freeze({ schemaRef, maxBytes }),
	security: Object.freeze({ nativeOnly: true, capability: "draft" } as const),
});

/** The draft and outbox operations. The document refuses a route that differs from its entry. */
export const DRAFT_API_ROUTES: readonly DescribedDraftRoute[] = Object.freeze([
	{
		route: route("listConversationDrafts", DRAFTS_PATH, DRAFTS, DRAFT_RESPONSE_BYTES, {
			errors: Object.freeze([invalid, forbidden, unavailable]),
		}),
		description: "Drafts of a conversation",
		parameters: [{ name: "conversationId", in: "query", required: true }],
	},
	{
		route: route("getCurrentDraft", `${DRAFTS_PATH}/{draftId}`, CURRENT, DRAFT_RESPONSE_BYTES),
		description: "Draft with its current revision",
		parameters: [draftId],
	},
	{
		route: route(
			"pageDraftRevisions",
			`${DRAFTS_PATH}/{draftId}/revisions`,
			REVISIONS,
			DRAFT_RESPONSE_BYTES,
		),
		description: "Draft revisions",
		parameters: [draftId, { name: "afterRev", in: "query", required: false }],
	},
	{
		route: route(
			"saveDraftRevision",
			`${DRAFTS_PATH}/{draftId}/revisions`,
			SAVED,
			DRAFT_RESPONSE_BYTES,
			change(SAVE, DRAFT_REQUEST_BYTES),
		),
		description: "Outcome of the save and the draft as the hub holds it now",
		parameters: [draftId],
	},
	{
		route: route(
			"startReplyDraft",
			"/api/v1/messages/{messageId}/drafts",
			STARTED,
			DRAFT_RESPONSE_BYTES,
			change(REPLY, DRAFT_COMMAND_BYTES),
		),
		description: "The new or already open reply to a message, or why there is none",
		parameters: [{ name: "messageId", in: "path", required: true }],
	},
	{
		route: route(
			"discardDraft",
			`${DRAFTS_PATH}/{draftId}/discard`,
			DISCARDED,
			DRAFT_RESPONSE_BYTES,
			change(DISCARD, DRAFT_COMMAND_BYTES),
		),
		description: "Outcome of the discard and the draft as the hub holds it now",
		parameters: [draftId],
	},
	{
		route: route(
			"requestDraftSend",
			`${DRAFTS_PATH}/{draftId}/send-requests`,
			ASKED,
			DRAFT_RESPONSE_BYTES,
			change(SEND, SEND_REQUEST_BYTES),
		),
		description: "Send proposal that waits for approval, or why there is none",
		parameters: [draftId],
	},
	{
		route: route("pageOutboxItems", OUTBOX_PATH, OUTBOX, INBOX_RESPONSE_BYTES),
		description: "Send proposals of an account",
		parameters: [
			{ name: "accountId", in: "query", required: true },
			{ name: "before", in: "query", required: false },
		],
	},
	{
		route: OUTBOX_GET_ROUTE_POLICY,
		description: "Send proposal",
		parameters: [{ name: "outboxId", in: "path", required: true }],
	},
]);
export const NATIVE_DRAFT_API_ROUTE_DESCRIPTORS: readonly NativeDraftApiRouteDescriptor[] =
	Object.freeze(DRAFT_API_ROUTES.map((described) => described.route));
