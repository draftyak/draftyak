import { createHash, randomBytes } from "node:crypto";
import { Cursor, channelV1, type SyncPage, type SyncRequest } from "@draftyak/protocol/channel-v1";
import { canonicalize } from "@draftyak/protocol/jcs";
import {
	type PluginChange as Change,
	MAX_CHANGES,
	PluginChange,
} from "@draftyak/protocol/normalized-change";
import { Base64Url } from "@draftyak/protocol/scalars";
import { type PluginContext, PluginError } from "@draftyak/sdk";
import {
	decodeLook,
	encodeLook,
	type GmailLook,
	laterLook,
	lookAgain,
	lookDue,
} from "./history/look.ts";
import {
	copyHistoryData,
	type HistoryPart,
	historyDecimal,
	historyProviderId,
	historyRecord,
} from "./history/page.ts";
import { readHistoryPage } from "./history/read.ts";

type DeltaRequest = Extract<SyncRequest, { mode: "delta" }>;
interface Position {
	readonly start: string;
	/** Set when more changes follow the start. */
	readonly onward?: true;
	readonly watermark?: string;
	readonly pageToken?: string;
	/** How much of the first change after the start is given out, if a page can't hold all of it. */
	readonly part?: HistoryPart;
	/** What a listing may have missed, which is looked for before the changes go on. */
	readonly look?: GmailLook;
}
/** A page that is given out in slices. */
interface PageReference {
	readonly nonce: string;
	/** Tells whether the page is still the same when it is read again. */
	readonly digest: string;
	/** The cursor that the page was read with. A later process can read the page again with it. */
	readonly input: string;
}
interface SliceReference extends PageReference {
	readonly offset: number;
}
/** What a page holds, and where the changes go on after it. */
interface Page {
	readonly changes: readonly Change[];
	readonly successor: string;
	readonly more: boolean;
}
interface Snapshot extends Page {
	readonly digest: string;
}
const PREFIX = "gh1";
const MAX_TOKEN_BYTES = 2048;
const PAGE_CHANGES = 7;
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
const snapshots = new Map<string, Snapshot>();

function expired(): never {
	throw new PluginError("CURSOR_EXPIRED");
}
function live(context: PluginContext): void {
	if (context.signal.aborted) throw new PluginError("TRANSIENT");
}
function hash(domain: string, value: unknown): string {
	return createHash("sha256").update(domain).update("\0").update(canonicalize(value)).digest("hex");
}
function hex(value: unknown): string {
	if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) expired();
	return value;
}
function nonce(value: unknown): string {
	const checked = Base64Url.safeParse(value);
	if (!checked.success || checked.data.length !== 43) expired();
	const bytes = Buffer.from(checked.data, "base64url");
	if (bytes.length !== 32 || bytes.toString("base64url") !== checked.data) expired();
	return checked.data;
}
function providerToken(value: string): string {
	if (!/^[!-~]+$/.test(value) || value.length > MAX_TOKEN_BYTES) expired();
	return value;
}
function position(historyId: string): string {
	return `${PREFIX}.p.${historyDecimal(historyId)}`;
}
/** Goes on after a page's last record, without a page token that Gmail may forget. */
function onward(historyId: string): string {
	return `${PREFIX}.n.${historyDecimal(historyId)}`;
}
function continuation(start: string, watermark: string, token: string): string {
	const encoded = Buffer.from(providerToken(token), "utf8").toString("base64url");
	const cursor = `${PREFIX}.c.${historyDecimal(start)}.${historyDecimal(watermark)}.${encoded}`;
	if (!Cursor.safeParse(cursor).success) expired();
	return cursor;
}
/** Goes on within the first change after a position. */
function within({ done, record }: HistoryPart, cursor: string): string {
	const encoded = Buffer.from(canonicalize([record, done]), "utf8").toString("base64url");
	const value = `${PREFIX}.o.${encoded}.${cursor}`;
	if (!Cursor.safeParse(value).success) expired();
	return value;
}
function partCursor(value: string, encoded: string, cursor: string): Position {
	const rest = plainCursor(cursor);
	const data: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
	if (!Array.isArray(data)) expired();
	const part = { record: historyDecimal(data[0]), done: historyProviderId(data[1]) };
	if (rest.look !== undefined || rest.part !== undefined) expired();
	if (!rest.onward && rest.pageToken === undefined) expired();
	if (BigInt(part.record) <= BigInt(rest.start) || within(part, cursor) !== value) expired();
	return Object.freeze({ ...rest, part });
}
function withLook(look: GmailLook, cursor: string): string {
	const value = `${PREFIX}.l.${encodeLook(look)}.${cursor}`;
	if (!Cursor.safeParse(value).success) expired();
	return value;
}
function plainCursor(value: string): Position {
	try {
		if (!Cursor.safeParse(value).success) expired();
		const parts = value.split(".");
		if (parts[0] !== PREFIX) expired();
		if (parts[1] === "l") {
			const rest = plainCursor(parts.slice(3).join("."));
			if (rest.look !== undefined) expired();
			return Object.freeze({ ...rest, look: decodeLook(parts[2] ?? "") });
		}
		if (parts[1] === "o") return partCursor(value, parts[2] ?? "", parts.slice(3).join("."));
		if (parts[1] === "p" && parts.length === 3) {
			const start = historyDecimal(parts[2]);
			if (position(start) !== value) expired();
			return Object.freeze({ start });
		}
		if (parts[1] === "n" && parts.length === 3) {
			const start = historyDecimal(parts[2]);
			if (onward(start) !== value) expired();
			return Object.freeze({ start, onward: true });
		}
		if (parts[1] !== "c" || parts.length !== 5) expired();
		const start = historyDecimal(parts[2]);
		const watermark = historyDecimal(parts[3]);
		if (BigInt(watermark) < BigInt(start)) expired();
		const parsed = Base64Url.safeParse(parts[4]);
		if (!parsed.success) expired();
		const bytes = Buffer.from(parsed.data, "base64url");
		if (bytes.length > MAX_TOKEN_BYTES || bytes.toString("base64url") !== parsed.data) expired();
		const pageToken = providerToken(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
		if (continuation(start, watermark, pageToken) !== value) expired();
		return Object.freeze({ start, watermark, pageToken });
	} catch {
		expired();
	}
}
function readCursor(value: string): Position | SliceReference {
	if (!value.startsWith(`${PREFIX}.s.`)) return plainCursor(value);
	try {
		if (!Cursor.safeParse(value).success) expired();
		const [, , salt, digest, slice = "", ...rest] = value.split(".");
		if (!/^[1-9][0-9]{0,2}$/.test(slice)) expired();
		const offset = Number(slice),
			input = rest.join(".");
		if (offset >= MAX_CHANGES || offset % PAGE_CHANGES !== 0) expired();
		plainCursor(input);
		return Object.freeze({ nonce: nonce(salt), digest: hex(digest), offset, input });
	} catch {
		expired();
	}
}
function requestCursor(request: DeltaRequest): string {
	let settings: Record<string, unknown>;
	try {
		settings = historyRecord(copyHistoryData(request), ["mode", "cursor"]);
		if (settings.mode !== "delta" || typeof settings.cursor !== "string")
			throw new PluginError("INVALID_INPUT");
	} catch {
		throw new PluginError("INVALID_INPUT");
	}
	if (!Cursor.safeParse(settings.cursor).success) expired();
	const parsed = channelV1.tools.channel_sync.input.safeParse(settings);
	if (!parsed.success || parsed.data.mode !== "delta") throw new PluginError("INVALID_INPUT");
	return parsed.data.cursor;
}
function scope(context: PluginContext): string {
	const plugin = context.plugin,
		account = context.account ?? null;
	if (
		typeof plugin !== "string" ||
		plugin.length > 214 ||
		!/^[!-~]+$/.test(plugin) ||
		(account !== null &&
			(typeof account !== "string" || account.length > 256 || !/^[!-~]+$/.test(account)))
	)
		expired();
	// This namespaces untrusted DATA, not native account or instance authority.
	return hash("DraftYak Gmail history cache scope v1", { plugin, account });
}
function freezeData<T>(value: T): T {
	if (value && typeof value === "object") {
		for (const child of Object.values(value)) freezeData(child);
		Object.freeze(value);
	}
	return value;
}
function capture({ changes: input, more, successor }: Page): Snapshot {
	try {
		const copied = copyHistoryData(input);
		if (!Array.isArray(copied) || copied.length > MAX_CHANGES) expired();
		const changes: Change[] = copied.map((value) => {
			const parsed = PluginChange.safeParse(value);
			if (!parsed.success) expired();
			return freezeData(parsed.data);
		});
		if (Buffer.byteLength(canonicalize(changes)) > MAX_SNAPSHOT_BYTES) expired();
		return Object.freeze({
			changes: Object.freeze(changes),
			digest: hash("DraftYak Gmail normalized changes v1", changes),
			successor,
			more,
		});
	} catch {
		expired();
	}
}
function memoryKey(context: PluginContext, { digest, input, nonce: salt }: PageReference): string {
	return [scope(context), salt, digest, input].join(":");
}
function remember(key: string, snapshot: Snapshot): void {
	snapshots.delete(key);
	snapshots.set(key, snapshot);
	while (snapshots.size > 2) {
		const oldest = snapshots.keys().next().value;
		if (oldest === undefined) break;
		snapshots.delete(oldest);
	}
}
function remembered(key: string): Snapshot | undefined {
	const value = snapshots.get(key);
	if (value) remember(key, value);
	return value;
}
function sliceCursor({ digest, input, nonce: salt }: PageReference, offset: number): string {
	const cursor = `${PREFIX}.s.${salt}.${digest}.${offset}.${input}`;
	if (!Cursor.safeParse(cursor).success) expired();
	return cursor;
}
function output(
	context: PluginContext,
	changes: readonly Change[],
	cursor: string,
	more: boolean,
): SyncPage {
	live(context);
	const page = Object.freeze({ changes, cursor, more });
	if (!channelV1.tools.channel_sync.output.safeParse(page).success)
		throw new PluginError("TRANSIENT");
	return page;
}
function slice(
	context: PluginContext,
	reference: PageReference,
	{ changes, more, successor }: Snapshot,
	offset: number,
): SyncPage {
	if (offset >= changes.length) expired();
	const end = Math.min(offset + PAGE_CHANGES, changes.length),
		complete = end === changes.length;
	return output(
		context,
		Object.freeze(changes.slice(offset, end)),
		complete ? successor : sliceCursor(reference, end),
		complete ? more : true,
	);
}

/** Encodes provider position DATA; this does not issue a native checkpoint or grant. */
export function gmailHistoryCursor(historyId: string): string {
	try {
		return position(historyId);
	} catch {
		throw new PluginError("INVALID_INPUT");
	}
}

/** Where a listing's changes begin, with the look that it still needs. */
export function gmailListedCursor(historyId: string, look: GmailLook): string {
	return withLook(look, gmailHistoryCursor(historyId));
}

async function read(context: PluginContext, from: Position): Promise<Page> {
	const { look, pageToken, part, start } = from;
	const result = await readHistoryPage(context, {
		startHistoryId: start,
		...(pageToken === undefined ? {} : { pageToken }),
		...(part === undefined ? {} : { part }),
	});
	live(context);
	const historyId = historyDecimal(result.historyId);
	const watermark =
		from.watermark !== undefined && BigInt(from.watermark) < BigInt(historyId)
			? from.watermark
			: historyId;
	let successor = position(watermark);
	if (result.more) {
		const token = result.nextPageToken ?? (result.part ? pageToken : undefined);
		if (result.lastId !== null) successor = onward(result.lastId);
		else if (token !== undefined) successor = continuation(start, watermark, token);
		else if (result.part) successor = onward(start);
		else throw new PluginError("TRANSIENT");
		if (result.part) successor = within(result.part, successor);
	}
	if (look) successor = withLook(laterLook(look), successor);
	return { changes: result.changes, successor, more: result.more };
}

/** A page of the second look. The changes follow it, so it never ends at a final position. */
async function readLook(
	context: PluginContext,
	look: GmailLook,
	cursor: string,
): Promise<SyncPage> {
	const { changes, left } = await lookAgain(context, look);
	const next = cursor.slice(withLook(look, "").length).replace(`${PREFIX}.p.`, `${PREFIX}.n.`);
	return output(context, changes, left ? withLook(left, next) : next, true);
}

/** The first part of a provider page. Many changes are retained and given out in slices. */
function begin(context: PluginContext, input: string, page: Page): SyncPage {
	if (page.changes.length <= PAGE_CHANGES)
		return output(context, page.changes, page.successor, page.more);
	const snapshot = capture(page);
	const reference: PageReference = {
		nonce: randomBytes(32).toString("base64url"),
		digest: snapshot.digest,
		input,
	};
	remember(memoryKey(context, reference), snapshot);
	return slice(context, reference, snapshot, 0);
}

/** Bounded ordered DATA pages; retained cursor and cache values carry no native apply authority. */
export async function syncGmailHistory(
	context: PluginContext,
	request: DeltaRequest,
): Promise<SyncPage> {
	const encoded = requestCursor(request),
		state = readCursor(encoded);
	try {
		live(context);
		if (!("offset" in state)) {
			if (state.look && lookDue(state.look)) return await readLook(context, state.look, encoded);
			return begin(context, encoded, await read(context, state));
		}
		const key = memoryKey(context, state);
		let snapshot = remembered(key);
		if (!snapshot) {
			// The process that read the page has ended, so the page is read again.
			const page = await read(context, plainCursor(state.input));
			snapshot = capture(page);
			// A page that has changed since is given out again from its start.
			if (snapshot.digest !== state.digest) return begin(context, state.input, page);
			remember(key, snapshot);
		}
		return slice(context, state, snapshot, state.offset);
	} catch (error) {
		if (context.signal.aborted) throw new PluginError("TRANSIENT");
		if (error instanceof PluginError) throw error;
		throw new PluginError("TRANSIENT");
	}
}
