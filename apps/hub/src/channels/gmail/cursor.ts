import type { SyncPage, SyncRequest } from "@draftyak/protocol/channel-v1";
import { PluginErrorCode } from "@draftyak/protocol/errors";
import { id, integer } from "../../jobs/values.ts";
import type { SqlReader, SqlTransaction } from "../../store/store.ts";
import type { MetadataAccountRef } from "../../sync/account-ref.ts";
import { storedAs } from "../../sync/stored-as.ts";

export type GmailPageFault = "PAGE_INVALID" | "HISTORY_REGRESSED";

/** A plugin page that cannot be accepted. Nothing of it is stored and the position stays put. */
export class GmailPageError extends Error {
	readonly code: GmailPageFault;
	constructor(code: GmailPageFault) {
		super("Gmail page refused");
		this.name = "GmailPageError";
		this.code = code;
	}
}

export interface GmailSyncPosition {
	readonly accountId: string;
	readonly userId: string;
	readonly generation: number;
}

export interface GmailSyncState {
	/** The mailbox history ID the last complete pass reached. */
	readonly historyId: string | null;
	readonly syncedAt: number | null;
	/** Why polling stopped, until it is resumed or the account is connected again. */
	readonly stopCode: PluginErrorCode | null;
}

interface StateRow {
	readonly valid: number;
	readonly generation: number;
	readonly historyId: string | null;
	readonly syncedAt: number | null;
	readonly stopCode: string | null;
}

const MAX_HISTORY_ID = 18_446_744_073_709_551_615n;
const HISTORY_ID = "(0|[1-9][0-9]{0,19})";
const DECIMAL = new RegExp(`^${HISTORY_ID}$`);
const POSITION = new RegExp(`^gh1\\.p\\.${HISTORY_ID}$`);
const HISTORY_PAGE = new RegExp(
	`^gh1\\.(?:n\\.${HISTORY_ID}|c\\.${HISTORY_ID}\\.${HISTORY_ID}\\.[A-Za-z0-9_-]+)$`,
);
/** What the plugin still looks for, and what it has open, at a position. It means nothing here. */
const OPEN = /^(?:gh1\.l\.[A-Za-z0-9_-]+\.)?(?:gh1\.o\.[A-Za-z0-9_-]+\.)?(?=gh1\.[pnc]\.)/;
// Several polls long; a mailbox that fell further behind cannot be reached at the moment.
const IN_STEP_MS = 120_000;
const EMPTY: GmailSyncState = Object.freeze({ historyId: null, syncedAt: null, stopCode: null });

function invalid(): never {
	throw new GmailPageError("PAGE_INVALID");
}

/** Gmail history IDs are unsigned 64-bit decimals, so they never become JavaScript numbers. */
function historyId(text: string | undefined): bigint {
	if (text === undefined || !DECIMAL.test(text)) invalid();
	const value = BigInt(text);
	if (value > MAX_HISTORY_ID) invalid();
	return value;
}

const bare = (cursor: string): string => cursor.replace(OPEN, "");

/** What a cursor stands for that asks for changes after the ones already read. */
function historyPage(cursor: string): { start: bigint; reached: bigint } | undefined {
	if (!cursor.startsWith("gh1.n.") && !cursor.startsWith("gh1.c.")) return undefined;
	const [, last, start = last, reached = last] = HISTORY_PAGE.exec(cursor) ?? invalid();
	return { start: historyId(start), reached: historyId(reached) };
}

/** Whether a cursor goes on within a page whose changes the plugin has read already. */
export const gmailPageOpen = (cursor: string): boolean => cursor.startsWith("gh1.s.");

/** The lowest history ID a delta request may legitimately answer with. */
function requested(request: SyncRequest, stored: string | null): bigint {
	const floor = stored === null ? 0n : historyId(stored);
	if (request.mode !== "delta") return 0n;
	const cursor = bare(request.cursor);
	const position = POSITION.exec(cursor);
	const start = position ? historyId(position[1]) : (historyPage(cursor)?.start ?? 0n);
	return start > floor ? start : floor;
}

/**
 * The history ID a finished pass reached, or null while more pages follow. Only a delta answer is
 * held to the stored position: a complete rescan re-reads the mailbox and may restart below it.
 * A listing only names mail that is there, so it can neither delete nor relabel any.
 */
export function gmailPagePosition(
	page: SyncPage,
	request: SyncRequest,
	stored: string | null,
): string | null {
	const listing = request.mode !== "delta";
	for (const { kind } of page.changes)
		if (listing ? kind !== "email.message" : !kind.startsWith("email.")) invalid();
	const floor = requested(request, stored);
	const cursor = bare(page.cursor);
	const position = POSITION.exec(cursor)?.[1];
	if (page.more) {
		if (position !== undefined || page.cursor === request.cursor) invalid();
		const next = historyPage(cursor);
		if (next !== undefined && (next.start < floor || next.reached < next.start))
			throw new GmailPageError("HISTORY_REGRESSED");
		return null;
	}
	if (historyId(position) < floor) throw new GmailPageError("HISTORY_REGRESSED");
	return position ?? invalid();
}

export function readGmailSyncState(sql: SqlReader, key: GmailSyncPosition): GmailSyncState {
	const row = sql.get<StateRow>(
		`SELECT CASE WHEN user_id=? AND typeof(generation)='integer'
  AND (history_id IS NULL OR (typeof(history_id)='text' AND length(CAST(history_id AS BLOB)) BETWEEN 1 AND 20))
  AND (synced_at IS NULL OR typeof(synced_at)='integer')
  AND (stop_code IS NULL OR (typeof(stop_code)='text' AND length(CAST(stop_code AS BLOB))<=32))
  THEN 1 ELSE 0 END AS valid, generation,
 CASE WHEN length(CAST(history_id AS BLOB))<=20 THEN history_id END AS historyId,
 synced_at AS syncedAt,
 CASE WHEN length(CAST(stop_code AS BLOB))<=32 THEN stop_code END AS stopCode
 FROM main.gmail_sync_state WHERE account_id=?`,
		[id(key.userId), id(key.accountId)],
	);
	if (row === undefined) return EMPTY;
	if (row.valid !== 1) invalid();
	// A reconnected account starts from nothing; an older generation never speaks for it.
	if (row.generation !== integer(key.generation, 1)) return EMPTY;
	if (row.historyId !== null) historyId(row.historyId);
	return Object.freeze({
		historyId: row.historyId,
		syncedAt: row.syncedAt === null ? null : integer(row.syncedAt),
		stopCode: row.stopCode === null ? null : PluginErrorCode.parse(row.stopCode),
	});
}

/** Whether the mailbox answered its last polls. Until it does, nothing in the background asks it. */
export function gmailInStep({ stopCode, syncedAt }: GmailSyncState, now: number): boolean {
	return syncedAt !== null && stopCode === null && now - syncedAt <= IN_STEP_MS;
}

/** Whether the mailbox is being listed. Storing a change of one message would start that over. */
export function gmailListingOpen(sql: SqlReader, account: MetadataAccountRef): boolean {
	return (
		sql.get(
			`SELECT 1 FROM main.sync_scans WHERE account_id=? AND generation>=? AND status='active'
 AND request_mode<>'delta' LIMIT 1`,
			[id(account.accountId), storedAs(sql, account).generation],
		) !== undefined
	);
}

function write(sql: SqlTransaction, key: GmailSyncPosition, state: GmailSyncState): void {
	const { changes } = sql.run(
		`INSERT INTO main.gmail_sync_state(account_id,user_id,generation,history_id,synced_at,stop_code)
 VALUES(?,?,?,?,?,?)
 ON CONFLICT(account_id) DO UPDATE SET generation=excluded.generation,history_id=excluded.history_id,
  synced_at=excluded.synced_at,stop_code=excluded.stop_code
 WHERE user_id=excluded.user_id AND generation<=excluded.generation`,
		[
			id(key.accountId),
			id(key.userId),
			integer(key.generation, 1),
			state.historyId,
			state.syncedAt,
			state.stopCode,
		],
	);
	if (changes !== 1) invalid();
}

/** Runs in the transaction that stores the pass's last page, so the two never disagree. */
export function advanceGmailSyncState(
	sql: SqlTransaction,
	key: GmailSyncPosition,
	reached: { readonly historyId: string; readonly rescanned: boolean; readonly now: number },
): void {
	const current = readGmailSyncState(sql, key);
	const next = historyId(reached.historyId);
	if (!reached.rescanned && current.historyId !== null && next < historyId(current.historyId))
		throw new GmailPageError("HISTORY_REGRESSED");
	write(sql, key, {
		historyId: reached.historyId,
		syncedAt: integer(reached.now),
		stopCode: null,
	});
}

/** Records why polling stopped, or null once it may go on. */
export function setGmailSyncStop(
	sql: SqlTransaction,
	key: GmailSyncPosition,
	code: PluginErrorCode | null,
): void {
	const current = readGmailSyncState(sql, key);
	if (current.stopCode !== code) write(sql, key, { ...current, stopCode: code });
}
