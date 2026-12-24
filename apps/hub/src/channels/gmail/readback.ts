import { canonicalAddress } from "@draftyak/mime";
import { UtcMs } from "@draftyak/protocol/scalars";
import { GMAIL_SEARCH_PAGE, type GmailReader } from "./readback-http.ts";
import {
	captureGmailSentReference,
	type GmailSends,
	type GmailSentReference,
	MAX_GMAIL_LABELS,
} from "./sent-evidence.ts";

const PROVIDER_ID = /^[!-~]{1,256}$/;
const PAGE_TOKEN = /^[!-~]{1,1024}$/;
const INTERNAL_DATE = /^(?:0|[1-9][0-9]{0,12})$/;
const MAX_HEADERS = 256;
const MAX_HEADER_CHARS = 65_536;
const MAX_ADDRESSES = 500;
const MAX_THREAD_MESSAGES = 1_000;
const MAX_PARTS = 100;
const MAX_PART_DEPTH = 4;
const BASE64URL = /^[A-Za-z0-9_-]*={0,2}$/;

type Data = Readonly<Record<string, unknown>>;
/** One message as Gmail describes it. Everything in it came from the mailbox and is untrusted. */
export interface GmailMessageFacts {
	readonly id: string;
	readonly threadId: string;
	readonly labelIds: readonly string[];
	/** Gmail's own digits, as the scheduler's watermark reads them. */
	readonly internalDate: string;
	header(name: string): readonly string[];
	/** The first text part that is not a file, or undefined when there is none to read. */
	text(): string | undefined;
}
export interface GmailSearchPage {
	readonly rows: readonly { readonly id: string; readonly threadId: string }[];
	readonly nextPageToken: string | null;
}

const data = (value: unknown): Data | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Data)
		: undefined;
const own = (value: Data | undefined, key: string): unknown =>
	value !== undefined && Object.hasOwn(value, key) ? value[key] : undefined;
const providerId = (value: unknown): string | undefined =>
	typeof value === "string" && PROVIDER_ID.test(value) ? value : undefined;
const pageToken = (value: unknown): string | undefined =>
	typeof value === "string" && PAGE_TOKEN.test(value) ? value : undefined;

/** Mail Gmail itself sent. A draft or a message scheduled in Gmail is not sent yet. */
export const isGmailSentMail = (labelIds: readonly string[]): boolean =>
	labelIds.includes("SENT") && !labelIds.includes("DRAFT") && !labelIds.includes("SCHEDULED");

function labels(value: unknown): readonly string[] | undefined {
	if (value === undefined) return Object.freeze([]);
	if (!Array.isArray(value) || value.length > MAX_GMAIL_LABELS) return undefined;
	const list: string[] = [];
	for (const item of value) {
		const label = providerId(item);
		if (label === undefined || list.includes(label)) return undefined;
		list.push(label);
	}
	return Object.freeze(list);
}

function headerMap(value: unknown): ReadonlyMap<string, readonly string[]> | undefined {
	const found = new Map<string, string[]>();
	if (value === undefined) return found;
	if (!Array.isArray(value) || value.length > MAX_HEADERS) return undefined;
	for (const item of value) {
		const name = own(data(item), "name"),
			text = own(data(item), "value");
		if (typeof name !== "string" || typeof text !== "string" || text.length > MAX_HEADER_CHARS)
			return undefined;
		const key = name.toLowerCase();
		found.set(key, [...(found.get(key) ?? []), text]);
	}
	return found;
}

function plainText(payload: Data | undefined): string | undefined {
	let parts = 0;
	const visit = (part: Data | undefined, depth: number): string | undefined => {
		if (part === undefined || depth > MAX_PART_DEPTH || ++parts > MAX_PARTS) return undefined;
		const type = own(part, "mimeType");
		if (typeof type === "string" && type.toLowerCase() === "text/plain" && !own(part, "filename")) {
			const encoded = own(data(own(part, "body")), "data") ?? "";
			if (typeof encoded !== "string" || !BASE64URL.test(encoded)) return undefined;
			try {
				return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
					Buffer.from(encoded, "base64url"),
				);
			} catch {
				return undefined;
			}
		}
		const children = own(part, "parts");
		if (Array.isArray(children))
			for (const child of children) {
				const text = visit(data(child), depth + 1);
				if (text !== undefined) return text;
			}
		return undefined;
	};
	return visit(payload, 1);
}

/** Undefined for anything that is not one complete, well-formed message. */
export function decodeGmailMessage(json: unknown): GmailMessageFacts | undefined {
	const value = data(json),
		id = providerId(own(value, "id")),
		threadId = providerId(own(value, "threadId")),
		labelIds = labels(own(value, "labelIds")),
		internalDate = own(value, "internalDate"),
		payload = own(value, "payload"),
		headers = headerMap(own(data(payload), "headers"));
	if (
		id === undefined ||
		threadId === undefined ||
		labelIds === undefined ||
		headers === undefined ||
		(payload !== undefined && data(payload) === undefined) ||
		typeof internalDate !== "string" ||
		!INTERNAL_DATE.test(internalDate) ||
		!UtcMs.safeParse(Number(internalDate)).success
	)
		return undefined;
	return Object.freeze({
		id,
		threadId,
		labelIds,
		internalDate,
		header: (name: string) => headers.get(name.toLowerCase()) ?? [],
		text: () => plainText(data(payload)),
	});
}

/** Every message of one thread, or undefined when any of them can't be read. */
export function decodeGmailThread(
	json: unknown,
	threadId: string,
): readonly GmailMessageFacts[] | undefined {
	const value = data(json),
		rows = own(value, "messages");
	if (
		own(value, "id") !== threadId ||
		!Array.isArray(rows) ||
		rows.length < 1 ||
		rows.length > MAX_THREAD_MESSAGES
	)
		return undefined;
	const ids = new Set<string>(),
		messages: GmailMessageFacts[] = [];
	for (const row of rows) {
		const message = decodeGmailMessage(row);
		if (!message || message.threadId !== threadId || ids.has(message.id)) return undefined;
		ids.add(message.id);
		messages.push(message);
	}
	return Object.freeze(messages);
}

export function decodeGmailSearchPage(json: unknown): GmailSearchPage | undefined {
	const value = data(json),
		listed = own(value, "messages") ?? [],
		next = own(value, "nextPageToken") ?? null;
	if (
		value === undefined ||
		!Array.isArray(listed) ||
		listed.length > GMAIL_SEARCH_PAGE ||
		(next !== null && pageToken(next) === undefined)
	)
		return undefined;
	const rows: { id: string; threadId: string }[] = [];
	for (const item of listed) {
		const id = providerId(own(data(item), "id")),
			threadId = providerId(own(data(item), "threadId"));
		if (id === undefined || threadId === undefined) return undefined;
		rows.push(Object.freeze({ id, threadId }));
	}
	return Object.freeze({ rows: Object.freeze(rows), nextPageToken: next as string | null });
}

export function decodeGmailProfile(json: unknown): string | undefined {
	const address = own(data(json), "emailAddress");
	if (typeof address !== "string") return undefined;
	try {
		return canonicalAddress(address);
	} catch {
		return undefined;
	}
}

/**
 * The addresses of one address header. Only plain mailboxes are read, `a@b` or `Name <a@b>`;
 * anything else makes the whole list unreadable, because a guess must never prove a match.
 */
export function gmailAddressList(value: string): readonly string[] | undefined {
	if (value.length > MAX_HEADER_CHARS) return undefined;
	if (value.trim() === "") return Object.freeze([]);
	const addresses: string[] = [];
	let start = 0,
		open = -1,
		close = -1,
		quoted = false;
	for (let at = 0; at <= value.length; at++) {
		const char = at === value.length ? "," : value[at],
			inside = open >= 0 && close < 0;
		if (quoted) {
			if (at === value.length) return undefined;
			if (char === "\\") at++;
			else if (char === '"') quoted = false;
		} else if (char === '"') quoted = true;
		else if (char === "<") {
			if (open >= 0) return undefined;
			open = at;
		} else if (char === ">") {
			if (!inside) return undefined;
			close = at;
		} else if (inside) {
			if (at === value.length) return undefined;
		} else if (char === ":" || char === ";" || char === "(" || char === ")") return undefined;
		else if (char === ",") {
			if (addresses.length === MAX_ADDRESSES) return undefined;
			if (open >= 0 && value.slice(close + 1, at).trim() !== "") return undefined;
			try {
				const address = open < 0 ? value.slice(start, at) : value.slice(open + 1, close);
				addresses.push(canonicalAddress(address.trim()));
			} catch {
				return undefined;
			}
			start = at + 1;
			open = close = -1;
		}
	}
	return quoted ? undefined : Object.freeze(addresses);
}

/** What Gmail filed for a message it has sent, or undefined when this isn't sent mail. */
export function gmailSentReference(message: GmailMessageFacts): GmailSentReference | undefined {
	const [messageId, ...others] = message.header("Message-ID");
	if (messageId === undefined || others.length > 0 || !isGmailSentMail(message.labelIds))
		return undefined;
	try {
		return captureGmailSentReference({
			providerId: message.id,
			threadId: message.threadId,
			labelIds: message.labelIds,
			messageId: messageId.trim(),
			internalDate: Number(message.internalDate),
		});
	} catch {
		return undefined;
	}
}

export type GmailReadBack =
	| { readonly state: "SENT"; readonly reference: GmailSentReference }
	/** Nothing is proven yet. The attempt stays uncertain and is matched against sent mail. */
	| { readonly state: "UNKNOWN" };

/**
 * Reads the message Gmail said it accepted and records what the mailbox really holds. The hub's
 * own request is the only source; no plugin report can stand in for it.
 */
export async function readBackGmailSend(
	services: { readonly reader: GmailReader; readonly sends: GmailSends },
	attemptId: string,
	signal: AbortSignal,
	within?: Parameters<GmailSends["settleSent"]>[3],
): Promise<GmailReadBack> {
	const { reader, sends } = services,
		opened = sends.openUncertain(attemptId),
		candidate = opened?.send.candidate;
	if (!opened || !candidate) return Object.freeze({ state: "UNKNOWN" });
	const answer = await reader.read(
			opened.send.accountId,
			{ kind: "message", id: candidate, format: "metadata" },
			signal,
			{ purpose: "claim" },
		),
		message = answer.ok ? decodeGmailMessage(answer.json) : undefined,
		reference = message?.id === candidate ? gmailSentReference(message) : undefined;
	if (!reference) return Object.freeze({ state: "UNKNOWN" });
	sends.settleSent(opened.handle, reference, "read_back", within);
	return Object.freeze({ state: "SENT", reference });
}
