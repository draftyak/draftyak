import type { DeviceStatus, EventFrame, EventsRequest } from "@draftyak/protocol/device-api";
import type { SchedulingStatus } from "@draftyak/protocol/hub-runtime";
import {
	DRAFT_COMMAND_BYTES,
	DRAFT_REQUEST_BYTES,
	DRAFT_RESPONSE_BYTES,
	INBOX_RESPONSE_BYTES,
	PageCursor,
} from "@draftyak/protocol/inbox-api";
import { parseStrict } from "@draftyak/protocol/jcs";
import { Ulid } from "@draftyak/protocol/scalars";
import type * as z from "zod";
import {
	AccountPage,
	answersStart,
	GmailFlowStart,
	GmailFlowStatus,
	MailboxPage,
} from "../gmail-connection/gmail-records.ts";
import type { SpaPlatform } from "../platform/spa-platform.ts";
import type {
	DesktopBridge,
	DesktopCall,
	DesktopOperation,
	DesktopReply,
	DesktopReview,
} from "./desktop-bridge.ts";
import {
	AuditPage,
	DesktopReviewRequest,
	DevicePage,
	DeviceStatusReply,
	EventCursor,
	EventFrameReply,
	PluginList,
	RevisionNumber,
	SchedulingReply,
} from "./desktop-records.ts";

/** The typed client's base. It names no real host, and no request takes it past this adapter. */
export const DESKTOP_API_ORIGIN = "https://hub.invalid";

export type DesktopErrorCode =
	| "INVALID_REQUEST"
	| "FORBIDDEN"
	| "NOT_FOUND"
	| "INVALID_RESPONSE"
	/** The hub answered that it cannot do this now, as a locked hub does. */
	| "UNAVAILABLE"
	/** No answer came back from the hub at all. */
	| "UNREACHABLE";

export class DesktopPlatformError extends Error {
	readonly code: DesktopErrorCode;

	constructor(code: DesktopErrorCode) {
		super("Desktop request failed");
		this.name = "DesktopPlatformError";
		this.code = code;
	}
}

export type DesktopReviewResult = "opened" | "FORBIDDEN" | "NOT_PROVIDED" | "STALE" | "UNAVAILABLE";

/** Reads for the desktop screens. Every answer is checked DATA about the hub, never authority. */
export interface DesktopHub {
	status(signal: AbortSignal): Promise<DeviceStatus>;
	scheduling(signal: AbortSignal): Promise<SchedulingStatus>;
	pageDevices(afterId: string | null, signal: AbortSignal): Promise<DevicePage>;
	listPlugins(signal: AbortSignal): Promise<PluginList>;
	pageAudit(beforeId: string | null, signal: AbortSignal): Promise<AuditPage>;
	pageAccounts(afterId: string | null, signal: AbortSignal): Promise<AccountPage>;
	pageMailboxes(afterId: string | null, signal: AbortSignal): Promise<MailboxPage>;
	/** This device's newest sign-in, also once it ended; null when it has none. */
	gmailFlow(signal: AbortSignal): Promise<GmailFlowStatus | null>;
	startGmailFlow(start: GmailFlowStart, signal: AbortSignal): Promise<GmailFlowStatus>;
	cancelGmailFlow(flowId: string, signal: AbortSignal): Promise<GmailFlowStatus>;
	openReview(review: DesktopReview, signal: AbortSignal): Promise<DesktopReviewResult>;
}

export interface DesktopPlatform extends SpaPlatform, DesktopHub {}

type Target = Omit<DesktopCall, "body">;
interface OwnedReply extends DesktopReply {
	readonly body: Uint8Array<ArrayBuffer>;
}

const REPLY_BYTES: Readonly<Record<DesktopOperation, number>> = Object.freeze({
	status: 1024,
	scheduling: 4096,
	pageDevices: 65_536,
	listPlugins: 65_536,
	pageAudit: 262_144,
	getOwnerSettings: 4096,
	putOwnerSettings: 4096,
	pageConversations: INBOX_RESPONSE_BYTES,
	pageMessages: INBOX_RESPONSE_BYTES,
	getMessageBody: INBOX_RESPONSE_BYTES,
	searchMail: INBOX_RESPONSE_BYTES,
	pageAccounts: 1_048_576,
	pageMailboxes: 16_384,
	getAccount: 1_048_576,
	getSchedulingNotice: 4096,
	acknowledgeSchedulingNotice: 4096,
	pageScheduledSends: 262_144,
	cancelOutboxItem: 4096,
	listConversationDrafts: DRAFT_RESPONSE_BYTES,
	getCurrentDraft: DRAFT_RESPONSE_BYTES,
	pageDraftRevisions: DRAFT_RESPONSE_BYTES,
	saveDraftRevision: DRAFT_RESPONSE_BYTES,
	startReplyDraft: DRAFT_RESPONSE_BYTES,
	discardDraft: DRAFT_RESPONSE_BYTES,
	requestDraftSend: DRAFT_RESPONSE_BYTES,
	pageOutboxItems: INBOX_RESPONSE_BYTES,
	getOutboxItem: INBOX_RESPONSE_BYTES,
	startGmailFlow: 4096,
	getGmailFlow: 4096,
	cancelGmailFlow: 4096,
});
/** The only requests with a body, and how large each may be. */
const REQUEST_BYTES: ReadonlyMap<DesktopOperation, number> = new Map([
	["putOwnerSettings", 4096],
	["searchMail", 4096],
	["saveDraftRevision", DRAFT_REQUEST_BYTES],
	["startReplyDraft", DRAFT_COMMAND_BYTES],
	["discardDraft", DRAFT_COMMAND_BYTES],
	["requestDraftSend", 1024],
]);
/** The typed client's requests by name: the fixed ones, then those with an id and maybe a cursor. */
const REQUESTS: ReadonlyMap<string, DesktopOperation> = new Map([
	["GET /api/v1/settings", "getOwnerSettings"],
	["PUT /api/v1/settings", "putOwnerSettings"],
	["GET /api/v1/accounts", "pageAccounts"],
	["POST /api/v1/search", "searchMail"],
	["GET /api/v1/scheduling/notice", "getSchedulingNotice"],
	["PUT /api/v1/scheduling/notice", "acknowledgeSchedulingNotice"],
	["GET /api/v1/scheduling/outbox", "pageScheduledSends"],
]);
const ID_REQUESTS: ReadonlyMap<RegExp, DesktopOperation> = new Map([
	[/^GET \/api\/v1\/conversations\?accountId=([^&]+)(?:&before=(.+))?$/, "pageConversations"],
	[/^GET \/api\/v1\/conversations\/([^/]+)\/messages(?:\?before=(.+))?$/, "pageMessages"],
	[/^GET \/api\/v1\/messages\/(.+)\/body$/, "getMessageBody"],
	[/^GET \/api\/v1\/accounts\/(.+)$/, "getAccount"],
	[/^GET \/api\/v1\/accounts\?afterId=(.+)$/, "pageAccounts"],
	[/^GET \/api\/v1\/scheduling\/outbox\?afterId=(.+)$/, "pageScheduledSends"],
	[/^POST \/api\/v1\/scheduling\/outbox\/(.+)\/cancel$/, "cancelOutboxItem"],
	[/^GET \/api\/v1\/drafts\?conversationId=(.+)$/, "listConversationDrafts"],
	[/^GET \/api\/v1\/drafts\/([^/]+)$/, "getCurrentDraft"],
	[/^GET \/api\/v1\/drafts\/([^/]+)\/revisions(?:\?afterRev=(.+))?$/, "pageDraftRevisions"],
	[/^POST \/api\/v1\/drafts\/(.+)\/revisions$/, "saveDraftRevision"],
	[/^POST \/api\/v1\/messages\/(.+)\/drafts$/, "startReplyDraft"],
	[/^POST \/api\/v1\/drafts\/(.+)\/discard$/, "discardDraft"],
	[/^POST \/api\/v1\/drafts\/(.+)\/send-requests$/, "requestDraftSend"],
	[/^GET \/api\/v1\/outbox\?accountId=([^&]+)(?:&before=(.+))?$/, "pageOutboxItems"],
	[/^GET \/api\/v1\/outbox\/(.+)$/, "getOutboxItem"],
]);
/** What names the place where a further page of each list starts. */
const POSITIONS: ReadonlyMap<DesktopOperation, z.ZodType<string>> = new Map([
	["pageConversations", PageCursor],
	["pageMessages", PageCursor],
	["pageDraftRevisions", RevisionNumber],
	["pageOutboxItems", Ulid],
]);
const FRAME_LENGTH = 65_536;
const FAILURES: ReadonlyMap<number, DesktopErrorCode> = new Map([
	[400, "INVALID_REQUEST"],
	[403, "FORBIDDEN"],
	[404, "NOT_FOUND"],
	[503, "UNAVAILABLE"],
]);
const REVIEW_RESULTS: ReadonlyMap<unknown, DesktopReviewResult> = new Map([
	["opened", "opened"],
	// The request itself was checked here, so what the hub refuses is its kind.
	["INVALID_REQUEST", "NOT_PROVIDED"],
	["FORBIDDEN", "FORBIDDEN"],
	["POLICY_DENIED", "FORBIDDEN"],
	["NOT_FOUND", "STALE"],
	["STALE", "STALE"],
]);

function refuse(code: DesktopErrorCode): never {
	throw new DesktopPlatformError(code);
}

function ownReply(reply: DesktopReply, operation: DesktopOperation): OwnedReply {
	try {
		const { status, body } = reply;
		if (
			Number.isInteger(status) &&
			status >= 200 &&
			status <= 599 &&
			ArrayBuffer.isView(body) &&
			body.byteLength > 0 &&
			body.byteLength <= REPLY_BYTES[operation]
		)
			return {
				status,
				body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength).slice(),
			};
	} catch {
		// An unreadable reply is an invalid one.
	}
	return refuse("INVALID_RESPONSE");
}

/** The operation a request stands for. Any other method, origin, path or query is refused. */
function targetOf(request: Request): Target {
	const url = new URL(request.url);
	const line = `${request.method} ${url.pathname}${url.search}${url.hash}`;
	if (url.origin === DESKTOP_API_ORIGIN) {
		const fixed = REQUESTS.get(line);
		if (fixed !== undefined) return { operation: fixed, id: null, before: null };
		for (const [form, operation] of ID_REQUESTS) {
			const [, id, before = null] = form.exec(line) ?? [];
			if (
				id !== undefined &&
				Ulid.safeParse(id).success &&
				(before === null || POSITIONS.get(operation)?.safeParse(before).success)
			)
				return { operation, id, before };
		}
	}
	return refuse("INVALID_REQUEST");
}

function checked<Value>(schema: z.ZodType<Value>, { status, body }: OwnedReply): Value {
	let value: unknown;
	try {
		value = parseStrict(body);
	} catch {
		return refuse("INVALID_RESPONSE");
	}
	if (status !== 200) {
		const code = FAILURES.get(status);
		const named = JSON.stringify(value) === JSON.stringify({ code });
		return refuse(code !== undefined && named ? code : "INVALID_RESPONSE");
	}
	const parsed = schema.safeParse(value);
	return parsed.success ? parsed.data : refuse("INVALID_RESPONSE");
}

/**
 * The one desktop transport: named operations and ids go out, checked data comes back. No address,
 * header, statement or secret passes through it in either direction.
 */
export function createDesktopPlatform(bridge: DesktopBridge): DesktopPlatform {
	const live = new Map<AbortController, Promise<void>>();
	let closing: Promise<void> | undefined;

	/** Runs one native call, which also ends with the platform. */
	async function own<Result>(
		signal: AbortSignal,
		action: (active: AbortSignal) => Promise<Result>,
	): Promise<Result> {
		if (closing !== undefined || signal.aborted) return refuse("UNAVAILABLE");
		const controller = new AbortController();
		const settled = Promise.withResolvers<void>();
		const abort = (): void => controller.abort();
		live.set(controller, settled.promise);
		signal.addEventListener("abort", abort, { once: true });
		try {
			return await action(controller.signal);
		} catch (error) {
			return refuse(error instanceof DesktopPlatformError ? error.code : "UNAVAILABLE");
		} finally {
			signal.removeEventListener("abort", abort);
			live.delete(controller);
			settled.resolve();
		}
	}

	async function invoke(
		{ operation, id, before }: Target,
		body: Uint8Array | null,
		active: AbortSignal,
	): Promise<OwnedReply> {
		let reply: DesktopReply;
		try {
			reply = await bridge.request(Object.freeze({ operation, id, before, body }), active);
		} catch {
			return refuse(active.aborted ? "UNAVAILABLE" : "UNREACHABLE");
		}
		return active.aborted ? refuse("UNAVAILABLE") : ownReply(reply, operation);
	}

	function read<Value>(
		operation: DesktopOperation,
		id: string | null,
		schema: z.ZodType<Value>,
		signal: AbortSignal,
	): Promise<Value> {
		return own(signal, async (active) => {
			if (id !== null && !Ulid.safeParse(id).success) return refuse("INVALID_REQUEST");
			return checked(schema, await invoke({ operation, id, before: null }, null, active));
		});
	}

	return Object.freeze({
		status: (signal: AbortSignal) => read("status", null, DeviceStatusReply, signal),
		scheduling: (signal: AbortSignal) => read("scheduling", null, SchedulingReply, signal),
		pageDevices: (afterId: string | null, signal: AbortSignal) =>
			read("pageDevices", afterId, DevicePage, signal),
		listPlugins: (signal: AbortSignal) => read("listPlugins", null, PluginList, signal),
		pageAudit: (beforeId: string | null, signal: AbortSignal) =>
			read("pageAudit", beforeId, AuditPage, signal),
		pageAccounts: (afterId: string | null, signal: AbortSignal) =>
			read("pageAccounts", afterId, AccountPage, signal),
		pageMailboxes: (afterId: string | null, signal: AbortSignal) =>
			read("pageMailboxes", afterId, MailboxPage, signal),
		gmailFlow: (signal: AbortSignal) =>
			read("getGmailFlow", null, GmailFlowStatus, signal).catch((error: unknown) => {
				if (error instanceof DesktopPlatformError && error.code === "NOT_FOUND") return null;
				throw error;
			}),
		startGmailFlow: (start: GmailFlowStart, signal: AbortSignal) =>
			own(signal, async (active) => {
				const request = GmailFlowStart.safeParse(start);
				if (!request.success) return refuse("INVALID_REQUEST");
				const body = new TextEncoder().encode(JSON.stringify(request.data));
				const reply = await invoke(
					{ operation: "startGmailFlow", id: null, before: null },
					body,
					active,
				);
				const flow = checked(GmailFlowStatus, reply);
				return answersStart(request.data, flow) ? flow : refuse("INVALID_RESPONSE");
			}),
		cancelGmailFlow: async (flowId: string, signal: AbortSignal) => {
			const flow = await read("cancelGmailFlow", flowId, GmailFlowStatus, signal);
			return flow.id === flowId ? flow : refuse("INVALID_RESPONSE");
		},
		openReview: (review: DesktopReview, signal: AbortSignal) =>
			own(signal, async (active) => {
				const request = DesktopReviewRequest.safeParse(review);
				if (!request.success) return refuse("INVALID_REQUEST");
				const result: unknown = await bridge.openReview(Object.freeze(request.data), active);
				return REVIEW_RESULTS.get(result) ?? "UNAVAILABLE";
			}),
		fetch: (request: Request) =>
			own(request.signal, async (active) => {
				const target = targetOf(request);
				const limit = REQUEST_BYTES.get(target.operation);
				let body: Uint8Array | null = null;
				if (limit !== undefined) {
					body = new Uint8Array(await request.arrayBuffer());
					if (body.byteLength === 0 || body.byteLength > limit) return refuse("INVALID_REQUEST");
				} else if (request.method !== "GET" && (await request.arrayBuffer()).byteLength > 0)
					return refuse("INVALID_REQUEST");
				// Reading the body takes a moment, in which the caller can give up.
				if (active.aborted) return refuse("UNAVAILABLE");
				const reply = await invoke(target, body, active);
				return new Response(reply.body, {
					status: reply.status,
					headers: { "content-type": "application/json" },
				});
			}),
		events: ({ after }: EventsRequest, signal: AbortSignal, receive: (frame: EventFrame) => void) =>
			own(signal, async (active) => {
				if (!EventCursor.safeParse(after).success) return refuse("INVALID_REQUEST");
				const stream = new AbortController();
				const stop = (): void => stream.abort();
				let open = false;
				let malformed = false;
				active.addEventListener("abort", stop, { once: true });
				await bridge.subscribe(after, stream.signal, (text) => {
					if (stream.signal.aborted) return;
					let frame: EventFrame | undefined;
					try {
						if (typeof text === "string" && text.length <= FRAME_LENGTH)
							frame = EventFrameReply.safeParse(parseStrict(text)).data;
					} catch {
						// A frame that does not parse ends the stream below.
					}
					if (frame === undefined || (!open && frame.type === "event")) {
						malformed = true;
						stop();
						return;
					}
					open = true;
					if (frame.type === "reset") stop();
					receive(frame);
				});
				if (malformed) return refuse("INVALID_RESPONSE");
			}),
		close(): Promise<void> {
			if (closing !== undefined) return closing;
			const finished = Promise.withResolvers<void>();
			closing = finished.promise;
			const joins = [...live.values()];
			for (const controller of [...live.keys()]) controller.abort();
			void Promise.all(joins)
				.then(() => bridge.close())
				.then(finished.resolve, () => finished.reject(new DesktopPlatformError("UNAVAILABLE")));
			return closing;
		},
	});
}
