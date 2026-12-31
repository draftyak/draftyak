import { CurrentDraft } from "@draftyak/protocol/draft-read";
import { Account } from "@draftyak/protocol/entities/account";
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
export type ApiDraftAsk = components["schemas"]["draftyak.native.DraftAsk"];
/** A newer hub can answer with a refusal, a reason or a place that isn't in these lists. */
export type ApiDraftAskAnswer = components["schemas"]["draftyak.native.DraftAskAnswer"];
export type ApiDraftRun = components["schemas"]["draftyak.native.DraftRun"];
export type ApiOutboxPage = components["schemas"]["draftyak.inbox-api.OutboxPage"];
export type ApiOutboxItem = components["schemas"]["draftyak.entities.OutboxItem"];
export type ApiAiInstanceList = components["schemas"]["draftyak.native.AiInstanceList"];
export type ApiAiInstance = ApiAiInstanceList["instances"][number];
export type ApiAccountRouting = components["schemas"]["draftyak.native.AccountRouting"];
export type ApiAccountProviderResult =
	components["schemas"]["draftyak.native.AccountProviderResult"];
export type ApiPolicyTightening = components["schemas"]["draftyak.native.PolicyTightening"];
export type ApiNewAiInstance = components["schemas"]["draftyak.native.NewAiInstance"];
export type ApiAiInstanceChange = components["schemas"]["draftyak.native.AiInstanceChange"];
/**
 * "stale" means that the hub holds something newer than what the owner looked at, or nothing any
 * more, "invalid" that it doesn't accept the name, the model or the address, and "limit" that it
 * holds as many instances as it can.
 */
export type ApiAiInstanceSaved =
	| { readonly outcome: "saved"; readonly instance: ApiAiInstance }
	| { readonly outcome: "stale" | "invalid" | "limit" };
export type ApiAiInstanceRemoval =
	| { readonly outcome: "removed"; readonly notices: readonly string[] }
	| { readonly outcome: "stale" };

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
	/** Answers once a run has started, or says why none did. The run goes on after the answer. */
	askForDraft(ask: ApiDraftAsk, options?: ApiCallOptions): Promise<ApiDraftAskAnswer>;
	getDraftRun(runId: string, options?: ApiCallOptions): Promise<ApiDraftRun>;
	/** The answer is the run as it ended, which can be before the stop reached it. */
	stopDraftRun(runId: string, options?: ApiCallOptions): Promise<ApiDraftRun>;
	/** The newest send proposals of an account, or the ones before an id. */
	pageOutboxItems(
		accountId: string,
		before?: string | null,
		options?: ApiCallOptions,
	): Promise<ApiOutboxPage>;
	getOutboxItem(outboxId: string, options?: ApiCallOptions): Promise<ApiOutboxItem>;
	/** The owner's AI instances. The answer says nothing about their credentials. */
	listAiInstances(options?: ApiCallOptions): Promise<ApiAiInstanceList>;
	/** The one provider the account uses, and each permission with what no longer fits it. */
	getAccountRouting(accountId: string, options?: ApiCallOptions): Promise<ApiAccountRouting>;
	/**
	 * Gives the account its one provider, or none with null. `revision` is the last one seen. After
	 * "stale" another device was first; after "refused" nothing allows that provider the content.
	 */
	chooseAccountProvider(
		accountId: string,
		instanceId: string | null,
		revision: number,
		options?: ApiCallOptions,
	): Promise<ApiAccountProviderResult>;
	/** Takes back that this provider may have the account's content, and that it drafts by itself. */
	withdrawProvider(
		accountId: string,
		instanceId: string,
		options?: ApiCallOptions,
	): Promise<ApiPolicyTightening>;
	/** Takes back only that a provider drafts for the account by itself. */
	stopAutoDraft(accountId: string, options?: ApiCallOptions): Promise<ApiPolicyTightening>;
	/** Adds an instance without a key. A key has its own operation, approved with the PIN. */
	createAiInstance(
		instance: ApiNewAiInstance,
		options?: ApiCallOptions,
	): Promise<ApiAiInstanceSaved>;
	/**
	 * Changes only what is given. Another server deletes the key, and without an answer about
	 * training it counts as one that may train. Another server or another answer about training ends
	 * every account's choice of the instance and all that it was allowed.
	 */
	changeAiInstance(
		instanceId: string,
		change: ApiAiInstanceChange,
		options?: ApiCallOptions,
	): Promise<ApiAiInstanceSaved>;
	/**
	 * Takes the instance out of use at once and answers when it is gone with its keys. After a
	 * failure or a lost answer it can be asked again.
	 */
	removeAiInstance(instanceId: string, options?: ApiCallOptions): Promise<ApiAiInstanceRemoval>;
}

const SETTINGS_BYTES = 4096;
const ACCOUNT_BYTES = 1_048_576;
const SCHEDULING_BYTES = 4096;
const SCHEDULED_SENDS_BYTES = 262_144;
const AI_INSTANCES_BYTES = 131_072;
const ACCOUNT_ROUTING_BYTES = 32_768;
const POLICY_BYTES = 4096;
const AI_INSTANCE_BYTES = 4096;
const AI_INSTANCE_REMOVAL_BYTES = 65_536;
const DRAFT_ASK_BYTES = 49_152;
const DRAFT_INSTRUCTION_BYTES = 8_000;
const DRAFT_RUN_BYTES = 20_480;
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

/** The hub keeps text in NFC with LF line ends, and it counts it that way. */
function stored(text: string): string {
	return text.replace(/\r\n?/g, "\n").normalize("NFC");
}

/** A save has to answer with the body as the hub stores it. */
function saveRequest(value: unknown): DraftSaveRequest {
	const { expectedRev, content } = value as { expectedRev?: unknown; content?: unknown };
	const text = (content as { body?: unknown }).body;
	const body = typeof text === "string" ? stored(text) : text;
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

const INSTANCE_STATES: readonly unknown[] = ["enabled", "disabled", "removing"];
const DESTINATIONS: readonly unknown[] = ["local", "local-network", "cloud", null];
const TRAINING: readonly unknown[] = ["no-train", "may-train"];

/** Printable ASCII without a blank at either end, as the hub admits names, ids and addresses. */
function printable(value: unknown, max: number): string {
	return typeof value === "string" && value.length <= max && /^[!-~](?:[ -~]*[!-~])?$/.test(value)
		? value
		: fail("CLIENT_INVALID_RESPONSE");
}

function aiInstance(value: unknown): ApiAiInstance {
	const row = fields(value, [
		"configurationRevision",
		"destination",
		"endpoint",
		"id",
		"model",
		"name",
		"pluginId",
		"profile",
		"state",
		"training",
	]);
	const endpoint = printable(row.endpoint, 2048);
	const url = new URL(endpoint);
	if (
		url.href !== endpoint ||
		(url.protocol !== "https:" && url.protocol !== "http:") ||
		url.username !== "" ||
		url.password !== "" ||
		/[?#]/.test(endpoint) ||
		!Number.isSafeInteger(row.configurationRevision) ||
		Number(row.configurationRevision) < 1 ||
		!INSTANCE_STATES.includes(row.state) ||
		!DESTINATIONS.includes(row.destination) ||
		!TRAINING.includes(row.training)
	)
		return fail("CLIENT_INVALID_RESPONSE");
	return {
		configurationRevision: row.configurationRevision,
		destination: row.destination,
		endpoint,
		id: Ulid.parse(row.id),
		model: row.model === null ? null : printable(row.model, 256),
		name: printable(row.name, 64),
		pluginId: printable(row.pluginId, 214),
		profile: printable(row.profile, 64),
		state: row.state,
		training: row.training,
	} as ApiAiInstance;
}

function aiInstanceList(value: unknown): ApiAiInstanceList {
	const { instances } = fields(value, ["instances"]);
	if (!Array.isArray(instances) || instances.length > 32) return fail("CLIENT_INVALID_RESPONSE");
	return { instances: instances.map((row: unknown) => aiInstance(row)) };
}

const CODE = /^[A-Z][A-Z_]{0,63}$/;
const PLACE = /^[a-z][a-z-]{0,63}$/;
/** A newer hub may name a reason or a place that this client doesn't know, so its form decides. */
function named(value: unknown, form: RegExp): value is string {
	return typeof value === "string" && form.test(value);
}

function sendResult(value: unknown): DraftSendResult {
	if ((value as { kind?: unknown } | null)?.kind !== "refused") return DraftSendResult.parse(value);
	const { reason } = fields(value, ["kind", "reason"]);
	return named(reason, CODE)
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

const ROUTING_REFUSALS: readonly unknown[] = [
	"not-chosen",
	"account",
	"provider",
	"not-allowed",
	"unavailable",
];
const LAPSES: readonly unknown[] = ["provider", "account", "device", "other", null];
const OUTCOMES: readonly unknown[] = ["chosen", "stale", "refused"];

function accountRouting(value: unknown, accountId: string): ApiAccountRouting {
	const row = fields(value, [
		"accountId",
		"automatic",
		"permissions",
		"providerId",
		"refusal",
		"revision",
	]);
	const { automatic, permissions, refusal, revision } = row;
	const providerId = row.providerId === null ? null : Ulid.parse(row.providerId);
	if (
		row.accountId !== accountId ||
		typeof automatic !== "boolean" ||
		!whole(revision) ||
		// Either a provider or the reason for none; only a provider drafts by itself.
		(providerId === null ? automatic || !ROUTING_REFUSALS.includes(refusal) : refusal !== null) ||
		!Array.isArray(permissions) ||
		permissions.length > 256
	)
		return fail("CLIENT_INVALID_RESPONSE");
	return {
		accountId,
		automatic,
		permissions: permissions.map((entry: unknown) => {
			const {
				lapsed,
				providerId: provider,
				since,
			} = fields(entry, ["lapsed", "providerId", "since"]);
			if (!LAPSES.includes(lapsed) || !whole(since)) return fail("CLIENT_INVALID_RESPONSE");
			return { lapsed, providerId: Ulid.parse(provider), since };
		}),
		providerId,
		refusal,
		revision,
	} as ApiAccountRouting;
}

function accountProviderResult(value: unknown, accountId: string): ApiAccountProviderResult {
	const { outcome, routing } = fields(value, ["outcome", "routing"]);
	if (!OUTCOMES.includes(outcome)) return fail("CLIENT_INVALID_RESPONSE");
	return { outcome, routing: accountRouting(routing, accountId) } as ApiAccountProviderResult;
}

function policyTightening(value: unknown): ApiPolicyTightening {
	const { autoDraftStopped, consentWithdrawn } = fields(value, [
		"autoDraftStopped",
		"consentWithdrawn",
	]);
	if (typeof autoDraftStopped !== "boolean" || typeof consentWithdrawn !== "boolean")
		return fail("CLIENT_INVALID_RESPONSE");
	return { autoDraftStopped, consentWithdrawn };
}

const REFUSALS: readonly unknown[] = ["stale", "invalid", "limit"];
function aiInstanceSaved(value: unknown, requestedId?: string): ApiAiInstanceSaved {
	if (Object.hasOwn(value as object, "instance")) {
		const row = fields(value, ["instance", "outcome"]);
		const instance = aiInstance(row.instance);
		return row.outcome === "saved" && (requestedId ?? instance.id) === instance.id
			? { outcome: "saved", instance }
			: fail("CLIENT_INVALID_RESPONSE");
	}
	const { outcome } = fields(value, ["outcome"]);
	return REFUSALS.includes(outcome)
		? { outcome: outcome as "stale" | "invalid" | "limit" }
		: fail("CLIENT_INVALID_RESPONSE");
}
function aiInstanceRemoval(value: unknown): ApiAiInstanceRemoval {
	if (!Object.hasOwn(value as object, "notices"))
		return fields(value, ["outcome"]).outcome === "stale"
			? { outcome: "stale" }
			: fail("CLIENT_INVALID_RESPONSE");
	const { notices, outcome } = fields(value, ["notices", "outcome"]);
	if (
		outcome !== "removed" ||
		!Array.isArray(notices) ||
		notices.length > 32 ||
		notices.some((notice) => typeof notice !== "string" || !notice || notice.length > 256)
	)
		return fail("CLIENT_INVALID_RESPONSE");
	return { outcome, notices: [...notices] };
}
/** What the owner entered, as it is: whether it will do is for the hub to say. */
function aiInstanceBody(value: unknown): string {
	try {
		const body = canonicalize(value);
		if (encoder.encode(body).byteLength <= AI_INSTANCE_BYTES) return body;
	} catch {
		/* The one refusal below carries no cause. */
	}
	return fail("CLIENT_INVALID_REQUEST");
}

const NO_RUN: readonly unknown[] = [
	"conflict",
	"locked",
	"syncing",
	"incomplete",
	"unreadable",
	"refused",
];

function whole(value: unknown, least = 0): value is number {
	return Number.isSafeInteger(value) && (value as number) >= least;
}
function note(value: unknown, max: number): value is string {
	return typeof value === "string" && value.isWellFormed() && [...value].length <= max;
}

/** What a run may show follows from its state, so an answer that says both is refused. */
function draftRun(value: unknown, belongs: { id?: string; draftId?: string }): ApiDraftRun {
	const run = fields(value, [
		"id",
		"draftId",
		"accountId",
		"instanceId",
		"state",
		"reason",
		"destination",
		"model",
		"tokens",
		"draftRev",
		"ownerNotes",
		"questions",
		"omittedMessages",
		"truncatedCharacters",
		"retryAt",
		"startedAt",
		"finishedAt",
	]);
	const { state, reason, draftRev, ownerNotes, questions, finishedAt } = run;
	const id = identifier(run.id, "CLIENT_INVALID_RESPONSE");
	const draftId = identifier(run.draftId, "CLIENT_INVALID_RESPONSE");
	const tokens = run.tokens === null ? null : { ...fields(run.tokens, ["input", "output"]) };
	const written = state === "SUCCEEDED";
	if (
		(belongs.id !== undefined && belongs.id !== id) ||
		(belongs.draftId !== undefined && belongs.draftId !== draftId) ||
		(state === "FAILED"
			? !named(reason, CODE) || reason === "CANCELLED"
			: state === "CANCELLED"
				? reason !== "CANCELLED"
				: (state !== "RUNNING" && !written) || reason !== null) ||
		!(run.destination === null || named(run.destination, PLACE)) ||
		(tokens !== null &&
			!((tokens.input === null || whole(tokens.input)) && whole(tokens.output))) ||
		(written ? !whole(draftRev, 1) || !note(ownerNotes, 1000) : draftRev !== null) ||
		(!written && ownerNotes !== null) ||
		!Array.isArray(questions) ||
		questions.length > (written ? 5 : 0) ||
		!questions.every((question) => note(question, 300)) ||
		![run.omittedMessages, run.truncatedCharacters].every((left) =>
			written ? whole(left) : left === null,
		) ||
		!(run.retryAt === null || whole(run.retryAt)) ||
		!whole(run.startedAt) ||
		(state === "RUNNING" ? finishedAt !== null : !whole(finishedAt))
	)
		return fail("CLIENT_INVALID_RESPONSE");
	return {
		...run,
		id,
		draftId,
		accountId: identifier(run.accountId, "CLIENT_INVALID_RESPONSE"),
		instanceId: identifier(run.instanceId, "CLIENT_INVALID_RESPONSE"),
		model: printable(run.model, 256),
		tokens,
		questions: [...questions],
	} as ApiDraftRun;
}

function draftAskAnswer(value: unknown, draftId: string): ApiDraftAskAnswer {
	const { outcome, refusal, run } = fields(value, ["outcome", "refusal", "run"]);
	const shown = run === null ? null : draftRun(run, { draftId });
	if (
		(outcome === "refused" ? !named(refusal, CODE) : refusal !== null) ||
		(outcome === "started"
			? shown === null
			: outcome !== "busy" && (!NO_RUN.includes(outcome) || shown !== null))
	)
		return fail("CLIENT_INVALID_RESPONSE");
	return { outcome, refusal, run: shown } as ApiDraftAskAnswer;
}

function draftAsk(value: unknown): ApiDraftAsk {
	const { draftId, expectedRev, instruction, routingRevision } = fields(value, [
		"draftId",
		"expectedRev",
		"instruction",
		"routingRevision",
	]);
	if (
		!whole(expectedRev, 1) ||
		!(routingRevision === null || whole(routingRevision)) ||
		typeof instruction !== "string" ||
		!instruction.isWellFormed() ||
		encoder.encode(stored(instruction)).byteLength > DRAFT_INSTRUCTION_BYTES
	)
		return fail("CLIENT_INVALID_REQUEST");
	return {
		draftId: identifier(draftId, "CLIENT_INVALID_REQUEST"),
		expectedRev,
		instruction,
		routingRevision,
	};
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
		async askForDraft(
			value: ApiDraftAsk,
			callOptions?: ApiCallOptions,
		): Promise<ApiDraftAskAnswer> {
			let ask: ApiDraftAsk;
			let body: string;
			try {
				ask = draftAsk(value);
				body = canonicalize(ask);
				if (encoder.encode(body).byteLength > DRAFT_ASK_BYTES)
					return fail("CLIENT_INVALID_REQUEST");
			} catch {
				return fail("CLIENT_INVALID_REQUEST");
			}
			return request(
				DRAFT_RUN_BYTES,
				(answer) => draftAskAnswer(answer, ask.draftId),
				true,
				callOptions,
				(client, signal) =>
					client.POST("/api/v1/draft-runs", {
						...(signal === undefined ? {} : { signal }),
						body: ask,
						bodySerializer: () => body,
						headers: { "content-type": "application/json" },
					}),
			);
		},
		async getDraftRun(runId: string, callOptions?: ApiCallOptions): Promise<ApiDraftRun> {
			const id = identifier(runId, "CLIENT_INVALID_REQUEST");
			return request(
				DRAFT_RUN_BYTES,
				(value) => draftRun(value, { id }),
				true,
				callOptions,
				(client, signal) =>
					client.GET("/api/v1/draft-runs/{runId}", {
						...(signal === undefined ? {} : { signal }),
						params: { path: { runId: id } },
					}),
			);
		},
		async stopDraftRun(runId: string, callOptions?: ApiCallOptions): Promise<ApiDraftRun> {
			const id = identifier(runId, "CLIENT_INVALID_REQUEST");
			return request(
				DRAFT_RUN_BYTES,
				(value) => draftRun(value, { id }),
				true,
				callOptions,
				(client, signal) =>
					client.POST("/api/v1/draft-runs/{runId}/stop", {
						...(signal === undefined ? {} : { signal }),
						params: { path: { runId: id } },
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
		listAiInstances(callOptions?: ApiCallOptions): Promise<ApiAiInstanceList> {
			return request(AI_INSTANCES_BYTES, aiInstanceList, false, callOptions, (client, signal) =>
				client.GET("/api/v1/ai/instances", { ...(signal === undefined ? {} : { signal }) }),
			);
		},
		async getAccountRouting(
			accountId: string,
			callOptions?: ApiCallOptions,
		): Promise<ApiAccountRouting> {
			const id = identifier(accountId, "CLIENT_INVALID_REQUEST");
			return request(
				ACCOUNT_ROUTING_BYTES,
				(value) => accountRouting(value, id),
				true,
				callOptions,
				(client, signal) =>
					client.GET("/api/v1/ai/accounts/{accountId}/routing", {
						...(signal === undefined ? {} : { signal }),
						params: { path: { accountId: id } },
					}),
			);
		},
		async chooseAccountProvider(
			accountId: string,
			instanceId: string | null,
			revision: number,
			callOptions?: ApiCallOptions,
		): Promise<ApiAccountProviderResult> {
			const id = identifier(accountId, "CLIENT_INVALID_REQUEST");
			if (!whole(revision)) return fail("CLIENT_INVALID_REQUEST");
			const choice = {
				instanceId: instanceId === null ? null : identifier(instanceId, "CLIENT_INVALID_REQUEST"),
				revision,
			};
			return request(
				ACCOUNT_ROUTING_BYTES,
				(value) => accountProviderResult(value, id),
				true,
				callOptions,
				(client, signal) =>
					client.PUT("/api/v1/ai/accounts/{accountId}/provider", {
						...(signal === undefined ? {} : { signal }),
						params: { path: { accountId: id } },
						body: choice,
						bodySerializer: () => canonicalize(choice),
						headers: { "content-type": "application/json" },
					}),
			);
		},
		async withdrawProvider(
			accountId: string,
			instanceId: string,
			callOptions?: ApiCallOptions,
		): Promise<ApiPolicyTightening> {
			const path = {
				accountId: identifier(accountId, "CLIENT_INVALID_REQUEST"),
				instanceId: identifier(instanceId, "CLIENT_INVALID_REQUEST"),
			};
			return request(POLICY_BYTES, policyTightening, false, callOptions, (client, signal) =>
				client.POST("/api/v1/policy/providers/{accountId}/{instanceId}/withdraw", {
					...(signal === undefined ? {} : { signal }),
					params: { path },
				}),
			);
		},
		async stopAutoDraft(
			accountId: string,
			callOptions?: ApiCallOptions,
		): Promise<ApiPolicyTightening> {
			const path = { accountId: identifier(accountId, "CLIENT_INVALID_REQUEST") };
			return request(POLICY_BYTES, policyTightening, false, callOptions, (client, signal) =>
				client.POST("/api/v1/policy/auto-draft/{accountId}/stop", {
					...(signal === undefined ? {} : { signal }),
					params: { path },
				}),
			);
		},
		async createAiInstance(
			instance: ApiNewAiInstance,
			callOptions?: ApiCallOptions,
		): Promise<ApiAiInstanceSaved> {
			const body = aiInstanceBody(instance);
			return request(
				AI_INSTANCE_BYTES,
				(value) => aiInstanceSaved(value),
				false,
				callOptions,
				(client, signal) =>
					client.POST("/api/v1/ai/instances", {
						...(signal === undefined ? {} : { signal }),
						body: instance,
						bodySerializer: () => body,
						headers: { "content-type": "application/json" },
					}),
			);
		},
		async changeAiInstance(
			instanceId: string,
			change: ApiAiInstanceChange,
			callOptions?: ApiCallOptions,
		): Promise<ApiAiInstanceSaved> {
			const id = identifier(instanceId, "CLIENT_INVALID_REQUEST");
			const body = aiInstanceBody(change);
			return request(
				AI_INSTANCE_BYTES,
				(value) => aiInstanceSaved(value, id),
				false,
				callOptions,
				(client, signal) =>
					client.PUT("/api/v1/ai/instances/{instanceId}", {
						...(signal === undefined ? {} : { signal }),
						params: { path: { instanceId: id } },
						body: change,
						bodySerializer: () => body,
						headers: { "content-type": "application/json" },
					}),
			);
		},
		async removeAiInstance(
			instanceId: string,
			callOptions?: ApiCallOptions,
		): Promise<ApiAiInstanceRemoval> {
			const id = identifier(instanceId, "CLIENT_INVALID_REQUEST");
			return request(
				AI_INSTANCE_REMOVAL_BYTES,
				aiInstanceRemoval,
				false,
				callOptions,
				(client, signal) =>
					client.POST("/api/v1/ai/instances/{instanceId}/remove", {
						...(signal === undefined ? {} : { signal }),
						params: { path: { instanceId: id } },
					}),
			);
		},
	});
}
