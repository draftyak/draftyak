import { canonicalize } from "@draftyak/protocol/jcs";
import { type EmailMessageChange, MAX_CHANGES } from "@draftyak/protocol/normalized-change";
import { type PluginContext, PluginError } from "@draftyak/sdk";
import { gmailPathId, MAX_RESULT_BYTES } from "../boundary.ts";
import {
	fetchGmailMessagePageData,
	fetchGmailMetadata,
	type GmailMessagePageData,
	type GmailMetadataResult,
} from "../read.ts";

/** How far a listing got. It goes back in time, one window of whole seconds after the other. */
export interface GmailPlace {
	/** The end of the first window, which has no upper limit: newer mail than expected counts too. */
	readonly top: number;
	/** The end of the window at hand, in epoch seconds, and its length. */
	readonly before: number;
	readonly seconds: number;
	/** The last message of the window that is done, or "". They go by id, from the highest down. */
	readonly done: string;
}
/** What is listed, and how much of it one page may hold. */
export interface GmailSpan {
	/** The first second to look at. The listing is over once a window has reached it. */
	readonly first: number;
	/** Older mail is left out, by its time in milliseconds. */
	readonly since: number;
	readonly maxReads: number;
	readonly maxBytes: number;
	/** When the page ends on a slow connection, by `performance.now()`. */
	readonly end: number;
}
export interface GmailWindows {
	readonly changes: readonly EmailMessageChange[];
	readonly place: GmailPlace;
	/** The date of the newest mail that was read, in epoch seconds, or 0. */
	readonly newest: number;
}

export const MAX_SECONDS = 9_999_999_999;
/** A slow connection gets a shorter page instead of none before the host gives up. */
export const PAGE_MS = 60_000;
export const MAX_PAGE_BYTES: number = 4 * 1024 * 1024;
const MAX_LISTS = 8;
/** The rest of the frame is for the cursor and the names around it. */
const MAX_CHANGE_BYTES = MAX_RESULT_BYTES - 8_192;

function live(context: PluginContext): void {
	if (context.signal.aborted) throw new PluginError("TRANSIENT");
}

/** The start of a listing: one window for all the time since `first`. */
export function startPlace(first: number, now: number): GmailPlace {
	const top = Math.max(first + 1, now);
	return { top, before: top, seconds: top - first, done: "" };
}

/** Refuses a place that a listing since `first` can't have reached. */
export function checkPlace({ before, done, seconds, top }: GmailPlace, first: number): void {
	for (const value of [top, before, seconds])
		if (!Number.isSafeInteger(value) || value < 1 || value > MAX_SECONDS) throw new Error();
	if (before > top || before <= first) throw new Error();
	if (done !== "") gmailPathId(done);
}

/** Another try at a window that holds more than one list can: half of it, or a later end. */
function narrower(place: GmailPlace, seconds: number, first: number): GmailPlace {
	if (seconds > 1) return { ...place, seconds: Math.ceil(seconds / 2) };
	// Gmail has newer mail than the clock allows for.
	const top = Math.min(MAX_SECONDS, 2 * place.top - first);
	if (top === place.top) throw new PluginError("QUOTA_EXCEEDED");
	return startPlace(first, top);
}

/** Undefined when Gmail no longer has the message; the changes say so too. */
async function metadata(
	context: PluginContext,
	providerId: string,
	maxBytes: number,
): Promise<GmailMetadataResult | undefined> {
	try {
		return await fetchGmailMetadata(context, { kind: "email", providerId }, { maxBytes });
	} catch (error) {
		if (error instanceof PluginError && error.result.code === "NOT_FOUND") return undefined;
		throw error;
	}
}

/**
 * Lists the mail of a span of time from `begun` on, the newest first, as far as one page goes.
 * Gmail's own page tokens shift with every change to the mailbox and end at an unknown time. Each
 * page asks for a span of time instead, short enough for one list, so it can be asked for again at
 * any time.
 */
export async function readWindows(
	context: PluginContext,
	begun: GmailPlace,
	{ end, first, maxBytes, maxReads, since }: GmailSpan,
): Promise<GmailWindows> {
	const changes: EmailMessageChange[] = [];
	const read = new Set<string>();
	let place = begun,
		remaining = maxBytes,
		lists = 0,
		size = 0,
		newest = 0;
	const late = (): boolean => place !== begun && performance.now() >= end;
	const charge = (bytes: number): void => {
		if (!Number.isSafeInteger(bytes) || bytes < 0) throw new PluginError("TRANSIENT");
		if (bytes > remaining) throw new PluginError("QUOTA_EXCEEDED");
		remaining -= bytes;
	};
	/** The messages of a span with or without an end; undefined if one list can't hold them. */
	const list = async (from: number, to?: number) => {
		const found: GmailMessagePageData["messages"][number][] = [];
		let pageToken: string | undefined;
		do {
			if (lists === MAX_LISTS || late()) throw new PluginError("QUOTA_EXCEEDED");
			lists++;
			const page: GmailMessagePageData = await fetchGmailMessagePageData(context, {
				maxResults: MAX_CHANGES,
				maxBytes: remaining,
				after: from - 1,
				...(to === undefined ? {} : { before: to + 1 }),
				...(pageToken === undefined ? {} : { pageToken }),
			});
			live(context);
			charge(page.bytesRead);
			pageToken = page.nextPageToken;
			// No span is shorter than a second, so only there the rest needs Gmail's own pages.
			if (pageToken !== undefined && (to === undefined || to - from > 1)) return undefined;
			found.push(...page.messages);
		} while (pageToken !== undefined);
		return found;
	};
	/** Goes on with one window; false once the page is full. */
	const window = async (at: GmailPlace): Promise<boolean> => {
		const from = Math.max(first, at.before - at.seconds),
			seconds = at.before - from;
		const found = await list(from, at.before === at.top ? undefined : at.before);
		if (found === undefined) {
			place = narrower(at, seconds, first);
			return true;
		}
		const left = found
			.filter(({ providerId: id }) => (at.done === "" || id < at.done) && !read.has(id))
			.sort((a, b) => (a.providerId < b.providerId ? 1 : -1));
		for (const { providerId, threadId } of left) {
			if (read.size === maxReads || late()) return false;
			if (remaining === 0) throw new PluginError("QUOTA_EXCEEDED");
			const result = await metadata(context, providerId, remaining);
			live(context);
			if (result !== undefined) {
				const { bytesRead, message } = result;
				charge(bytesRead);
				if (message.threadId !== threadId || message.raw !== undefined)
					throw new PluginError("TRANSIENT");
				newest = Math.max(newest, Math.floor(message.internalDate / 1_000));
				if (message.internalDate >= since) {
					size += Buffer.byteLength(canonicalize(message)) + 1;
					if (size > MAX_CHANGE_BYTES) return false;
					changes.push(message);
				}
			}
			read.add(providerId);
			place = { ...at, done: providerId };
		}
		const next = found.length * 4 > MAX_CHANGES ? seconds : seconds * 2;
		place = {
			...at,
			before: from,
			seconds: Math.max(1, Math.min(next, from - first)),
			done: "",
		};
		return true;
	};
	try {
		while (place.before > first && (await window(place)));
	} catch (error) {
		// What was read before a refusal counts; the next page meets the refusal again.
		if (context.signal.aborted || place === begun) throw error;
	}
	return { changes: Object.freeze(changes), newest, place };
}
