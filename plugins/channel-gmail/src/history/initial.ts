import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { Cursor, channelV1, type SyncPage, SyncRequest } from "@draftyak/protocol/channel-v1";
import { HOST_MAX_FRAME_BYTES } from "@draftyak/protocol/host-channel";
import { canonicalize } from "@draftyak/protocol/jcs";
import { type EmailMessageChange, MAX_CHANGES } from "@draftyak/protocol/normalized-change";
import { type PluginContext, PluginError } from "@draftyak/sdk";
import {
	fetchGmailMessagePageData,
	fetchGmailMetadata,
	fetchGmailProfilePosition,
} from "../read.ts";
import { gmailHistoryCursor } from "../sync-history.ts";
import { copyHistoryData, historyDecimal, historyRecord } from "./page.ts";

export type GmailInitialRequest = Extract<SyncRequest, { readonly mode: "initial" | "resync" }>;
export interface GmailInitialOptions {
	/** Combined list/metadata wire-byte limit. The profile read has its own existing 4MiB cap. */
	readonly maxBytes?: number;
}
interface Continuation {
	readonly v: 1;
	readonly mode: "initial" | "resync";
	readonly since: number;
	readonly historyId: string;
	readonly pageToken: string;
	readonly seen: readonly string[];
}

interface PageSlice {
	readonly v: 2;
	readonly mode: "initial" | "resync";
	readonly since: number;
	readonly historyId: string;
	readonly pageToken: string | null;
	readonly seen: readonly string[];
	readonly offset: number;
	readonly pageDigest: string;
}

const PREFIX = "gi1.c.";
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_PAGES = 64;
const MAX_TOKEN_BYTES = 2_048;
// The first-party SDK adds the JSON-RPC id, server info and fixed tool-result wrapper.
// Measure the entire SyncPage, including its actual cursor, before that final frame check.
const MAX_PAGE_BYTES = HOST_MAX_FRAME_BYTES - 4_096;
const keys = ["v", "mode", "since", "historyId", "pageToken", "seen"] as const;
// Integrity bookkeeping for untrusted DATA, not authentication or scan authority.
const digest = (value: string): string =>
	createHash("sha256").update("gmail-initial-data-v1\0").update(value).digest("base64url");

function live(context: PluginContext): void {
	if (context.signal.aborted) throw new PluginError("TRANSIENT");
}
function expired(): never {
	throw new PluginError("CURSOR_EXPIRED");
}
function token(value: unknown): string {
	if (typeof value !== "string" || value.length > MAX_TOKEN_BYTES || !/^[!-~]+$/.test(value))
		expired();
	return value;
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
function encode(state: Continuation | PageSlice): string {
	const slice = state.v === 2;
	// The tuple leaves space for the replay offset and digest even at the legacy cursor limit.
	const json = canonicalize(
		slice
			? [
					state.mode,
					state.since,
					state.historyId,
					state.pageToken,
					state.seen,
					state.offset,
					state.pageDigest,
				]
			: state,
	);
	const value = `${slice ? "gi1.s." : PREFIX}${Buffer.from(json, "utf8").toString("base64url")}.${digest(json)}`;
	if (!Cursor.safeParse(value).success) throw new PluginError("QUOTA_EXCEEDED");
	return value;
}
function continuation(request: GmailInitialRequest): Continuation | PageSlice | undefined {
	if (request.cursor === undefined) return undefined;
	try {
		const parts = request.cursor.split(".");
		const slice = parts[1] === "s";
		if (parts.length !== 4 || parts[0] !== "gi1" || (!slice && parts[1] !== "c")) expired();
		const encoded = parts[2],
			stamp = parts[3];
		if (!encoded || !stamp || !/^[A-Za-z0-9_-]+$/.test(encoded)) expired();
		const bytes = Buffer.from(encoded, "base64url");
		if (!isUtf8(bytes) || bytes.toString("base64url") !== encoded) expired();
		const json = bytes.toString("utf8");
		const raw = copyHistoryData(JSON.parse(json));
		let data: Record<string, unknown>;
		if (slice) {
			if (!Array.isArray(raw) || raw.length !== 7) expired();
			const [mode, since, historyId, pageToken, seen, offset, pageDigest] = raw;
			data = { mode, since, historyId, pageToken, seen, offset, pageDigest };
		} else {
			data = historyRecord(raw, keys);
			if (Object.keys(data).length !== keys.length || data.v !== 1) expired();
		}
		if (
			data.mode !== request.mode ||
			data.since !== request.since ||
			!Array.isArray(data.seen) ||
			data.seen.length > MAX_PAGES - 2
		)
			expired();
		const historyId = historyDecimal(data.historyId);
		const pageToken = slice && data.pageToken === null ? null : token(data.pageToken);
		const seen = Object.freeze(
			data.seen.map((value) => {
				if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) expired();
				return value;
			}),
		);
		if (
			new Set(seen).size !== seen.length ||
			(pageToken === null ? seen.length !== 0 : seen.includes(digest(pageToken)))
		)
			expired();
		const common = { mode: request.mode, since: request.since, historyId, seen };
		let state: Continuation | PageSlice;
		if (slice) {
			const { offset, pageDigest } = data;
			if (
				typeof offset !== "number" ||
				!Number.isSafeInteger(offset) ||
				offset < 1 ||
				offset >= MAX_CHANGES ||
				typeof pageDigest !== "string" ||
				!/^[A-Za-z0-9_-]{43}$/.test(pageDigest)
			)
				expired();
			state = { v: 2, ...common, pageToken, offset, pageDigest };
		} else {
			if (pageToken === null) expired();
			state = { v: 1, ...common, pageToken };
		}
		if (digest(json) !== stamp || encode(state) !== request.cursor) expired();
		return Object.freeze(state);
	} catch {
		return expired();
	}
}

/**
 * A frame-bounded slice of one default-scope provider page of metadata DATA. Neither `more:false` nor the
 * returned provider position certifies a mailbox snapshot or an authorized scan.
 */
export async function syncGmailInitial(
	context: PluginContext,
	request: GmailInitialRequest,
	options: GmailInitialOptions = {},
): Promise<SyncPage> {
	const input = requestData(request),
		state = continuation(input);
	let remaining = byteLimit(options);
	if (remaining === 0) throw new PluginError("QUOTA_EXCEEDED");
	try {
		live(context);
		let historyId: string;
		if (state) historyId = state.historyId;
		else {
			const profile = await fetchGmailProfilePosition(context);
			live(context);
			historyId = historyDecimal(profile.historyId);
			if (!Number.isSafeInteger(profile.bytesRead) || profile.bytesRead < 0)
				throw new PluginError("TRANSIENT");
			if (profile.bytesRead > MAX_BYTES) throw new PluginError("QUOTA_EXCEEDED");
		}
		const charge = (bytes: number): void => {
			if (!Number.isSafeInteger(bytes) || bytes < 0) throw new PluginError("TRANSIENT");
			if (bytes > remaining) throw new PluginError("QUOTA_EXCEEDED");
			remaining -= bytes;
		};
		const page = await fetchGmailMessagePageData(context, {
			maxResults: MAX_CHANGES,
			maxBytes: remaining,
			...(state?.pageToken ? { pageToken: state.pageToken } : {}),
		});
		live(context);
		charge(page.bytesRead);
		const providerSuccessor = (): string => {
			if (page.nextPageToken === undefined) return gmailHistoryCursor(historyId);
			const seen = state?.pageToken ? [...state.seen, digest(state.pageToken)] : [];
			if (seen.length > MAX_PAGES - 2) throw new PluginError("QUOTA_EXCEEDED");
			if (seen.includes(digest(page.nextPageToken))) expired();
			return encode({
				v: 1,
				mode: input.mode,
				since: input.since,
				historyId,
				pageToken: page.nextPageToken,
				seen,
			});
		};
		// On a normal page the existing quota and cycle checks precede hydration. A replay
		// must identify stale DATA first, even when a new successor would overflow the ledger.
		let cursor = state?.v === 2 ? undefined : providerSuccessor();
		let more = page.nextPageToken !== undefined;
		const changes: EmailMessageChange[] = [];
		for (const ref of page.messages) {
			live(context);
			if (remaining === 0) throw new PluginError("QUOTA_EXCEEDED");
			const result = await fetchGmailMetadata(
				context,
				{ kind: "email", providerId: ref.providerId },
				{ maxBytes: remaining },
			);
			live(context);
			charge(result.bytesRead);
			if (result.message.threadId !== ref.threadId || result.message.raw !== undefined)
				throw new PluginError("TRANSIENT");
			if (result.message.internalDate >= input.since) changes.push(result.message);
		}
		live(context);
		const offset = state?.v === 2 ? state.offset : 0;
		// A cold replay may proceed only on the same references and filtered normalized DATA. The provider
		// may issue a new token for the same successor on every read, so only its presence is compared.
		const fingerprint = () =>
			digest(canonicalize([page.messages, changes, page.nextPageToken !== undefined]));
		let pageDigest: string | undefined;
		if (state?.v === 2) {
			pageDigest = fingerprint();
			if (offset >= changes.length || pageDigest !== state.pageDigest) expired();
		}
		cursor ??= providerSuccessor();
		let selected = changes.slice(offset);
		if (Buffer.byteLength(canonicalize({ changes: selected, cursor, more })) > MAX_PAGE_BYTES) {
			const slice = {
				v: 2,
				mode: input.mode,
				since: input.since,
				historyId,
				pageToken: state?.pageToken ?? null,
				seen: state?.seen ?? [],
				pageDigest: pageDigest ?? fingerprint(),
			} as const;
			// Budget the longest possible offset on this page. Leave one change for the successor.
			const longestCursor = encode({ ...slice, offset: changes.length - 1 });
			let bytes = Buffer.byteLength(
				canonicalize({ changes: [], cursor: longestCursor, more: true }),
			);
			let end = offset;
			for (const change of selected.slice(0, -1)) {
				const nextBytes = Buffer.byteLength(canonicalize(change)) + (end > offset ? 1 : 0);
				if (bytes + nextBytes > MAX_PAGE_BYTES) break;
				bytes += nextBytes;
				end++;
			}
			if (end === offset) throw new PluginError("QUOTA_EXCEEDED");
			cursor = encode({ ...slice, offset: end });
			more = true;
			selected = changes.slice(offset, end);
		}
		const result: SyncPage = Object.freeze({ changes: Object.freeze(selected), cursor, more });
		if (!channelV1.tools.channel_sync.output.safeParse(result).success)
			throw new PluginError("TRANSIENT");
		return result;
	} catch (error) {
		if (context.signal.aborted) throw new PluginError("TRANSIENT");
		if (error instanceof PluginError) throw error;
		throw new PluginError("TRANSIENT");
	}
}
