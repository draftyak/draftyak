import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { Cursor, channelV1, type SyncPage, SyncRequest } from "@draftyak/protocol/channel-v1";
import { canonicalize } from "@draftyak/protocol/jcs";
import { type EmailMessageChange, MAX_CHANGES } from "@draftyak/protocol/normalized-change";
import { type PluginContext, PluginError } from "@draftyak/sdk";
import { gmailPathId, MAX_RESULT_BYTES } from "../boundary.ts";
import {
	fetchGmailMessagePageData,
	fetchGmailMetadata,
	fetchGmailProfilePosition,
	type GmailMessagePageData,
	type GmailMetadataResult,
} from "../read.ts";
import { gmailHistoryCursor } from "../sync-history.ts";
import { copyHistoryData, historyDecimal, historyRecord } from "./page.ts";

export type GmailInitialRequest = Extract<SyncRequest, { readonly mode: "initial" | "resync" }>;
export interface GmailInitialOptions {
	/** Combined list/metadata wire-byte limit. The profile read has its own existing 4MiB cap. */
	readonly maxBytes?: number;
}
/** How far a listing got. It goes back in time, one window of whole seconds after the other. */
interface Place {
	/** The mailbox position before the first list, where the changes go on from once all is listed. */
	readonly historyId: string;
	/** The end of the first window, which has no upper limit: newer mail than expected counts too. */
	readonly top: number;
	/** The end of the window at hand, in epoch seconds, and its length. */
	readonly before: number;
	readonly seconds: number;
	/** The last message of the window that is done, or "". They go by id, from the highest down. */
	readonly done: string;
}

const PREFIX = "gi1.w.";
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_SECONDS = 9_999_999_999;
/** The mail of one more day is looked at, so that no rounding at Gmail can hide the oldest. */
const EXTRA_SECONDS = 86_400;
/** What one page reads at most. The hub allows two such pages a minute. */
const MAX_LISTS = 8;
const MAX_READS = 55;
/** A slow connection gets a shorter page instead of none before the host gives up. */
const PAGE_MS = 60_000;
/** The rest of the frame is for the cursor and the names around it. */
const MAX_CHANGE_BYTES = MAX_RESULT_BYTES - 8_192;
// Integrity bookkeeping for untrusted DATA, not authentication or scan authority.
const digest = (value: string): string =>
	createHash("sha256").update("gmail-initial-data-v1\0").update(value).digest("base64url");

function live(context: PluginContext): void {
	if (context.signal.aborted) throw new PluginError("TRANSIENT");
}
function expired(): never {
	throw new PluginError("CURSOR_EXPIRED");
}
function requestData(value: GmailInitialRequest): GmailInitialRequest {
	try {
		const parsed = SyncRequest.safeParse(copyHistoryData(value));
		if (!parsed.success || parsed.data.mode === "delta") throw new Error();
		return Object.freeze({
			mode: parsed.data.mode,
			since: parsed.data.since,
			...(parsed.data.cursor === undefined ? {} : { cursor: parsed.data.cursor }),
		});
	} catch {
		throw new PluginError("INVALID_INPUT");
	}
}
function byteLimit(options: GmailInitialOptions): number {
	try {
		const settings = historyRecord(copyHistoryData(options), ["maxBytes"]);
		const bytes = Object.hasOwn(settings, "maxBytes") ? settings.maxBytes : MAX_BYTES;
		if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_BYTES)
			throw new Error();
		return bytes;
	} catch {
		throw new PluginError("INVALID_INPUT");
	}
}
/** The first second to look at. The listing is over once a window has reached it. */
const oldest = (since: number): number => Math.max(1, Math.floor(since / 1_000) - EXTRA_SECONDS);

function encode({ mode, since }: GmailInitialRequest, place: Place): string {
	const { before, done, historyId, seconds, top } = place;
	const json = canonicalize([mode, since, historyId, top, before, seconds, done]);
	const value = `${PREFIX}${Buffer.from(json, "utf8").toString("base64url")}.${digest(json)}`;
	if (!Cursor.safeParse(value).success) throw new PluginError("TRANSIENT");
	return value;
}
function continuation(request: GmailInitialRequest, cursor: string): Place {
	try {
		const [encoded, stamp, ...rest] = cursor.slice(PREFIX.length).split(".");
		if (!cursor.startsWith(PREFIX) || !encoded || rest.length !== 0) expired();
		const bytes = Buffer.from(encoded, "base64url");
		const json = bytes.toString("utf8");
		if (!isUtf8(bytes) || digest(json) !== stamp) expired();
		const data = copyHistoryData(JSON.parse(json));
		if (!Array.isArray(data) || data.length !== 7) expired();
		const [mode, since, historyId, top, before, seconds, done] = data;
		if (mode !== request.mode || since !== request.since) expired();
		for (const value of [top, before, seconds])
			if (!Number.isSafeInteger(value) || value < 1 || value > MAX_SECONDS) expired();
		if (before > top || before <= oldest(request.since)) expired();
		if (done !== "") gmailPathId(done);
		const place = { historyId: historyDecimal(historyId), top, before, seconds, done };
		if (encode(request, place) !== cursor) expired();
		return Object.freeze(place);
	} catch {
		return expired();
	}
}

/** Another try at a window that holds more than one list can: half of it, or a later end. */
function narrower(place: Place, seconds: number, first: number): Place {
	if (seconds > 1) return { ...place, seconds: Math.ceil(seconds / 2) };
	// Gmail has newer mail than the clock allows for.
	const top = Math.min(MAX_SECONDS, 2 * place.top - first);
	if (top === place.top) throw new PluginError("QUOTA_EXCEEDED");
	return { ...place, top, before: top, seconds: top - first, done: "" };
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
 * A page of the messages since `request.since`, the newest first. Gmail's own page tokens shift
 * with every change to the mailbox and end at an unknown time. Each page asks for a span of time
 * instead, short enough for one list, so it can be asked for again at any time. What comes or goes
 * meanwhile is among the changes after the listing's first position. Neither `more:false` nor that
 * position certifies a mailbox snapshot or an authorized scan.
 */
export async function syncGmailInitial(
	context: PluginContext,
	request: GmailInitialRequest,
	options: GmailInitialOptions = {},
): Promise<SyncPage> {
	const input = requestData(request),
		first = oldest(input.since);
	let place = input.cursor === undefined ? undefined : continuation(input, input.cursor);
	let begun = place;
	let remaining = byteLimit(options);
	if (remaining === 0) throw new PluginError("QUOTA_EXCEEDED");
	const end = performance.now() + PAGE_MS;
	const changes: EmailMessageChange[] = [];
	const read = new Set<string>();
	let lists = 0,
		size = 0;
	const late = (): boolean => place !== begun && performance.now() >= end;
	const charge = (bytes: number): void => {
		if (!Number.isSafeInteger(bytes) || bytes < 0) throw new PluginError("TRANSIENT");
		if (bytes > remaining) throw new PluginError("QUOTA_EXCEEDED");
		remaining -= bytes;
	};
	const answer = (at: Place): SyncPage => {
		const more = at.before > first;
		const cursor = more ? encode(input, at) : gmailHistoryCursor(at.historyId);
		const result: SyncPage = Object.freeze({ changes: Object.freeze(changes), cursor, more });
		if (!channelV1.tools.channel_sync.output.safeParse(result).success)
			throw new PluginError("TRANSIENT");
		return result;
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
	const window = async (at: Place): Promise<boolean> => {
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
			if (read.size === MAX_READS || late()) return false;
			if (remaining === 0) throw new PluginError("QUOTA_EXCEEDED");
			const result = await metadata(context, providerId, remaining);
			live(context);
			if (result !== undefined) {
				const { bytesRead, message } = result;
				charge(bytesRead);
				if (message.threadId !== threadId || message.raw !== undefined)
					throw new PluginError("TRANSIENT");
				if (message.internalDate >= input.since) {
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
		live(context);
		if (place === undefined) {
			const profile = await fetchGmailProfilePosition(context);
			live(context);
			const historyId = historyDecimal(profile.historyId);
			if (!Number.isSafeInteger(profile.bytesRead) || profile.bytesRead < 0)
				throw new PluginError("TRANSIENT");
			if (profile.bytesRead > MAX_BYTES) throw new PluginError("QUOTA_EXCEEDED");
			const top = Math.max(first + 1, Math.floor(Date.now() / 1_000));
			place = begun = { historyId, top, before: top, seconds: top - first, done: "" };
		}
		while (place.before > first && (await window(place)));
		return answer(place);
	} catch (error) {
		if (context.signal.aborted) throw new PluginError("TRANSIENT");
		// What was read before a refusal counts; the next page meets the refusal again.
		if (place !== undefined && place !== begun) return answer(place);
		if (error instanceof PluginError) throw error;
		throw new PluginError("TRANSIENT");
	}
}
