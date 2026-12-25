import { HOST_MAX_FRAME_BYTES } from "@draftyak/protocol/host-channel";
import { ProviderId } from "@draftyak/protocol/normalized-change";
import { PluginError } from "@draftyak/sdk";

export const GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
/** The one request the hub's Gmail renderer writes: a media upload that carries the reply thread. */
export const GMAIL_SEND_URL =
	"https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart";
export const GMAIL_JSON_MAX_CHUNKS = 8_192;
// The first-party SDK adds the JSON-RPC id, server info and fixed tool-result wrapper.
export const MAX_RESULT_BYTES: number = HOST_MAX_FRAME_BYTES - 4_096;
const SENT_SEARCH = /^(?:after:[0-9]{1,12}|rfc822msgid:[A-Za-z0-9._+=-]+@[A-Za-z0-9.-]+)$/;
const MAX_SEARCH = 512;

/** Network path validation is stricter than the generic provider DATA schema. */
export function gmailPathId(value: unknown): string {
	const id = ProviderId.safeParse(value);
	if (!id.success || id.data === "." || id.data === "..") throw new PluginError("INVALID_INPUT");
	return id.data;
}

/** One send time or one plain Message-ID: other characters could change what the search means. */
export function isGmailSentSearch(search: unknown): search is string {
	return typeof search === "string" && search.length <= MAX_SEARCH && SENT_SEARCH.test(search);
}

/** Sent mail that matches one search, wherever its owner has moved it since. */
export function gmailSentUrl(search: string): URL {
	if (!isGmailSentSearch(search)) throw new PluginError("INVALID_INPUT");
	const url = new URL(`${GMAIL_API_BASE}/messages`);
	url.searchParams.set("q", `in:sent ${search}`);
	url.searchParams.set("includeSpamTrash", "true");
	return url;
}

/** Mail by its date in epoch seconds: Gmail reads a calendar date as midnight Pacific time. */
export function gmailDateSearch(after: number, before?: number): string {
	for (const seconds of before === undefined ? [after] : [after, before])
		if (!Number.isSafeInteger(seconds) || seconds < 0) throw new PluginError("INVALID_INPUT");
	return `after:${after}${before === undefined ? "" : ` before:${before}`}`;
}

/** A thread's messages without their content. */
export function gmailThreadUrl(value: unknown): URL {
	const url = new URL(`${GMAIL_API_BASE}/threads/${encodeURIComponent(gmailPathId(value))}`);
	url.searchParams.set("format", "minimal");
	return url;
}

/**
 * A message without its headers, with them, or as it was sent. Senders decide how many headers
 * there are, so a read that can do without them leaves them out.
 */
export function gmailMessageUrl(value: unknown, format: "minimal" | "metadata" | "raw"): URL {
	const id = gmailPathId(value);
	if (format !== "minimal" && format !== "metadata" && format !== "raw")
		throw new PluginError("INVALID_INPUT");
	const url = new URL(`${GMAIL_API_BASE}/messages/${encodeURIComponent(id)}`);
	url.searchParams.set("format", format);
	return url;
}
