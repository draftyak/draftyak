import type { EmailMessageChange } from "@draftyak/protocol/normalized-change";
import {
	applyGmailRead,
	type GmailMessageLease,
	type GmailMessageRead,
	readGmailMessage,
	releaseGmailRead,
} from "../channels/gmail/body-read.ts";
import { gmailInStep, gmailListingOpen, readGmailSyncState } from "../channels/gmail/cursor.ts";
import type { GmailAccountTask, GmailTaskStep } from "../channels/gmail/job.ts";
import { type GmailSyncServices, transact } from "../channels/gmail/sync-binding.ts";
import type { WorkScope } from "../jobs/database.ts";
import { JOB_MAX_RETRY_MS } from "../jobs/queue.ts";
import { id, integer } from "../jobs/values.ts";
import { MAX_WAIT_MS, nextTick } from "../kernel/clock.ts";
import { newId } from "../kernel/ids.ts";
import type { JsonMemberWriter } from "../plugins/broker/blob/projection.ts";
import type { SqlReader, SqlTransaction } from "../store/store.ts";
import type { MetadataAccountRef } from "./apply.ts";
import { NativeSyncCursors, type SyncScan } from "./cursors.ts";
import { storedAs } from "./stored-as.ts";

/** The last complete pass over an account's configured history, and what became of the rest. */
export interface GmailRescan {
	readonly scanId: string;
	readonly generation: number;
	readonly since: number;
	readonly scannedAt: number;
	/** Null while stored messages that the pass did not list are still being checked. */
	readonly completedAt: number | null;
	/** Messages Gmail said are gone, and those that stayed although the pass did not list them. */
	readonly removed: number;
	readonly kept: number;
}

export interface GmailRescanNotes extends GmailRescan {
	readonly userId: string;
	readonly pluginInstanceId: string;
	readonly ownerEpoch: number;
	readonly mode: string;
	/** The failures in a row, and when Gmail may be asked again after the last one. */
	readonly attempts: number;
	readonly nextAt: number;
	/** The date of the oldest stored mail, once the mail from before the pass has its turn. */
	readonly olderSince: number | null;
	/** Where its listing goes on, and after how many pages. Null until all of it has been noted. */
	readonly olderCursor: string | null;
	readonly olderPages: number | null;
}

interface Check {
	readonly scanId: string;
	readonly messageId: string;
	/** How often this message was asked about without an answer. */
	readonly tries: number;
}

const current = NativeSyncCursors.prototype.current;

const MAX_ATTEMPTS = 100;
const FIRST_RETRY_MS = 30_000;
const LONGEST_RETRY_MS = 3_600_000;
const STALE_MS = 5_000;
const WORKED: GmailTaskStep = Object.freeze({ worked: true, waitMs: 0 });
const idle = (waitMs: number): GmailTaskStep => Object.freeze({ worked: false, waitMs });

function refuse(): never {
	throw new Error("Gmail rescan refused");
}

function row(sql: SqlReader, accountId: string): GmailRescanNotes | undefined {
	return sql.get<GmailRescanNotes>(
		`SELECT scan_id AS scanId,user_id AS userId,generation,plugin_instance_id AS pluginInstanceId,
 owner_epoch AS ownerEpoch,mode,since,scanned_at AS scannedAt,completed_at AS completedAt,
 attempts,next_at AS nextAt,removed,kept,
 older_since AS olderSince,older_cursor AS olderCursor,older_pages AS olderPages
 FROM main.gmail_rescans WHERE account_id=?`,
		[id(accountId)],
	);
}

export function readGmailRescan(sql: SqlReader, accountId: string): GmailRescan | undefined {
	const found = row(sql, accountId);
	if (found === undefined) return undefined;
	const { completedAt, generation, kept, removed, scanId, scannedAt, since } = found;
	return Object.freeze({ scanId, generation, since, scannedAt, completedAt, removed, kept });
}

export function deleteGmailRescan(sql: SqlTransaction, accountId: string): number {
	const account = [id(accountId)];
	sql.run("DELETE FROM main.gmail_rescan_checks WHERE account_id=?", account);
	return sql.run("DELETE FROM main.gmail_rescans WHERE account_id=?", account).changes;
}

/** The date of the oldest stored mail, or later than any mail when there is none. */
function oldestMail(sql: SqlReader, account: MetadataAccountRef): number {
	const oldest = sql.get<{ at: number | null }>(
		"SELECT min(internal_date) AS at FROM main.content_messages WHERE account_id=? AND generation=?",
		[account.accountId, storedAs(sql, account).generation],
	);
	return oldest?.at ?? Number.MAX_SAFE_INTEGER;
}

/**
 * Journals a pass in the write that stores its last page, with the stored messages it did not
 * list. What the pass listed may be cleaned up after that. A pass that never gets this far leaves
 * no record, so it can never count as evidence that a message is gone.
 */
export function recordGmailRescan(
	sql: SqlTransaction,
	pass: {
		readonly account: MetadataAccountRef;
		readonly userId: string;
		readonly scan: SyncScan;
		readonly now: number;
	},
): void {
	const { account, now, scan, userId } = pass;
	if (scan.requestMode === "delta") return;
	const { accountId, generation } = account;
	const since = integer(scan.since);
	sql.run("DELETE FROM main.gmail_rescan_checks WHERE account_id=?", [accountId]);
	const unlisted = sql.run(
		`INSERT INTO main.gmail_rescan_checks(account_id,message_id)
 SELECT m.account_id,m.id FROM main.content_messages m
 WHERE m.account_id=? AND m.generation=? AND m.internal_date>=? AND m.provider_id NOT IN (
  SELECT o.provider_id FROM main.sync_page_observations o
  JOIN main.sync_scan_pages p ON p.scan_id=o.scan_id AND p.ordinal=o.page_ordinal
  WHERE o.scan_id=? AND p.resync_count=? AND o.kind='email.message')`,
		[accountId, storedAs(sql, account).generation, since, id(scan.scanId), scan.resyncCount],
	).changes;
	const older = oldestMail(sql, account);
	const { changes } = sql.run(
		`INSERT INTO main.gmail_rescans(account_id,user_id,generation,plugin_instance_id,owner_epoch,mode,
 scan_id,since,scanned_at,attempts,next_at,removed,kept,completed_at)
 VALUES(?,?,?,?,?,?,?,?,?,0,0,0,0,?)
 ON CONFLICT(account_id) DO UPDATE SET generation=excluded.generation,
  plugin_instance_id=excluded.plugin_instance_id,owner_epoch=excluded.owner_epoch,mode=excluded.mode,
  scan_id=excluded.scan_id,since=excluded.since,scanned_at=excluded.scanned_at,
  attempts=0,next_at=CASE generation WHEN excluded.generation THEN next_at ELSE 0 END,
  removed=0,kept=0,completed_at=excluded.completed_at,older_since=NULL,older_cursor=NULL,older_pages=NULL
 WHERE user_id=excluded.user_id AND generation<=excluded.generation`,
		[
			accountId,
			id(userId),
			generation,
			account.pluginInstanceId,
			account.ownerEpoch,
			account.mode,
			scan.scanId,
			since,
			integer(now),
			unlisted === 0 && older >= since ? now : null,
		],
	);
	if (changes !== 1) refuse();
}

/** The checks of an earlier sign-in go on: they ask about the same stored messages. */
function goesOn(
	sql: SqlReader,
	scan: GmailRescanNotes,
	account: MetadataAccountRef,
	ownerId: string,
): boolean {
	return (
		scan.userId === ownerId &&
		scan.generation >= storedAs(sql, account).generation &&
		scan.generation <= account.generation &&
		scan.pluginInstanceId === account.pluginInstanceId &&
		scan.ownerEpoch <= account.ownerEpoch
	);
}

/** The notes to go on with now, or how long to wait. Those of another account are dropped. */
export function openGmailRescan(
	{ clock, cursors }: GmailSyncServices,
	scope: WorkScope,
	sql: SqlTransaction,
	account: MetadataAccountRef,
): GmailRescanNotes | GmailTaskStep {
	const { accountId, generation } = account;
	const { ownerId } = current.call(cursors, scope, account);
	const scan = row(sql, accountId);
	if (scan === undefined) return idle(MAX_WAIT_MS);
	if (!goesOn(sql, scan, account, ownerId)) {
		deleteGmailRescan(sql, accountId);
		return idle(MAX_WAIT_MS);
	}
	if (scan.completedAt !== null) return idle(MAX_WAIT_MS);
	const now = integer(clock.wallMs());
	const state = readGmailSyncState(sql, { accountId, userId: ownerId, generation });
	// The end of a listing replaces this pass with its own.
	if (!gmailInStep(state, now) || gmailListingOpen(sql, account)) return idle(MAX_WAIT_MS);
	// No pause is ever longer than this, unless the clock was set back.
	return scan.nextAt > now && scan.nextAt <= now + JOB_MAX_RETRY_MS
		? idle(nextTick(now, scan.nextAt))
		: scan;
}

/** Writes into a pass's notes, unless another pass has made its own meanwhile. */
export function noteGmailRescan(
	{ cursors, database }: GmailSyncServices,
	account: MetadataAccountRef,
	scanId: string,
	work: (sql: SqlTransaction, scan: GmailRescanNotes) => GmailTaskStep,
): GmailTaskStep {
	try {
		return transact(database, (scope, sql) => {
			current.call(cursors, scope, account);
			const scan = row(sql, account.accountId);
			return scan?.scanId === scanId ? work(sql, scan) : idle(STALE_MS);
		});
	} catch {
		return idle(STALE_MS);
	}
}

/** Lets everything that is left wait after a failure: longer every time. */
export function pauseGmailRescan(
	sql: SqlTransaction,
	{ clock }: GmailSyncServices,
	accountId: string,
	failed: number,
	retryAfterMs = 0,
): GmailTaskStep {
	const attempts = Math.min(MAX_ATTEMPTS, failed + 1);
	const pauseMs = Math.min(LONGEST_RETRY_MS, FIRST_RETRY_MS * 2 ** (attempts - 1));
	const waitMs = Math.max(pauseMs, retryAfterMs);
	sql.run("UPDATE main.gmail_rescans SET attempts=?,next_at=? WHERE account_id=?", [
		attempts,
		integer(clock.wallMs()) + waitMs,
		accountId,
	]);
	return idle(waitMs);
}

/** Accepts a message's bytes only to drop them: the check needs to know that it still exists. */
function discard(): JsonMemberWriter {
	return Object.freeze({
		write: () => Promise.resolve(),
		commit: () => Promise.resolve(Object.freeze({ ref: newId() })),
		abort: () => Promise.resolve(),
	});
}

/**
 * Asks Gmail about every stored message that a complete rescan did not list, one at a time. Only
 * Gmail's own answer that a message is gone removes it: a listing can miss mail that moved between
 * its pages, and it leaves out spam and trash. A message without an answer is asked about again,
 * after the others, until there is one.
 */
export class GmailRescanCheck implements GmailAccountTask {
	readonly #services: GmailSyncServices;
	readonly #older: boolean;
	/** `older` takes the mail from before the pass, and nothing else. */
	constructor(services: GmailSyncServices, older = false) {
		this.#services = services;
		this.#older = older;
	}

	async step(account: MetadataAccountRef, signal: AbortSignal): Promise<GmailTaskStep> {
		let next: Check | GmailTaskStep;
		try {
			next = this.#next(account);
		} catch {
			return idle(STALE_MS);
		}
		if ("worked" in next) return next;
		const read = await readGmailMessage(this.#services, account, next.messageId, {
			lane: "background",
			anyAge: true,
			openRaw: discard,
			signal,
		});
		switch (read.kind) {
			case "wait":
				return idle(read.waitMs);
			case "stale":
				return idle(STALE_MS);
			case "cancelled":
				return idle(0);
			case "failed":
				// An answer that is too large to take shows that the message is there.
				return read.error.code === "QUOTA_EXCEEDED"
					? this.#keep(account, next)
					: this.#postpone(account, next, read.error.retryAfterMs);
			case "missing":
			case "outside":
				return this.#keep(account, next);
			default:
				return this.#store(account, next, read);
		}
	}

	/** The next message to ask about. Once none is left, older mail has its turn or all is done. */
	#next(account: MetadataAccountRef): Check | GmailTaskStep {
		const { clock, database } = this.#services;
		return transact(database, (scope, sql) => {
			const scan = openGmailRescan(this.#services, scope, sql, account);
			if ("worked" in scan) return scan;
			if (this.#older !== (scan.olderSince !== null)) return idle(MAX_WAIT_MS);
			const { accountId } = account;
			const { scanId } = scan;
			const next = sql.get<{ messageId: string; tries: number; stored: number }>(
				`SELECT c.message_id AS messageId,c.tries,m.id IS NOT NULL AS stored
 FROM main.gmail_rescan_checks c
 LEFT JOIN main.content_messages m ON m.id=c.message_id AND m.account_id=c.account_id AND m.generation=?
 WHERE c.account_id=? ORDER BY c.tries,c.message_id LIMIT 1`,
				[storedAs(sql, account).generation, accountId],
			);
			if (next) {
				const { messageId, stored, tries } = next;
				const check = { scanId, messageId, tries };
				if (stored === 1) return check;
				// The mailbox's own changes were faster.
				this.#checked(sql, account, check);
				return WORKED;
			}
			const oldest = oldestMail(sql, account);
			const more = !this.#older && oldest < scan.since;
			sql.run(
				`UPDATE main.gmail_rescans SET ${more ? "older_since" : "completed_at"}=? WHERE account_id=? AND scan_id=?`,
				[more ? oldest : integer(clock.wallMs()), accountId, scanId],
			);
			return WORKED;
		});
	}

	#store(
		account: MetadataAccountRef,
		check: Check,
		read: Extract<GmailMessageRead, GmailMessageLease>,
	): GmailTaskStep {
		const { database } = this.#services;
		let change: EmailMessageChange | { kind: "email.deleted"; providerId: string };
		if (read.kind === "gone") change = { kind: "email.deleted", providerId: read.providerId };
		else {
			const { raw: _raw, ...metadata } = read.message;
			change = metadata;
		}
		try {
			transact(database, (scope, sql) => {
				applyGmailRead(this.#services, scope, account, read, change);
				this.#advance(sql, account, check, read.kind === "gone" ? "removed" : "kept");
			});
			return WORKED;
		} catch {
			releaseGmailRead(this.#services, read.lease);
			return this.#postpone(account, check);
		}
	}

	#keep(account: MetadataAccountRef, check: Check): GmailTaskStep {
		return noteGmailRescan(this.#services, account, check.scanId, (sql) => {
			this.#advance(sql, account, check, "kept");
			return WORKED;
		});
	}

	/** Puts a message without an answer behind the others, which wait as well. */
	#postpone(account: MetadataAccountRef, check: Check, retryAfterMs = 0): GmailTaskStep {
		const { accountId } = account;
		return noteGmailRescan(this.#services, account, check.scanId, (sql, { attempts }) => {
			sql.run(
				"UPDATE main.gmail_rescan_checks SET tries=tries+1 WHERE account_id=? AND tries=? AND message_id=?",
				[accountId, check.tries, check.messageId],
			);
			return pauseGmailRescan(sql, this.#services, accountId, attempts, retryAfterMs);
		});
	}

	#checked(
		sql: SqlTransaction,
		{ accountId }: MetadataAccountRef,
		{ messageId, tries }: Check,
	): void {
		const { changes } = sql.run(
			"DELETE FROM main.gmail_rescan_checks WHERE account_id=? AND tries=? AND message_id=?",
			[accountId, tries, id(messageId)],
		);
		if (changes !== 1) refuse();
	}

	#advance(
		sql: SqlTransaction,
		account: MetadataAccountRef,
		check: Check,
		result: "removed" | "kept",
	): void {
		this.#checked(sql, account, check);
		const { changes } = sql.run(
			`UPDATE main.gmail_rescans SET attempts=0,next_at=0,removed=removed+?,kept=kept+?
 WHERE account_id=? AND scan_id=?`,
			[result === "removed" ? 1 : 0, result === "kept" ? 1 : 0, account.accountId, check.scanId],
		);
		if (changes !== 1) refuse();
	}
}
