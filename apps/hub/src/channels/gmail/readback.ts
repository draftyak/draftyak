import { canonicalAddress } from "@draftyak/mime";
import { UtcMs } from "@draftyak/protocol/scalars";
import { GMAIL_SEARCH_PAGE } from "./readback-http.ts";
import type { GmailFile } from "./send-evidence.ts";

const PROVIDER_ID = /^[!-~]{1,256}$/;
const PAGE_TOKEN = /^[!-~]{1,1024}$/;
const INTERNAL_DATE = /^(?:0|[1-9][0-9]{0,12})$/;
const BASE64URL = /^[A-Za-z0-9_-]*={0,2}$/;
const MAX_LABELS = 256;
const MAX_HEADERS = 1_024;
const MAX_HEADER_CHARS = 65_536;
const MAX_ADDRESSES = 500;
const MAX_THREAD_MESSAGES = 1_000;
const MAX_PARTS = 100;
const MAX_PART_DEPTH = 4;

/** What a reader sees of a message: its first text that is no file, and its files. */
export interface GmailContent {
	readonly text: string;
	readonly files: readonly GmailFile[];
}
/** One message as Gmail describes it. Everything in it came from the mailbox and is untrusted. */
export interface GmailMessageFacts {
	readonly id: string;
	readonly threadId: string;
	readonly labelIds: readonly string[];
	/** Gmail's own digits, as the scheduler's watermark reads them. */
	readonly internalDate: string;
	header(name: string): readonly string[];
	/** Undefined when any of it can't be read, such as a text that Gmail only delivers on its own. */
	content(): GmailContent | undefined;
}
export interface GmailSearchPage {
	readonly ids: readonly string[];
	readonly nextPageToken: string | undefined;
}

function unreadable(): never {
	throw new TypeError("Unreadable Gmail answer");
}
/** Undefined for anything that isn't one complete, well-formed answer. */
function decoded<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch {
		return undefined;
	}
}
function member(value: unknown, key: string): unknown {
	if (value === null || typeof value !== "object" || Array.isArray(value)) unreadable();
	return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}
function text(value: unknown, form: RegExp | undefined, limit: number): string {
	return typeof value === "string" && value.length <= limit && (form?.test(value) ?? true)
		? value
		: unreadable();
}
function list(value: unknown, limit: number): readonly unknown[] {
	if (value === undefined) return [];
	return Array.isArray(value) && value.length <= limit ? value : unreadable();
}
const idOf = (value: unknown, key: string): string => text(member(value, key), PROVIDER_ID, 256);
function distinct(ids: readonly string[]): readonly string[] {
	return new Set(ids).size === ids.length ? Object.freeze(ids) : unreadable();
}

function plainText(body: unknown): string {
	const encoded = member(body, "data");
	if (encoded === undefined && member(body, "size") !== 0) unreadable();
	return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
		Buffer.from(text(encoded ?? "", BASE64URL, Number.POSITIVE_INFINITY), "base64url"),
	);
}
function contentOf(payload: unknown): GmailContent {
	const files: GmailFile[] = [];
	let first: string | undefined,
		parts = 0;
	const visit = (part: unknown, depth: number): void => {
		if (depth > MAX_PART_DEPTH || ++parts > MAX_PARTS) unreadable();
		const type = text(member(part, "mimeType"), undefined, 256).toLowerCase(),
			filename = text(member(part, "filename") ?? "", undefined, MAX_HEADER_CHARS),
			body = member(part, "body") ?? {};
		if (filename !== "") {
			const size = member(body, "size");
			if (!Number.isSafeInteger(size)) unreadable();
			files.push({ filename, size: Number(size) });
			return;
		}
		const children = list(member(part, "parts"), MAX_PARTS);
		// Parts nested deeper than the hub asks for are missing from the answer.
		if (type.startsWith("multipart/") && children.length === 0) unreadable();
		if (type === "text/plain") first ??= plainText(body);
		for (const child of children) visit(child, depth + 1);
	};
	visit(payload, 1);
	return first === undefined ? unreadable() : { text: first, files };
}
function message(value: unknown): GmailMessageFacts {
	const id = idOf(value, "id"),
		threadId = idOf(value, "threadId"),
		labelIds = distinct(
			list(member(value, "labelIds"), MAX_LABELS).map((label) => text(label, PROVIDER_ID, 256)),
		),
		internalDate = text(member(value, "internalDate"), INTERNAL_DATE, 13),
		payload = member(value, "payload") ?? {},
		headers = Map.groupBy(
			list(member(payload, "headers"), MAX_HEADERS).map((header) => ({
				name: text(member(header, "name"), undefined, 1_024).toLowerCase(),
				value: text(member(header, "value"), undefined, MAX_HEADER_CHARS),
			})),
			({ name }) => name,
		);
	UtcMs.parse(Number(internalDate));
	return Object.freeze({
		id,
		threadId,
		labelIds,
		internalDate,
		header: (name: string) => (headers.get(name.toLowerCase()) ?? []).map((row) => row.value),
		content: () => decoded(() => contentOf(payload)),
	});
}

export const decodeGmailMessage = (json: unknown, id: string): GmailMessageFacts | undefined =>
	decoded(() => {
		const facts = message(json);
		return facts.id === id ? facts : unreadable();
	});

/** Every message of one thread, or undefined when any of them can't be read. */
export const decodeGmailThread = (
	json: unknown,
	threadId: string,
): readonly GmailMessageFacts[] | undefined =>
	decoded(() => {
		const messages = list(member(json, "messages"), MAX_THREAD_MESSAGES).map(message);
		distinct(messages.map(({ id }) => id));
		return member(json, "id") === threadId &&
			messages.length > 0 &&
			messages.every((row) => row.threadId === threadId)
			? Object.freeze(messages)
			: unreadable();
	});

export const decodeGmailSearchPage = (json: unknown): GmailSearchPage | undefined =>
	decoded(() => {
		const next = member(json, "nextPageToken");
		return Object.freeze({
			ids: distinct(
				list(member(json, "messages"), GMAIL_SEARCH_PAGE).map((row) => idOf(row, "id")),
			),
			nextPageToken: next === undefined ? undefined : text(next, PAGE_TOKEN, 1_024),
		});
	});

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
