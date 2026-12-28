import { types } from "node:util";
import { gmailLimit, limitTextSignal } from "@draftyak/gmail-mutations";
import { MessageRef } from "@draftyak/protocol/channel-v1";
import type { ProbeResult } from "@draftyak/protocol/extension";
import { HOST_REQUEST_TIMEOUT_MS } from "@draftyak/protocol/host-channel";
import { parseStrict } from "@draftyak/protocol/jcs";
import {
	BlobRef,
	EmailMessageChange,
	MAX_INLINE_BYTES,
	MessageBody,
} from "@draftyak/protocol/normalized-change";
import { HostError, type HostResponse, type PluginContext, PluginError } from "@draftyak/sdk";
import {
	GMAIL_API_BASE,
	GMAIL_JSON_MAX_CHUNKS,
	gmailDateSearch,
	gmailMessageUrl,
	gmailPathId,
	gmailSentUrl,
	gmailThreadUrl,
} from "./boundary.ts";
import { decodeGmailMetadata } from "./decode.ts";
import { copyHistoryData, historyDecimal, historyRecord } from "./history/page.ts";

const MAX_METADATA_BYTES = 4 * 1024 * 1024;
export type GmailMessageBody = Extract<MessageBody, { readonly kind: "email.message" }> & {
	readonly raw: BlobRef;
};
export interface GmailProfilePosition {
	readonly historyId: string;
	readonly bytesRead: number;
}
export interface GmailMetadataResult {
	readonly message: EmailMessageChange;
	readonly bytesRead: number;
}
export interface GmailSendReceiptData {
	readonly message: EmailMessageChange;
	readonly messageIdHeader: string;
	readonly bytesRead: number;
}
interface JsonDocument {
	readonly data: unknown;
	readonly bytesRead: number;
}
const responseStatus = Object.getOwnPropertyDescriptor(Response.prototype, "status")?.get;
const responseBody = Object.getOwnPropertyDescriptor(Response.prototype, "body")?.get;
const responseHeaders = Object.getOwnPropertyDescriptor(Response.prototype, "headers")?.get;
const errorCodes = new Set([
	"AUTH_EXPIRED",
	"RATE_LIMITED",
	"QUOTA_EXCEEDED",
	"NOT_FOUND",
	"PERMISSION_DENIED",
	"TRANSIENT",
	"INVALID_INPUT",
	"UNSUPPORTED",
]);

function live(signal: AbortSignal): void {
	if (signal.aborted) throw new PluginError("TRANSIENT");
}

function statusOf(response: HostResponse): number {
	if (types.isProxy(response) || !responseStatus) throw new PluginError("TRANSIENT");
	return Reflect.apply(responseStatus, response, []) as number;
}

function bodyOf(response: HostResponse): ReadableStream<Uint8Array> | null {
	if (types.isProxy(response) || !responseBody) throw new PluginError("TRANSIENT");
	return Reflect.apply(responseBody, response, []) as ReadableStream<Uint8Array> | null;
}

function retryAfterOf(response: HostResponse): string | null {
	try {
		return Headers.prototype.get.call(responseHeaders?.call(response), "retry-after");
	} catch {
		return null;
	}
}

function cancel(response: HostResponse): void {
	try {
		void bodyOf(response)
			?.cancel()
			.catch(() => {});
	} catch {}
}

function fixedError(error: unknown, signal?: AbortSignal): PluginError {
	if (signal?.aborted) return new PluginError("TRANSIENT");
	if (error && typeof error === "object" && !types.isProxy(error)) {
		if (error instanceof PluginError) {
			const result = Object.getOwnPropertyDescriptor(error, "result")?.value;
			if (result && typeof result === "object" && !types.isProxy(result)) {
				const code = Object.getOwnPropertyDescriptor(result, "code")?.value;
				const wait = Object.getOwnPropertyDescriptor(result, "retryAfterMs")?.value;
				if (typeof code === "string" && errorCodes.has(code))
					return new PluginError(
						code as PluginError["result"]["code"],
						Number.isSafeInteger(wait) && wait >= 0 ? { retryAfterMs: wait } : {},
					);
			}
		}
		if (error instanceof HostError) {
			const code = Object.getOwnPropertyDescriptor(error, "code")?.value;
			if (code === "TOO_LARGE") return new PluginError("QUOTA_EXCEEDED");
			if (code === "UNSUPPORTED") return new PluginError("UNSUPPORTED");
			if (code === "DENIED") return new PluginError("PERMISSION_DENIED");
		}
	}
	return new PluginError("TRANSIENT");
}

async function operation<T>(
	context: PluginContext,
	work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const deadline = new AbortController();
	let signal: AbortSignal | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let completed = false;
	try {
		signal = AbortSignal.any([context.signal, deadline.signal]);
		live(signal);
		timer = setTimeout(() => deadline.abort(), HOST_REQUEST_TIMEOUT_MS);
		timer.unref?.();
		const result = await work(signal);
		live(signal);
		completed = true;
		return result;
	} catch (error) {
		throw fixedError(error, signal);
	} finally {
		clearTimeout(timer);
		// A completed reference is never retroactively cancelled by this helper.
		if (!completed) deadline.abort();
	}
}

function fetchResponse(
	context: PluginContext,
	url: URL,
	signal: AbortSignal,
	raw = false,
): Promise<HostResponse> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const abort = (): void => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", abort);
			reject(new PluginError("TRANSIENT"));
		};
		signal.addEventListener("abort", abort, { once: true });
		if (signal.aborted) {
			abort();
			return;
		}
		let pending: Promise<HostResponse>;
		try {
			pending = context.fetch(url, {
				method: "GET",
				redirect: "manual",
				signal,
				headers: { accept: "application/json" },
				...(raw
					? { saveAs: { kind: "base64url-json-member", member: "raw" } as const }
					: { stream: true }),
			});
		} catch (error) {
			settled = true;
			signal.removeEventListener("abort", abort);
			reject(error);
			return;
		}
		void pending.then(
			(response) => {
				if (settled) {
					cancel(response);
					return;
				}
				settled = true;
				signal.removeEventListener("abort", abort);
				try {
					live(signal);
					statusOf(response);
					resolve(response);
				} catch (error) {
					cancel(response);
					reject(error);
				}
			},
			(error) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", abort);
				reject(error);
			},
		);
	});
}

async function jsonDocument(
	response: HostResponse,
	signal: AbortSignal,
	maximum: number,
): Promise<JsonDocument> {
	live(signal);
	const body = bodyOf(response);
	if (!body) throw new PluginError("TRANSIENT");
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0,
		reads = 0,
		complete = false;
	let rejectAbort: (error: PluginError) => void = () => {};
	const aborted = new Promise<never>((_resolve, reject) => {
		rejectAbort = reject;
	});
	const abort = (): void => {
		try {
			void reader.cancel().catch(() => {});
		} catch {}
		rejectAbort(new PluginError("TRANSIENT"));
	};
	signal.addEventListener("abort", abort, { once: true });
	try {
		for (;;) {
			live(signal);
			const next = await Promise.race([reader.read(), aborted]);
			live(signal);
			if (next.done) {
				complete = true;
				break;
			}
			if (++reads > GMAIL_JSON_MAX_CHUNKS || !types.isUint8Array(next.value))
				throw new PluginError("QUOTA_EXCEEDED");
			if (next.value.byteLength > maximum - size) throw new PluginError("QUOTA_EXCEEDED");
			size += next.value.byteLength;
			chunks.push(new Uint8Array(next.value));
		}
		const bytes = new Uint8Array(size);
		let at = 0;
		for (const chunk of chunks) {
			bytes.set(chunk, at);
			at += chunk.byteLength;
		}
		return Object.freeze({
			data: parseStrict(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
			bytesRead: size,
		});
	} finally {
		signal.removeEventListener("abort", abort);
		if (!complete) {
			try {
				void reader.cancel().catch(() => {});
			} catch {}
		}
		try {
			reader.releaseLock();
		} catch {}
	}
}

async function jsonBody(
	response: HostResponse,
	signal: AbortSignal,
	maximum: number,
): Promise<unknown> {
	return (await jsonDocument(response, signal, maximum)).data;
}

async function checked(response: HostResponse, signal: AbortSignal): Promise<void> {
	const status = statusOf(response);
	if (status === 200) return;
	let refusal: unknown;
	try {
		if (status === 403 || status === 429)
			refusal = await jsonBody(response, limitTextSignal(status, signal), MAX_INLINE_BYTES);
	} catch (error) {
		const code = fixedError(error, signal).result.code;
		// Unlike a 403, a 429 names a limit even when its text can't be read.
		if (signal.aborted || (status === 403 && code === "QUOTA_EXCEEDED"))
			throw new PluginError(code);
	} finally {
		cancel(response);
	}
	const limit = gmailLimit(status, retryAfterOf(response), refusal);
	if (limit)
		throw new PluginError(
			"RATE_LIMITED",
			limit.retryAfterMs === undefined ? {} : { retryAfterMs: limit.retryAfterMs },
		);
	if (status === 401) throw new PluginError("AUTH_EXPIRED");
	if (status === 403) throw new PluginError("PERMISSION_DENIED");
	if (status === 404) throw new PluginError("NOT_FOUND");
	throw new PluginError("TRANSIENT");
}

async function profilePosition(
	context: PluginContext,
	signal: AbortSignal,
): Promise<GmailProfilePosition> {
	const response = await fetchResponse(context, new URL(`${GMAIL_API_BASE}/profile`), signal);
	await checked(response, signal);
	const document = await jsonDocument(response, signal, MAX_INLINE_BYTES);
	const data = historyRecord(copyHistoryData(document.data), [
		"emailAddress",
		"messagesTotal",
		"threadsTotal",
		"historyId",
	]);
	if (
		typeof data.emailAddress !== "string" ||
		// biome-ignore lint/suspicious/noControlCharactersInRegex: Reject ASCII controls in provider addresses.
		!/^[^@\s\x00-\x1f\x7f]+@[^@\s\x00-\x1f\x7f]+$/u.test(data.emailAddress)
	)
		throw new PluginError("TRANSIENT");
	for (const count of [data.messagesTotal, data.threadsTotal])
		if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
			throw new PluginError("TRANSIENT");
	return Object.freeze({
		historyId: historyDecimal(data.historyId),
		bytesRead: document.bytesRead,
	});
}

/** Provider position DATA only; never the profile's address or native checkpoint authority. */
export function fetchGmailProfilePosition(context: PluginContext): Promise<GmailProfilePosition> {
	return operation(context, (signal) => profilePosition(context, signal));
}

/** Probe only provider reach and credentials; never return the profile's account address. */
export function probeGmail(context: PluginContext): Promise<ProbeResult> {
	return operation(context, async (signal) => {
		await profilePosition(context, signal);
		return Object.freeze({ status: "ok" as const });
	});
}

function messageId(message: MessageRef): string {
	try {
		const parsed = MessageRef.safeParse(copyHistoryData(message));
		if (!parsed.success || parsed.data.kind !== "email") throw new Error();
		return gmailPathId(parsed.data.providerId);
	} catch {
		throw new PluginError("INVALID_INPUT");
	}
}
async function metadataResponse(
	context: PluginContext,
	id: string,
	format: "minimal" | "metadata",
	signal: AbortSignal,
): Promise<HostResponse> {
	const response = await fetchResponse(context, gmailMessageUrl(id, format), signal);
	await checked(response, signal);
	return response;
}
function metadataData(data: unknown, id: string): ReturnType<typeof decodeGmailMetadata> {
	const metadata = decodeGmailMetadata(data);
	if (metadata.providerId !== id || metadata.internalDate === undefined)
		throw new PluginError("TRANSIENT");
	return metadata;
}

/** One shared bounded metadata read; projections never grant dispatch or persistence. */
function metadataReadData<T>(
	context: PluginContext,
	message: MessageRef,
	format: "minimal" | "metadata",
	options: { readonly maxBytes?: number },
	project: (data: unknown, message: EmailMessageChange, bytesRead: number) => T,
): Promise<T> {
	let id: string;
	let maximum: number;
	try {
		id = messageId(message);
		const settings = historyRecord(copyHistoryData(options), ["maxBytes"]);
		const requested = Object.hasOwn(settings, "maxBytes") ? settings.maxBytes : MAX_METADATA_BYTES;
		if (
			typeof requested !== "number" ||
			!Number.isSafeInteger(requested) ||
			requested < 0 ||
			requested > MAX_METADATA_BYTES
		)
			throw new Error();
		maximum = requested;
	} catch {
		return Promise.reject(new PluginError("INVALID_INPUT"));
	}
	if (maximum === 0) return Promise.reject(new PluginError("QUOTA_EXCEEDED"));
	return operation(context, async (signal) => {
		const response = await metadataResponse(context, id, format, signal);
		const document = await jsonDocument(response, signal, maximum);
		const metadata = metadataData(document.data, id);
		const result = EmailMessageChange.safeParse({
			kind: "email.message",
			providerId: id,
			threadId: metadata.threadId,
			internalDate: metadata.internalDate,
			labelIds: metadata.labelIds,
			...(metadata.sizeBytes === undefined ? {} : { sizeBytes: metadata.sizeBytes }),
		});
		if (!result.success) throw new PluginError("TRANSIENT");
		Object.freeze(result.data.labelIds);
		return project(document.data, Object.freeze(result.data), document.bytesRead);
	});
}

function receiptMessageIdHeader(data: unknown): string {
	const payload = historyRecord(historyRecord(copyHistoryData(data)).payload);
	if (!Array.isArray(payload.headers)) throw new PluginError("TRANSIENT");
	let messageIdHeader: string | undefined;
	for (const item of payload.headers) {
		const header = historyRecord(item);
		if (typeof header.name !== "string" || typeof header.value !== "string")
			throw new PluginError("TRANSIENT");
		if (/^[Mm][Ee][Ss][Ss][Aa][Gg][Ee]-[Ii][Dd]$/.test(header.name)) {
			if (messageIdHeader !== undefined || header.value.length === 0)
				throw new PluginError("TRANSIENT");
			messageIdHeader = header.value;
		}
	}
	if (messageIdHeader === undefined) throw new PluginError("TRANSIENT");
	return messageIdHeader;
}

/** One metadata-only SDK GET with actual wire-byte accounting, never a body fetch or grant. */
export function fetchGmailMetadata(
	context: PluginContext,
	message: MessageRef,
	options: { readonly maxBytes?: number } = {},
): Promise<GmailMetadataResult> {
	return metadataReadData(context, message, "minimal", options, (_data, message, bytesRead) =>
		Object.freeze({ message, bytesRead }),
	);
}

/** Literal provider metadata DATA; neither delivery proof nor an approved Message-ID. */
export function fetchGmailSendReceiptData(
	context: PluginContext,
	message: MessageRef,
	options: { readonly maxBytes?: number } = {},
): Promise<GmailSendReceiptData> {
	return metadataReadData(context, message, "metadata", options, (data, message, bytesRead) =>
		Object.freeze({ message, messageIdHeader: receiptMessageIdHeader(data), bytesRead }),
	);
}

/** Fixed read-only SDK requests; the host owns extraction, storage and source admission. */
export function fetchGmailBody(
	context: PluginContext,
	message: MessageRef,
): Promise<{ readonly message: GmailMessageBody }> {
	let id: string;
	try {
		id = messageId(message);
	} catch {
		return Promise.reject(new PluginError("INVALID_INPUT"));
	}
	return operation(context, async (signal) => {
		const response = await metadataResponse(context, id, "minimal", signal);
		const metadata = metadataData(await jsonBody(response, signal, MAX_METADATA_BYTES), id);
		const raw = await fetchResponse(context, gmailMessageUrl(id, "raw"), signal, true);
		await checked(raw, signal);
		const descriptor = Object.getOwnPropertyDescriptor(raw, "bodyRef");
		const reference =
			descriptor && Object.hasOwn(descriptor, "value")
				? BlobRef.safeParse(copyHistoryData(descriptor.value))
				: undefined;
		if (!reference?.success || bodyOf(raw) !== null) {
			cancel(raw);
			throw new PluginError("TRANSIENT");
		}
		live(signal);
		const result = MessageBody.safeParse({
			kind: "email.message",
			providerId: id,
			threadId: metadata.threadId,
			internalDate: metadata.internalDate,
			labelIds: metadata.labelIds,
			...(metadata.sizeBytes === undefined ? {} : { sizeBytes: metadata.sizeBytes }),
			raw: reference.data,
		});
		if (!result.success || result.data.kind !== "email.message") throw new PluginError("TRANSIENT");
		Object.freeze(result.data.labelIds);
		return Object.freeze({
			message: Object.freeze({ ...result.data, raw: Object.freeze(reference.data) }),
		});
	});
}

/** The date of a thread's oldest message. */
export function fetchGmailThreadStart(context: PluginContext, threadId: string): Promise<number> {
	let url: URL;
	try {
		url = gmailThreadUrl(threadId);
	} catch {
		return Promise.reject(new PluginError("INVALID_INPUT"));
	}
	return operation(context, async (signal) => {
		const response = await fetchResponse(context, url, signal);
		await checked(response, signal);
		const data = await jsonBody(response, signal, MAX_METADATA_BYTES);
		try {
			const { id, messages } = historyRecord(copyHistoryData(data));
			if (id !== threadId || !Array.isArray(messages) || messages.length === 0) throw new Error();
			return Math.min(
				...messages.map((item) => {
					const { internalDate, threadId: thread } = decodeGmailMetadata(item);
					if (thread !== threadId || internalDate === undefined) throw new Error();
					return internalDate;
				}),
			);
		} catch {
			throw new PluginError("TRANSIENT");
		}
	});
}

export interface GmailMessagePageData {
	readonly messages: readonly { readonly providerId: string; readonly threadId: string }[];
	readonly nextPageToken?: string;
	readonly resultSizeEstimate?: number;
	readonly bytesRead: number;
}

function messagePageToken(value: unknown): string {
	if (typeof value !== "string" || value.length > 2048 || !/^[!-~]+$/.test(value))
		throw new Error();
	return value;
}

/** One default-scope provider page, not a mailbox snapshot, checkpoint or completed rescan. */
export function fetchGmailMessagePageData(
	context: PluginContext,
	options: {
		readonly maxResults?: number;
		readonly pageToken?: string;
		readonly maxBytes?: number;
		/** Limits by date, in epoch seconds. Whether Gmail includes a limit itself isn't documented. */
		readonly after?: number;
		readonly before?: number;
	} = {},
): Promise<GmailMessagePageData> {
	let maxResults: number,
		maximum: number,
		pageToken: string | undefined,
		search: string | undefined;
	try {
		const settings = historyRecord(copyHistoryData(options), [
			"maxResults",
			"pageToken",
			"maxBytes",
			"after",
			"before",
		]);
		const requested = Object.hasOwn(settings, "maxResults") ? settings.maxResults : 500;
		const bytes = Object.hasOwn(settings, "maxBytes") ? settings.maxBytes : MAX_METADATA_BYTES;
		if (
			typeof requested !== "number" ||
			!Number.isSafeInteger(requested) ||
			requested < 1 ||
			requested > 500
		)
			throw new Error();
		if (
			typeof bytes !== "number" ||
			!Number.isSafeInteger(bytes) ||
			bytes < 0 ||
			bytes > MAX_METADATA_BYTES
		)
			throw new Error();
		maxResults = requested;
		maximum = bytes;
		if (Object.hasOwn(settings, "pageToken")) pageToken = messagePageToken(settings.pageToken);
		if (Object.hasOwn(settings, "after") || Object.hasOwn(settings, "before"))
			search = gmailDateSearch(settings.after as number, settings.before as number | undefined);
	} catch {
		return Promise.reject(new PluginError("INVALID_INPUT"));
	}
	if (maximum === 0) return Promise.reject(new PluginError("QUOTA_EXCEEDED"));
	const url = new URL(`${GMAIL_API_BASE}/messages`);
	url.searchParams.set("maxResults", String(maxResults));
	if (search !== undefined) url.searchParams.set("q", search);
	if (pageToken !== undefined) url.searchParams.set("pageToken", pageToken);
	return messagePage(context, url, maxResults, maximum);
}

/** One page of the account's sent mail; the fixed search reaches nothing else. */
export function fetchGmailSentPageData(
	context: PluginContext,
	search: string,
	pageToken?: string,
): Promise<GmailMessagePageData> {
	const maxResults = 500;
	let url: URL;
	try {
		url = gmailSentUrl(search);
		url.searchParams.set("maxResults", String(maxResults));
		if (pageToken !== undefined) url.searchParams.set("pageToken", messagePageToken(pageToken));
	} catch {
		return Promise.reject(new PluginError("INVALID_INPUT"));
	}
	return messagePage(context, url, maxResults, MAX_METADATA_BYTES);
}

function messagePage(
	context: PluginContext,
	url: URL,
	maxResults: number,
	maximum: number,
): Promise<GmailMessagePageData> {
	return operation(context, async (signal) => {
		const response = await fetchResponse(context, url, signal);
		await checked(response, signal);
		const document = await jsonDocument(response, signal, maximum);
		let data: Record<string, unknown>;
		try {
			data = historyRecord(document.data);
		} catch {
			throw new PluginError("TRANSIENT");
		}
		const values = Object.hasOwn(data, "messages") ? data.messages : [];
		if (!Array.isArray(values)) throw new PluginError("TRANSIENT");
		if (values.length > maxResults) throw new PluginError("QUOTA_EXCEEDED");
		try {
			data = historyRecord(copyHistoryData(data));
			const detached = Object.hasOwn(data, "messages") ? data.messages : [];
			if (!Array.isArray(detached)) throw new Error();
			const seen = new Set<string>();
			const messages = detached.map((item) => {
				const row = historyRecord(item);
				const providerId = gmailPathId(row.id),
					threadId = gmailPathId(row.threadId);
				if (seen.has(providerId)) throw new Error();
				seen.add(providerId);
				return Object.freeze({ providerId, threadId });
			});
			const nextPageToken = Object.hasOwn(data, "nextPageToken")
				? messagePageToken(data.nextPageToken)
				: undefined;
			const estimate = data.resultSizeEstimate;
			if (
				Object.hasOwn(data, "resultSizeEstimate") &&
				(typeof estimate !== "number" || !Number.isSafeInteger(estimate) || estimate < 0)
			)
				throw new Error();
			return Object.freeze({
				messages: Object.freeze(messages),
				...(nextPageToken === undefined ? {} : { nextPageToken }),
				...(estimate === undefined ? {} : { resultSizeEstimate: estimate as number }),
				bytesRead: document.bytesRead,
			});
		} catch {
			throw new PluginError("TRANSIENT");
		}
	});
}
