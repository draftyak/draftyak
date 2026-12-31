import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { Cursor, channelV1, type SyncPage, SyncRequest } from "@draftyak/protocol/channel-v1";
import { canonicalize } from "@draftyak/protocol/jcs";
import { type PluginContext, PluginError } from "@draftyak/sdk";
import { fetchGmailProfilePosition } from "../read.ts";
import { gmailListedCursor } from "../sync-history.ts";
import { lookFrom, planLook } from "./look.ts";
import { copyHistoryData, historyDecimal, historyRecord } from "./page.ts";
import {
	checkPlace,
	type GmailPlace,
	MAX_PAGE_BYTES,
	MAX_SECONDS,
	PAGE_MS,
	readWindows,
	startPlace,
} from "./windows.ts";

export type GmailInitialRequest = Extract<SyncRequest, { readonly mode: "initial" | "resync" }>;
export interface GmailInitialOptions {
	/** Combined list/metadata wire-byte limit. The profile read has its own existing 4MiB cap. */
	readonly maxBytes?: number;
}
interface Place extends GmailPlace {
	/** The mailbox position before the first list, where the changes go on from once all is listed. */
	readonly historyId: string;
	/** Where a second look begins, in epoch seconds, or 0 until some mail tells Gmail's time. */
	readonly look: number;
}

const PREFIX = "gi1.w.";
/** The mail of one more day is looked at, so that no rounding at Gmail can hide the oldest. */
const EXTRA_SECONDS = 86_400;
/** What one page reads at most. The hub allows two such pages a minute. */
const MAX_READS = 55;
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
		const bytes = Object.hasOwn(settings, "maxBytes") ? settings.maxBytes : MAX_PAGE_BYTES;
		if (
			typeof bytes !== "number" ||
			!Number.isSafeInteger(bytes) ||
			bytes < 0 ||
			bytes > MAX_PAGE_BYTES
		)
			throw new Error();
		return bytes;
	} catch {
		throw new PluginError("INVALID_INPUT");
	}
}
/** The first second to look at. The listing is over once a window has reached it. */
const oldest = (since: number): number => Math.max(1, Math.floor(since / 1_000) - EXTRA_SECONDS);

function encode({ mode, since }: GmailInitialRequest, place: Place): string {
	const { before, done, historyId, look, seconds, top } = place;
	const json = canonicalize([mode, since, historyId, top, before, seconds, done, look]);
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
		if (!Array.isArray(data) || data.length !== 8) expired();
		const [mode, since, historyId, top, before, seconds, done, look] = data;
		if (mode !== request.mode || since !== request.since) expired();
		if (!Number.isSafeInteger(look) || look < 0 || look > MAX_SECONDS) expired();
		const place = { historyId: historyDecimal(historyId), top, before, seconds, done, look };
		checkPlace(place, oldest(request.since));
		if (encode(request, place) !== cursor) expired();
		return Object.freeze(place);
	} catch {
		return expired();
	}
}

/**
 * A page of the messages since `request.since`, the newest first. What comes or goes meanwhile is
 * among the changes after the listing's first position, and a second look finds what came just
 * before it. Neither `more:false` nor that position certifies a mailbox snapshot or an authorized
 * scan.
 */
export async function syncGmailInitial(
	context: PluginContext,
	request: GmailInitialRequest,
	options: GmailInitialOptions = {},
): Promise<SyncPage> {
	const input = requestData(request),
		first = oldest(input.since);
	let place = input.cursor === undefined ? undefined : continuation(input, input.cursor);
	const maxBytes = byteLimit(options);
	if (maxBytes === 0) throw new PluginError("QUOTA_EXCEEDED");
	const end = performance.now() + PAGE_MS;
	const clock = (): number => Math.floor(Date.now() / 1_000);
	try {
		live(context);
		if (place === undefined) {
			const profile = await fetchGmailProfilePosition(context);
			live(context);
			const historyId = historyDecimal(profile.historyId);
			if (!Number.isSafeInteger(profile.bytesRead) || profile.bytesRead < 0)
				throw new PluginError("TRANSIENT");
			if (profile.bytesRead > MAX_PAGE_BYTES) throw new PluginError("QUOTA_EXCEEDED");
			place = { historyId, look: 0, ...startPlace(first, clock()) };
		}
		const now = clock();
		const span = { first, since: input.since, maxReads: MAX_READS, maxBytes, end };
		const { changes, newest, place: reached } = await readWindows(context, place, span);
		const at: Place = { ...place, ...reached };
		const look = at.look || (newest && lookFrom(newest, now));
		const more = at.before > first;
		const cursor = more
			? encode(input, { ...at, look })
			: gmailListedCursor(at.historyId, planLook(look || first, Math.min(at.top, now)));
		const result: SyncPage = Object.freeze({ changes, cursor, more });
		if (!channelV1.tools.channel_sync.output.safeParse(result).success)
			throw new PluginError("TRANSIENT");
		return result;
	} catch (error) {
		if (context.signal.aborted) throw new PluginError("TRANSIENT");
		if (error instanceof PluginError) throw error;
		throw new PluginError("TRANSIENT");
	}
}
