import { CurrentDraft } from "@draftyak/protocol/draft-read";
import { Account } from "@draftyak/protocol/entities/account";
import { EmailConversation } from "@draftyak/protocol/entities/conversation";
import { OutboxItem, OutboxState, StateReason } from "@draftyak/protocol/entities/outbox";
import { OwnerSettings } from "@draftyak/protocol/entities/settings";
import {
	ConversationDrafts,
	ConversationPage,
	DRAFT_REQUEST_BYTES,
	DRAFT_RESPONSE_BYTES,
	DraftDiscardRequest,
	DraftDiscardResult,
	DraftRevisionPage,
	DraftSaveRequest,
	DraftSaveResult,
	DraftSendRequest,
	DraftSendResult,
	INBOX_PAGE_ITEMS,
	INBOX_RESPONSE_BYTES,
	MessageBody,
	MessagePage,
	OutboxPage,
	PageCursor,
	ReplyDraftRequest,
	ReplyDraftResult,
	type SendRefusal,
} from "@draftyak/protocol/inbox-api";
import { canonicalize } from "@draftyak/protocol/jcs";
import { Alias, Ulid, UtcMs } from "@draftyak/protocol/scalars";
import { IanaZone } from "@draftyak/protocol/tool-v1/kinds";
import createOpenApiClient, { type Client as OpenApiClient } from "openapi-fetch";
import type { components, paths } from "./generated.ts";
import { readApiJson } from "./read-json.ts";

export interface ApiTransport {
	/** The host owns authentication, route admission and response status/MIME framing. */
	fetch(request: Request): Promise<Response>;
}

export type ApiConversationPage = ConversationPage;
export type ApiMessagePage = MessagePage;
export type ApiMessageBody = MessageBody;
export type ApiMailSearchPage = components["schemas"]["draftyak.native.MailSearchPage"];
export type ApiMailSearchHit = ApiMailSearchPage["hits"][number];

export type ApiOwnerSettings = components["schemas"]["draftyak.entities.OwnerSettings"];
export type ApiAccountRecord = components["schemas"]["draftyak.native.AccountRecord"];
export type ApiAccountPage = components["schemas"]["draftyak.native.AccountPage"];
export type ApiSchedulingNotice = components["schemas"]["draftyak.native.SchedulingNotice"];
export type ApiScheduledSendPage = components["schemas"]["draftyak.native.ScheduledSendPage"];
export type ApiScheduledSend = ApiScheduledSendPage["sends"][number];
export type ApiOutboxCancelResult = components["schemas"]["draftyak.native.OutboxCancelResult"];
export type ApiConversationDrafts = components["schemas"]["draftyak.inbox-api.ConversationDrafts"];
export type ApiCurrentDraft = components["schemas"]["draftyak.draft-read.CurrentDraft"];
export type ApiDraftRevisionPage = components["schemas"]["draftyak.inbox-api.DraftRevisionPage"];
export type ApiDraftSaveResult = components["schemas"]["draftyak.inbox-api.DraftSaveResult"];
type ApiDraftSaveRequest = components["schemas"]["draftyak.inbox-api.DraftSaveRequest"];
export type ApiReplyDraftResult = components["schemas"]["draftyak.inbox-api.ReplyDraftResult"];
export type ApiDraftDiscardResult = components["schemas"]["draftyak.inbox-api.DraftDiscardResult"];
export type ApiDraftSendResult = components["schemas"]["draftyak.inbox-api.DraftSendResult"];
export type ApiOutboxPage = components["schemas"]["draftyak.inbox-api.OutboxPage"];
export type ApiOutboxItem = components["schemas"]["draftyak.entities.OutboxItem"];

export type ApiClientErrorCode =
	| "INVALID_REQUEST"
	| "FORBIDDEN"
	| "NOT_FOUND"
	| "UNAVAILABLE"
	| "CLIENT_INVALID_REQUEST"
	| "CLIENT_INVALID_RESPONSE"
	| "CLIENT_UNAVAILABLE"
	| "CLIENT_ABORTED";

export class ApiClientError extends Error {
	readonly code: ApiClientErrorCode;
	constructor(code: ApiClientErrorCode) {
		super("API request failed");
		this.name = "ApiClientError";
		this.code = code;
	}
}

export interface ApiCallOptions {
	readonly signal?: AbortSignal;
}

export interface ApiClientOptions {
	readonly transport: ApiTransport;
	readonly baseUrl: URL;
}

export interface ApiClient {
	/** Newest first. An older page starts at the nextBefore of the page before it. */
	pageConversations(
		accountId: string,
		before?: string | null,
		options?: ApiCallOptions,
	): Promise<ApiConversationPage>;
	/** Newest first, without the bodies. */
	pageMessages(
		conversationId: string,
		before?: string | null,
		options?: ApiCallOptions,
	): Promise<ApiMessagePage>;
	getMessageBody(messageId: string, options?: ApiCallOptions): Promise<ApiMessageBody>;
	/**
	 * The mail that has every word of the query, the newest first. An older page of the same query
	 * starts at the nextBefore of the page before it. The query is sent in the body alone.
	 */
	searchMail(
		accountId: string,
		query: string,
		before?: string | null,
		options?: ApiCallOptions,
	): Promise<ApiMailSearchPage>;
	getOwnerSettings(options?: ApiCallOptions): Promise<ApiOwnerSettings>;
	putOwnerSettings(value: unknown, options?: ApiCallOptions): Promise<ApiOwnerSettings>;
	getAccount(accountId: string, options?: ApiCallOptions): Promise<ApiAccountRecord>;
	pageAccounts(afterId?: string | null, options?: ApiCallOptions): Promise<ApiAccountPage>;
	getSchedulingNotice(options?: ApiCallOptions): Promise<ApiSchedulingNotice>;
	/** Records that the owner read the notice. The first time stays; no send is approved. */
	acknowledgeSchedulingNotice(options?: ApiCallOptions): Promise<ApiSchedulingNotice>;
	pageScheduledSends(
		afterId?: string | null,
		options?: ApiCallOptions,
	): Promise<ApiScheduledSendPage>;
	/** "unchanged" means that the item can no longer be cancelled; its state says why. */
	cancelOutboxItem(outboxId: string, options?: ApiCallOptions): Promise<ApiOutboxCancelResult>;
	listConversationDrafts(
		conversationId: string,
		options?: ApiCallOptions,
	): Promise<ApiConversationDrafts>;
	getCurrentDraft(draftId: string, options?: ApiCallOptions): Promise<ApiCurrentDraft>;
	/** The revisions after afterRev, or the first ones. */
	pageDraftRevisions(
		draftId: string,
		afterRev?: number | null,
		options?: ApiCallOptions,
	): Promise<ApiDraftRevisionPage>;
	/** Only "saved" changed anything; the answer always holds what the hub holds now. */
	saveDraftRevision(
		draftId: string,
		value: unknown,
		options?: ApiCallOptions,
	): Promise<ApiDraftSaveResult>;
	/** Starts a reply to a message, or answers with the open one that the message has already. */
	startReplyDraft(
		messageId: string,
		value: unknown,
		options?: ApiCallOptions,
	): Promise<ApiReplyDraftResult>;
	/** Only "discarded" changed anything; the answer always holds what the hub holds now. */
	discardDraft(
		draftId: string,
		value: unknown,
		options?: ApiCallOptions,
	): Promise<ApiDraftDiscardResult>;
	/** Asks for a send that waits for the owner's approval; repeating it gives the same item. */
	requestDraftSend(
		draftId: string,
		value: unknown,
		options?: ApiCallOptions,
	): Promise<ApiDraftSendResult>;
	/** The newest send proposals of an account, or the ones before an id. */
	pageOutboxItems(
		accountId: string,
		before?: string | null,
		options?: ApiCallOptions,
	): Promise<ApiOutboxPage>;
	getOutboxItem(outboxId: string, options?: ApiCallOptions): Promise<ApiOutboxItem>;
}

const SETTINGS_BYTES = 4096;
const SEARCH_REQUEST_BYTES = 4096;
const ACCOUNT_BYTES = 1_048_576;
const SCHEDULING_BYTES = 4096;
const SCHEDULED_SENDS_BYTES = 262_144;
const PROJECTED_BYTES = 8 * 1024 * 1024;
const encoder = new TextEncoder();
function intrinsicUrlHref(): PropertyDescriptor["get"] {
	let prototype: object | null = URL.prototype;
	while (prototype !== null) {
		const descriptor = Object.getOwnPropertyDescriptor(prototype, "href");
		if (descriptor !== undefined) return descriptor.get;
		prototype = Object.getPrototypeOf(prototype);
	}
	return undefined;
}
const urlHref = intrinsicUrlHref();
const responseStatus = Object.getOwnPropertyDescriptor(Response.prototype, "status")?.get;
const signalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get;

function fail(code: ApiClientErrorCode): never {
	throw new ApiClientError(code);
}

function aborted(signal: AbortSignal | undefined): boolean {
	try {
		return (
			signal !== undefined &&
			signalAborted !== undefined &&
			Reflect.apply(signalAborted, signal, []) === true
		);
	} catch {
		return false;
	}
}

function callSignal(options: ApiCallOptions | undefined): AbortSignal | undefined {
	try {
		if (options === undefined) return undefined;
		if (options === null || typeof options !== "object" || Array.isArray(options))
			return fail("CLIENT_INVALID_REQUEST");
		const signal: unknown = options.signal;
		if (signal === undefined) return undefined;
		if (signalAborted === undefined) return fail("CLIENT_INVALID_REQUEST");
		Reflect.apply(signalAborted, signal, []);
		return signal as AbortSignal;
	} catch {
		return fail("CLIENT_INVALID_REQUEST");
	}
}

function identifier(value: unknown, code: ApiClientErrorCode): string {
	try {
		return Ulid.parse(value);
	} catch {
		return fail(code);
	}
}

function settings(value: unknown, code: ApiClientErrorCode): ApiOwnerSettings {
	try {
		const parsed = OwnerSettings.parse(value);
		// The actual API also enforces the schema's complete zone newline exclusion.
		if (/[\r\n\u2028\u2029]/u.test(parsed.zone)) return fail(code);
		return parsed;
	} catch {
		return fail(code);
	}
}

function fields(value: unknown, expected: readonly string[]): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		return fail("CLIENT_INVALID_RESPONSE");
	const names = Reflect.ownKeys(value);
	if (
		names.length !== expected.length ||
		names.some((key) => typeof key !== "string" || !expected.includes(key))
	)
		return fail("CLIENT_INVALID_RESPONSE");
	const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
	for (const name of expected) {
		const descriptor = Object.getOwnPropertyDescriptor(value, name);
		if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor))
			return fail("CLIENT_INVALID_RESPONSE");
		result[name] = descriptor.value;
	}
	return result;
}

function cursor(value: unknown): string | null {
	if (value === null) return null;
	try {
		return PageCursor.parse(value);
	} catch {
		return fail("CLIENT_INVALID_REQUEST");
	}
}

interface Position {
	readonly id: string;
	/** Null for a conversation without messages: it has no cursor and is older than any other. */
	readonly at: number | null;
}

/** The answer's own shape already puts its rows in order, so its two ends say the rest. */
function continues(
	rows: readonly Position[],
	before: string | null,
	nextBefore: string | null,
): boolean {
	const first = rows[0];
	const last = rows.at(-1);
	if (nextBefore !== null && (last?.at == null || nextBefore !== `${last.at}.${last.id}`))
		return false;
	if (before === null || first === undefined || first.at === null) return true;
	const [at, id = ""] = before.split(".");
	return first.at < Number(at) || (first.at === Number(at) && first.id < id);
}

function conversationPage(
	value: unknown,
	accountId: string,
	before: string | null,
): ApiConversationPage {
	const page = ConversationPage.parse(value);
	const rows = page.conversations.map((row) => ({ id: row.id, at: row.lastMessageAt }));
	if (page.accountId !== accountId || !continues(rows, before, page.nextBefore))
		return fail("CLIENT_INVALID_RESPONSE");
	return page;
}

function messagePage(
	value: unknown,
	conversationId: string,
	before: string | null,
): ApiMessagePage {
	const page = MessagePage.parse(value);
	const rows = page.messages.map((row) => ({ id: row.id, at: row.sentAt }));
	if (page.conversationId !== conversationId || !continues(rows, before, page.nextBefore))
		return fail("CLIENT_INVALID_RESPONSE");
	return page;
}

/** A cursor of a search is one of a list, and then the seal of its query. */
const SEAL = /\.[0-9a-f]{32}$/;
function searchCursor(value: unknown, code: ApiClientErrorCode): string | null {
	if (value === null) return null;
	return typeof value === "string" &&
		SEAL.test(value) &&
		PageCursor.safeParse(value.replace(SEAL, "")).success
		? value
		: fail(code);
}

function instant(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: fail("CLIENT_INVALID_RESPONSE");
}

function searchPlace(value: unknown): ApiMailSearchHit["place"] {
	if (value === null) return null;
	const place = fields(value, ["field", "before", "match", "after", "untrusted"]);
	const text = (part: unknown): string =>
		typeof part === "string" && part.length <= 256 ? part : fail("CLIENT_INVALID_RESPONSE");
	const field = (["text", "people", "subject"] as const).find((name) => name === place.field);
	if (field === undefined || place.untrusted !== true) return fail("CLIENT_INVALID_RESPONSE");
	return {
		field,
		before: text(place.before),
		match: text(place.match),
		after: text(place.after),
		untrusted: true,
	};
}

function searchHit(value: unknown, accountId: string): ApiMailSearchHit {
	const hit = fields(value, ["messageId", "sentAt", "conversation", "place"]);
	const conversation = EmailConversation.parse(hit.conversation);
	const sentAt = instant(hit.sentAt);
	if (conversation.accountId !== accountId || (conversation.lastMessageAt ?? -1) < sentAt)
		return fail("CLIENT_INVALID_RESPONSE");
	return {
		messageId: identifier(hit.messageId, "CLIENT_INVALID_RESPONSE"),
		sentAt,
		conversation: conversation as ApiMailSearchHit["conversation"],
		place: searchPlace(hit.place),
	};
}

function searchPage(value: unknown, accountId: string, before: string | null): ApiMailSearchPage {
	const page = fields(value, ["accountId", "hits", "nextBefore", "oldestAt", "complete"]);
	const { complete } = page;
	if (
		page.accountId !== accountId ||
		typeof complete !== "boolean" ||
		!Array.isArray(page.hits) ||
		page.hits.length > INBOX_PAGE_ITEMS
	)
		return fail("CLIENT_INVALID_RESPONSE");
	const hits = page.hits.map((hit: unknown) => searchHit(hit, accountId));
	const nextBefore = searchCursor(page.nextBefore, "CLIENT_INVALID_RESPONSE");
	const rows = hits.map(({ messageId, sentAt }) => ({ id: messageId, at: sentAt }));
	const inOrder = rows.every((row, index) => {
		const newer = rows[index - 1];
		return newer === undefined || row.at < newer.at || (row.at === newer.at && row.id < newer.id);
	});
	const place = (cursor: string | null): string | null => cursor?.replace(SEAL, "") ?? null;
	if (!inOrder || !continues(rows, place(before), place(nextBefore)))
		return fail("CLIENT_INVALID_RESPONSE");
	const oldestAt = page.oldestAt === null ? null : instant(page.oldestAt);
	return { accountId, hits, nextBefore, oldestAt, complete };
}

function messageBody(value: unknown, messageId: string): ApiMessageBody {
	const body = MessageBody.parse(value);
	return body.messageId === messageId ? body : fail("CLIENT_INVALID_RESPONSE");
}

function accountRecord(value: unknown, requestedId?: string): ApiAccountRecord {
	try {
		const row = fields(value, ["account", "generation"]);
		if (
			typeof row.generation !== "number" ||
			!Number.isSafeInteger(row.generation) ||
			row.generation < 1
		)
			return fail("CLIENT_INVALID_RESPONSE");
		const account = Account.parse(row.account);
		if (requestedId !== undefined && account.id !== requestedId)
			return fail("CLIENT_INVALID_RESPONSE");
		// Canonical Account validation includes the status/deletion-deadline correlation.
		return { account, generation: row.generation } as ApiAccountRecord;
	} catch {
		return fail("CLIENT_INVALID_RESPONSE");
	}
}

function accountPage(value: unknown): ApiAccountPage {
	try {
		const page = fields(value, ["accounts", "nextId"]);
		if (!Array.isArray(page.accounts) || page.accounts.length > 100)
			return fail("CLIENT_INVALID_RESPONSE");
		const accounts = page.accounts.map((row: unknown) => accountRecord(row));
		const nextId = page.nextId === null ? null : identifier(page.nextId, "CLIENT_INVALID_RESPONSE");
		return { accounts, nextId };
	} catch {
		return fail("CLIENT_INVALID_RESPONSE");
	}
}

function schedulingNotice(value: unknown): ApiSchedulingNotice {
	const { acknowledgedAt } = fields(value, ["acknowledgedAt"]);
	return { acknowledgedAt: acknowledgedAt === null ? null : UtcMs.parse(acknowledgedAt) };
}

const LATENESS: readonly unknown[] = [900, 3600, 14_400, 86_400];
const HOLDS: readonly unknown[] = ["skew", "clock", "read", "account", "preflight", "data"];
const LOCAL_WALL_TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}[+-][0-9]{2}:[0-9]{2}$/;
// The hub replaces these; in a destination they could forge a line or reorder what is shown.
const MISLEADING = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u;

function scheduledSend(value: unknown): ApiScheduledSend {
	const send = fields(value, ["accountMode", "hold", "inConversation", "item", "summary"]);
	const item = OutboxItem.parse(send.item);
	const summary = fields(send.summary, [
		"accountId",
		"alias",
		"deliverBy",
		"destination",
		"destinationTruncated",
		"moreRecipients",
		"outboxId",
		"schedule",
	]);
	const { destination, moreRecipients } = summary;
	const schedule = fields(summary.schedule, [
		"holdIfNewInbound",
		"kind",
		"latenessSec",
		"localWallTime",
		"notBefore",
		"zone",
	]);
	// Both halves describe one frozen item, so they have to agree on its id, account and window.
	if (
		typeof send.inConversation !== "boolean" ||
		(send.accountMode !== "full" && send.accountMode !== "read_only") ||
		summary.outboxId !== item.id ||
		summary.accountId !== item.accountId ||
		schedule.kind !== "at" ||
		item.notBefore === null ||
		schedule.notBefore !== item.notBefore ||
		!LATENESS.includes(schedule.latenessSec) ||
		summary.deliverBy !== item.notBefore + Number(schedule.latenessSec) * 1000 ||
		summary.deliverBy !== item.deliverBy ||
		typeof schedule.holdIfNewInbound !== "boolean" ||
		typeof schedule.localWallTime !== "string" ||
		!LOCAL_WALL_TIME.test(schedule.localWallTime) ||
		typeof destination !== "string" ||
		!destination.isWellFormed() ||
		encoder.encode(destination).byteLength > 512 ||
		MISLEADING.test(destination) ||
		typeof summary.destinationTruncated !== "boolean" ||
		!Number.isInteger(moreRecipients) ||
		Number(moreRecipients) < 0 ||
		Number(moreRecipients) > 299
	)
		return fail("CLIENT_INVALID_RESPONSE");
	Alias.parse(summary.alias);
	IanaZone.parse(schedule.zone);
	let hold: Record<string, unknown> | null = null;
	if (send.hold !== null) {
		hold = { ...fields(send.hold, ["kind", "since"]) };
		if (!HOLDS.includes(hold.kind)) return fail("CLIENT_INVALID_RESPONSE");
		UtcMs.parse(hold.since);
	}
	return {
		item,
		summary: { ...summary, schedule: { ...schedule } },
		inConversation: send.inConversation,
		accountMode: send.accountMode,
		hold,
	} as ApiScheduledSend;
}

function scheduledSendPage(value: unknown): ApiScheduledSendPage {
	const page = fields(value, ["holdsKnown", "nextId", "scheduling", "sends"]);
	const scheduling = fields(page.scheduling, ["mode", "scheduler", "syncPaused"]);
	if (
		typeof page.holdsKnown !== "boolean" ||
		(scheduling.mode !== "sidecar" && scheduling.mode !== "service") ||
		(scheduling.scheduler !== "running" && scheduling.scheduler !== "unavailable") ||
		typeof scheduling.syncPaused !== "boolean" ||
		!Array.isArray(page.sends) ||
		page.sends.length > 50
	)
		return fail("CLIENT_INVALID_RESPONSE");
	return {
		holdsKnown: page.holdsKnown,
		nextId: page.nextId === null ? null : Ulid.parse(page.nextId),
		scheduling: { ...scheduling },
		sends: page.sends.map((row: unknown) => scheduledSend(row)),
	} as ApiScheduledSendPage;
}

const CANCELLABLE: readonly OutboxState[] = ["PENDING_APPROVAL", "APPROVED", "SCHEDULED"];

function cancelResult(value: unknown, requestedId: string): ApiOutboxCancelResult {
	const { outboxId, outcome, ...row } = fields(value, [
		"outboxId",
		"outcome",
		"state",
		"stateReason",
	]);
	const state = OutboxState.parse(row.state);
	const stateReason = row.stateReason === null ? null : StateReason.parse(row.stateReason);
	if (
		outboxId !== requestedId ||
		(outcome === "cancelled"
			? state !== "CANCELLED"
			: outcome !== "unchanged" || CANCELLABLE.includes(state)) ||
		(state === "NEEDS_REAPPROVAL") !== (stateReason !== null)
	)
		return fail("CLIENT_INVALID_RESPONSE");
	return {
		outboxId: requestedId,
		outcome: outcome as "cancelled" | "unchanged",
		state,
		stateReason,
	};
}

/** Accepts what the schema describes, if it also belongs to what was asked for. */
function matching<T, R>(
	schema: { parse(value: unknown): T },
	belongs: (value: T) => boolean,
): (value: unknown) => R {
	return (value) => {
		const parsed = schema.parse(value);
		// The generated type and the runtime schema describe the same contract.
		return belongs(parsed) ? (parsed as unknown as R) : fail("CLIENT_INVALID_RESPONSE");
	};
}

function command<T>(schema: { parse(value: unknown): T }, value: unknown): T {
	try {
		return schema.parse(value);
	} catch {
		return fail("CLIENT_INVALID_REQUEST");
	}
}

/** The hub stores a body in NFC with LF line ends, so that is what a save has to answer. */
function saveRequest(value: unknown): DraftSaveRequest {
	const { expectedRev, content } = value as { expectedRev?: unknown; content?: unknown };
	const text = (content as { body?: unknown }).body;
	const body = typeof text === "string" ? text.replace(/\r\n?/g, "\n").normalize("NFC") : text;
	return DraftSaveRequest.parse({ expectedRev, content: { ...(content as object), body } });
}

function savedAs(
	draftId: string,
	request: DraftSaveRequest,
	{ outcome, current: { draft, revision } }: DraftSaveResult,
): boolean {
	return (
		draft.id === draftId &&
		(outcome !== "saved" ||
			((revision.rev === request.expectedRev || revision.rev === request.expectedRev + 1) &&
				canonicalize(revision.content) === canonicalize(request.content)))
	);
}

/** What answers a message is an email in a conversation. A new one is the owner's, and empty. */
function startedFor(messageId: string, result: ReplyDraftResult): boolean {
	if (result.messageId !== messageId) return false;
	if (result.outcome === "refused") return true;
	const { draft, revision } = result.current;
	const { author, content } = revision;
	if (content.channel !== "email" || draft.conversationId === null) return false;
	return (
		result.outcome === "existing" ||
		(draft.rev === 1 &&
			author.kind === "owner" &&
			content.body === "" &&
			content.attachments.length === 0 &&
			content.to.length + content.cc.length > 0)
	);
}

/** A newer hub may name a reason that this client doesn't know. It's still a refusal. */
function sendResult(value: unknown): DraftSendResult {
	if ((value as { kind?: unknown } | null)?.kind !== "refused") return DraftSendResult.parse(value);
	const { reason } = fields(value, ["kind", "reason"]);
	return typeof reason === "string" && /^[A-Z][A-Z_]{0,63}$/.test(reason)
		? { kind: "refused", reason: reason as SendRefusal }
		: fail("CLIENT_INVALID_RESPONSE");
}

function sentAs(
	draftId: string,
	{ expectedRev }: DraftSendRequest,
	result: DraftSendResult,
): boolean {
	if (result.kind === "waiting")
		return result.item.draftId === draftId && result.item.rev === expectedRev;
	return result.kind === "refused" || result.current.draft.id === draftId;
}

function apiError(value: unknown, status: number, allowNotFound: boolean): ApiClientErrorCode {
	try {
		const expected =
			status === 400
				? "INVALID_REQUEST"
				: status === 403
					? "FORBIDDEN"
					: status === 503
						? "UNAVAILABLE"
						: status === 404 && allowNotFound
							? "NOT_FOUND"
							: undefined;
		if (expected === undefined || fields(value, ["code"]).code !== expected)
			return fail("CLIENT_INVALID_RESPONSE");
		return expected;
	} catch {
		return fail("CLIENT_INVALID_RESPONSE");
	}
}

/** Document-backed operations; configuration and returned entities confer no authority. */
export function createApiClient(options: ApiClientOptions): ApiClient {
	let base: URL;
	let transport: ApiTransport;
	let fetch: ApiTransport["fetch"];
	try {
		if (urlHref === undefined) return fail("CLIENT_INVALID_REQUEST");
		base = new URL(Reflect.apply(urlHref, options.baseUrl, []) as string);
		if (
			(base.protocol !== "http:" && base.protocol !== "https:") ||
			base.pathname !== "/" ||
			base.username !== "" ||
			base.password !== "" ||
			base.search !== "" ||
			base.hash !== ""
		)
			return fail("CLIENT_INVALID_REQUEST");
		transport = options.transport;
		fetch = transport.fetch;
		if (typeof fetch !== "function") return fail("CLIENT_INVALID_REQUEST");
	} catch {
		return fail("CLIENT_INVALID_REQUEST");
	}

	interface LibraryOutcome {
		readonly response: Response;
		readonly data?: unknown;
		readonly error?: unknown;
	}
	type Invoke = (
		client: OpenApiClient<paths>,
		signal: AbortSignal | undefined,
	) => Promise<LibraryOutcome>;

	async function request<T>(
		maxBytes: number,
		validate: (value: unknown) => T,
		allowNotFound: boolean,
		callOptions: ApiCallOptions | undefined,
		invoke: Invoke,
	): Promise<T> {
		const signal = callSignal(callOptions);
		if (aborted(signal)) return fail("CLIENT_ABORTED");
		let bridgeStarted = false;
		let finished = false;
		let finishBridge!: () => void;
		const bridgeJoined = new Promise<void>((resolve) => {
			finishBridge = resolve;
		});
		let bridgeFailure: ApiClientErrorCode | undefined;
		let capture:
			| { readonly status: number; readonly value: T }
			| { readonly status: number; readonly error: ApiClientErrorCode }
			| undefined;
		const stopped = new Error("API response adapter failed");
		function stop(code: ApiClientErrorCode): never {
			bridgeFailure ??= code;
			throw stopped;
		}
		async function boundedFetch(outgoing: Request): Promise<Response> {
			// A library call never gains permission to repeat the underlying operation.
			if (finished || bridgeStarted) return stop("CLIENT_UNAVAILABLE");
			bridgeStarted = true;
			try {
				let original: Response;
				try {
					original = (await Reflect.apply(fetch, transport, [outgoing])) as Response;
				} catch {
					return stop(aborted(signal) ? "CLIENT_ABORTED" : "CLIENT_UNAVAILABLE");
				}
				try {
					if (responseStatus === undefined) return stop("CLIENT_INVALID_RESPONSE");
					const status = Reflect.apply(responseStatus, original, []) as number;
					// Own every original body, including an abort-ignoring transport's late response.
					const value = await readApiJson(original, { maxBytes, signal });
					if (aborted(signal)) return stop("CLIENT_ABORTED");
					let projected: unknown;
					if (status === 200) {
						let valid: T;
						try {
							valid = validate(value);
						} catch {
							return stop("CLIENT_INVALID_RESPONSE");
						}
						capture = { status, value: valid };
						projected = valid;
					} else {
						const code = apiError(value, status, allowNotFound);
						if (code === "CLIENT_INVALID_RESPONSE") return stop(code);
						capture = { status, error: code };
						projected = { code };
					}
					// Validate original DATA before normalization; nonfinite invalid fields cannot become null.
					const serialized = JSON.stringify(projected);
					if (typeof serialized !== "string") return stop("CLIENT_INVALID_RESPONSE");
					const bytes = encoder.encode(serialized);
					if (bytes.byteLength > PROJECTED_BYTES) return stop("CLIENT_INVALID_RESPONSE");
					// The library receives only bounded owned JSON, with the actual status, never the raw body.
					return new Response(bytes, { status, headers: { "content-type": "application/json" } });
				} catch {
					return stop(
						bridgeFailure ?? (aborted(signal) ? "CLIENT_ABORTED" : "CLIENT_INVALID_RESPONSE"),
					);
				}
			} finally {
				finishBridge();
			}
		}
		let result: LibraryOutcome | undefined;
		let rejected = false;
		try {
			const client = createOpenApiClient<paths>({
				baseUrl: base.href,
				fetch: boundedFetch,
				headers: { accept: "application/json" },
			});
			result = await invoke(client, signal);
		} catch {
			rejected = true;
		} finally {
			if (bridgeStarted) await bridgeJoined;
			finished = true;
		}
		if (bridgeFailure !== undefined) return fail(bridgeFailure);
		if (aborted(signal)) return fail("CLIENT_ABORTED");
		if (rejected) return fail(bridgeStarted ? "CLIENT_INVALID_RESPONSE" : "CLIENT_INVALID_REQUEST");
		if (!bridgeStarted || capture === undefined || result === undefined)
			return fail("CLIENT_INVALID_RESPONSE");
		try {
			if (
				responseStatus === undefined ||
				Reflect.apply(responseStatus, result.response, []) !== capture.status
			)
				return fail("CLIENT_INVALID_RESPONSE");
			if ("value" in capture) {
				validate(result.data);
				// Preserve the original validated value rather than letting projection alter number details.
				return capture.value;
			}
			if (apiError(result.error, capture.status, allowNotFound) !== capture.error)
				return fail("CLIENT_INVALID_RESPONSE");
		} catch {
			return fail("CLIENT_INVALID_RESPONSE");
		}
		return fail(capture.error);
	}

	return Object.freeze({
		async pageConversations(
			accountId: string,
			before: string | null = null,
			callOptions?: ApiCallOptions,
		): Promise<ApiConversationPage> {
			const id = identifier(accountId, "CLIENT_INVALID_REQUEST");
			const from = cursor(before);
			return request(
				INBOX_RESPONSE_BYTES,
				(value) => conversationPage(value, id, from),
				true,
				callOptions,
				(client, signal) =>
					client.GET("/api/v1/conversations", {
						...(signal === undefined ? {} : { signal }),
						params: { query: { accountId: id, ...(from === null ? {} : { before: from }) } },
					}),
			);
		},
		async pageMessages(
			conversationId: string,
			before: string | null = null,
			callOptions?: ApiCallOptions,
		): Promise<ApiMessagePage> {
			const id = identifier(conversationId, "CLIENT_INVALID_REQUEST");
			const from = cursor(before);
			return request(
				INBOX_RESPONSE_BYTES,
				(value) => messagePage(value, id, from),
				true,
				callOptions,
				(client, signal) =>
					client.GET("/api/v1/conversations/{conversationId}/messages", {
						...(signal === undefined ? {} : { signal }),
						params: {
							path: { conversationId: id },
							...(from === null ? {} : { query: { before: from } }),
						},
					}),
			);
		},
		async getMessageBody(messageId: string, callOptions?: ApiCallOptions): Promise<ApiMessageBody> {
			const id = identifier(messageId, "CLIENT_INVALID_REQUEST");
			return request(
				INBOX_RESPONSE_BYTES,
				(value) => messageBody(value, id),
				true,
				callOptions,
				(client, signal) =>
					client.GET("/api/v1/messages/{messageId}/body", {
						...(signal === undefined ? {} : { signal }),
						params: { path: { messageId: id } },
					}),
			);
		},
		async searchMail(
			accountId: string,
			query: string,
			before: string | null = null,
			callOptions?: ApiCallOptions,
		): Promise<ApiMailSearchPage> {
			const id = identifier(accountId, "CLIENT_INVALID_REQUEST");
			const from = searchCursor(before, "CLIENT_INVALID_REQUEST");
			if (typeof query !== "string" || query === "") return fail("CLIENT_INVALID_REQUEST");
			const prepared = { accountId: id, query, before: from };
			let body: string;
			try {
				body = canonicalize(prepared);
			} catch {
				return fail("CLIENT_INVALID_REQUEST");
			}
			if (encoder.encode(body).byteLength > SEARCH_REQUEST_BYTES)
				return fail("CLIENT_INVALID_REQUEST");
			return request(
				INBOX_RESPONSE_BYTES,
				(value) => searchPage(value, id, from),
				true,
				callOptions,
				(client, signal) =>
					client.POST("/api/v1/search", {
						...(signal === undefined ? {} : { signal }),
						body: prepared,
						bodySerializer: () => body,
						headers: { "content-type": "application/json" },
					}),
			);
		},
		getOwnerSettings(callOptions?: ApiCallOptions): Promise<ApiOwnerSettings> {
			return request(
				SETTINGS_BYTES,
				(value) => settings(value, "CLIENT_INVALID_RESPONSE"),
				true,
				callOptions,
				(client, signal) =>
					client.GET("/api/v1/settings", { ...(signal === undefined ? {} : { signal }) }),
			);
		},
		async putOwnerSettings(
			value: unknown,
			callOptions?: ApiCallOptions,
		): Promise<ApiOwnerSettings> {
			let prepared: ApiOwnerSettings;
			let body: string;
			try {
				prepared = settings(value, "CLIENT_INVALID_REQUEST");
				body = canonicalize(prepared);
				if (encoder.encode(body).byteLength > SETTINGS_BYTES) return fail("CLIENT_INVALID_REQUEST");
			} catch {
				return fail("CLIENT_INVALID_REQUEST");
			}
			return request(
				SETTINGS_BYTES,
				(result) => settings(result, "CLIENT_INVALID_RESPONSE"),
				false,
				callOptions,
				(client, signal) =>
					client.PUT("/api/v1/settings", {
						...(signal === undefined ? {} : { signal }),
						body: prepared,
						bodySerializer: () => body,
						headers: { "content-type": "application/json" },
					}),
			);
		},
		async getAccount(accountId: string, callOptions?: ApiCallOptions): Promise<ApiAccountRecord> {
			const id = identifier(accountId, "CLIENT_INVALID_REQUEST");
			return request(
				ACCOUNT_BYTES,
				(value) => accountRecord(value, id),
				true,
				callOptions,
				(client, signal) =>
					client.GET("/api/v1/accounts/{accountId}", {
						...(signal === undefined ? {} : { signal }),
						params: { path: { accountId: id } },
					}),
			);
		},
		async pageAccounts(
			afterId: string | null = null,
			callOptions?: ApiCallOptions,
		): Promise<ApiAccountPage> {
			const id = afterId === null ? null : identifier(afterId, "CLIENT_INVALID_REQUEST");
			return request(ACCOUNT_BYTES, accountPage, false, callOptions, (client, signal) =>
				client.GET("/api/v1/accounts", {
					...(signal === undefined ? {} : { signal }),
					...(id === null ? {} : { params: { query: { afterId: id } } }),
				}),
			);
		},
		getSchedulingNotice(callOptions?: ApiCallOptions): Promise<ApiSchedulingNotice> {
			return request(SCHEDULING_BYTES, schedulingNotice, false, callOptions, (client, signal) =>
				client.GET("/api/v1/scheduling/notice", { ...(signal === undefined ? {} : { signal }) }),
			);
		},
		acknowledgeSchedulingNotice(callOptions?: ApiCallOptions): Promise<ApiSchedulingNotice> {
			return request(
				SCHEDULING_BYTES,
				(value) => {
					const notice = schedulingNotice(value);
					return notice.acknowledgedAt === null ? fail("CLIENT_INVALID_RESPONSE") : notice;
				},
				false,
				callOptions,
				(client, signal) =>
					client.PUT("/api/v1/scheduling/notice", { ...(signal === undefined ? {} : { signal }) }),
			);
		},
		async pageScheduledSends(
			afterId: string | null = null,
			callOptions?: ApiCallOptions,
		): Promise<ApiScheduledSendPage> {
			const id = afterId === null ? null : identifier(afterId, "CLIENT_INVALID_REQUEST");
			return request(
				SCHEDULED_SENDS_BYTES,
				scheduledSendPage,
				false,
				callOptions,
				(client, signal) =>
					client.GET("/api/v1/scheduling/outbox", {
						...(signal === undefined ? {} : { signal }),
						...(id === null ? {} : { params: { query: { afterId: id } } }),
					}),
			);
		},
		async cancelOutboxItem(
			outboxId: string,
			callOptions?: ApiCallOptions,
		): Promise<ApiOutboxCancelResult> {
			const id = identifier(outboxId, "CLIENT_INVALID_REQUEST");
			return request(
				SCHEDULING_BYTES,
				(value) => cancelResult(value, id),
				true,
				callOptions,
				(client, signal) =>
					client.POST("/api/v1/scheduling/outbox/{outboxId}/cancel", {
						...(signal === undefined ? {} : { signal }),
						params: { path: { outboxId: id } },
					}),
			);
		},
		async listConversationDrafts(
			conversationId: string,
			callOptions?: ApiCallOptions,
		): Promise<ApiConversationDrafts> {
			const id = identifier(conversationId, "CLIENT_INVALID_REQUEST");
			return request(
				DRAFT_RESPONSE_BYTES,
				matching(ConversationDrafts, (list) => list.conversationId === id),
				false,
				callOptions,
				(client, signal) =>
					client.GET("/api/v1/drafts", {
						...(signal === undefined ? {} : { signal }),
						params: { query: { conversationId: id } },
					}),
			);
		},
		async getCurrentDraft(draftId: string, callOptions?: ApiCallOptions): Promise<ApiCurrentDraft> {
			const id = identifier(draftId, "CLIENT_INVALID_REQUEST");
			return request(
				DRAFT_RESPONSE_BYTES,
				matching(CurrentDraft, (current) => current.draft.id === id),
				true,
				callOptions,
				(client, signal) =>
					client.GET("/api/v1/drafts/{draftId}", {
						...(signal === undefined ? {} : { signal }),
						params: { path: { draftId: id } },
					}),
			);
		},
		async pageDraftRevisions(
			draftId: string,
			afterRev: number | null = null,
			callOptions?: ApiCallOptions,
		): Promise<ApiDraftRevisionPage> {
			const id = identifier(draftId, "CLIENT_INVALID_REQUEST");
			if (afterRev !== null && (!Number.isSafeInteger(afterRev) || afterRev < 0))
				return fail("CLIENT_INVALID_REQUEST");
			const first = (afterRev ?? 0) + 1;
			return request(
				DRAFT_RESPONSE_BYTES,
				matching(
					DraftRevisionPage,
					(page) => page.draftId === id && (page.revisions[0]?.rev ?? first) === first,
				),
				true,
				callOptions,
				(client, signal) =>
					client.GET("/api/v1/drafts/{draftId}/revisions", {
						...(signal === undefined ? {} : { signal }),
						params: {
							path: { draftId: id },
							...(afterRev === null ? {} : { query: { afterRev } }),
						},
					}),
			);
		},
		async saveDraftRevision(
			draftId: string,
			value: unknown,
			callOptions?: ApiCallOptions,
		): Promise<ApiDraftSaveResult> {
			const id = identifier(draftId, "CLIENT_INVALID_REQUEST");
			let prepared: DraftSaveRequest;
			let body: string;
			try {
				prepared = saveRequest(value);
				body = canonicalize(prepared);
				if (encoder.encode(body).byteLength > DRAFT_REQUEST_BYTES)
					return fail("CLIENT_INVALID_REQUEST");
			} catch {
				return fail("CLIENT_INVALID_REQUEST");
			}
			return request(
				DRAFT_RESPONSE_BYTES,
				matching(DraftSaveResult, (result) => savedAs(id, prepared, result)),
				true,
				callOptions,
				(client, signal) =>
					client.POST("/api/v1/drafts/{draftId}/revisions", {
						...(signal === undefined ? {} : { signal }),
						params: { path: { draftId: id } },
						// The runtime schema has checked what only the generated type can say about chat.
						body: prepared as ApiDraftSaveRequest,
						bodySerializer: () => body,
						headers: { "content-type": "application/json" },
					}),
			);
		},
		async startReplyDraft(
			messageId: string,
			value: unknown,
			callOptions?: ApiCallOptions,
		): Promise<ApiReplyDraftResult> {
			const id = identifier(messageId, "CLIENT_INVALID_REQUEST");
			const body = command(ReplyDraftRequest, value);
			return request(
				DRAFT_RESPONSE_BYTES,
				matching(ReplyDraftResult, (result) => startedFor(id, result)),
				true,
				callOptions,
				(client, signal) =>
					client.POST("/api/v1/messages/{messageId}/drafts", {
						...(signal === undefined ? {} : { signal }),
						params: { path: { messageId: id } },
						body,
						bodySerializer: () => canonicalize(body),
						headers: { "content-type": "application/json" },
					}),
			);
		},
		async discardDraft(
			draftId: string,
			value: unknown,
			callOptions?: ApiCallOptions,
		): Promise<ApiDraftDiscardResult> {
			const id = identifier(draftId, "CLIENT_INVALID_REQUEST");
			const body = command(DraftDiscardRequest, value);
			return request(
				DRAFT_RESPONSE_BYTES,
				matching(
					DraftDiscardResult,
					({ outcome, current: { draft } }) =>
						draft.id === id && (outcome === "conflict" || draft.rev === body.expectedRev),
				),
				true,
				callOptions,
				(client, signal) =>
					client.POST("/api/v1/drafts/{draftId}/discard", {
						...(signal === undefined ? {} : { signal }),
						params: { path: { draftId: id } },
						body,
						bodySerializer: () => canonicalize(body),
						headers: { "content-type": "application/json" },
					}),
			);
		},
		async requestDraftSend(
			draftId: string,
			value: unknown,
			callOptions?: ApiCallOptions,
		): Promise<ApiDraftSendResult> {
			const id = identifier(draftId, "CLIENT_INVALID_REQUEST");
			let prepared: DraftSendRequest;
			let body: string;
			try {
				prepared = DraftSendRequest.parse(value);
				body = canonicalize(prepared);
			} catch {
				return fail("CLIENT_INVALID_REQUEST");
			}
			return request(
				DRAFT_RESPONSE_BYTES,
				matching({ parse: sendResult }, (result) => sentAs(id, prepared, result)),
				true,
				callOptions,
				(client, signal) =>
					client.POST("/api/v1/drafts/{draftId}/send-requests", {
						...(signal === undefined ? {} : { signal }),
						params: { path: { draftId: id } },
						body: prepared,
						bodySerializer: () => body,
						headers: { "content-type": "application/json" },
					}),
			);
		},
		async pageOutboxItems(
			accountId: string,
			before: string | null = null,
			callOptions?: ApiCallOptions,
		): Promise<ApiOutboxPage> {
			const id = identifier(accountId, "CLIENT_INVALID_REQUEST");
			const last = before === null ? null : identifier(before, "CLIENT_INVALID_REQUEST");
			return request(
				INBOX_RESPONSE_BYTES,
				matching(
					OutboxPage,
					(page) =>
						page.accountId === id && (last === null || page.items.every((item) => item.id < last)),
				),
				true,
				callOptions,
				(client, signal) =>
					client.GET("/api/v1/outbox", {
						...(signal === undefined ? {} : { signal }),
						params: { query: { accountId: id, ...(last === null ? {} : { before: last }) } },
					}),
			);
		},
		async getOutboxItem(outboxId: string, callOptions?: ApiCallOptions): Promise<ApiOutboxItem> {
			const id = identifier(outboxId, "CLIENT_INVALID_REQUEST");
			return request(
				INBOX_RESPONSE_BYTES,
				matching(OutboxItem, (item) => item.id === id),
				true,
				callOptions,
				(client, signal) =>
					client.GET("/api/v1/outbox/{outboxId}", {
						...(signal === undefined ? {} : { signal }),
						params: { path: { outboxId: id } },
					}),
			);
		},
	});
}
