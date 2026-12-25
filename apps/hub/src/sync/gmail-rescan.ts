import type { EmailMessageChange } from "@draftyak/protocol/normalized-change";
import {
	applyGmailRead,
	type GmailMessageLease,
	type GmailMessageRead,
	readGmailMessage,
	releaseGmailRead,
} from "../channels/gmail/body-read.ts";
import { gmailListingOpen, readGmailSyncState } from "../channels/gmail/cursor.ts";
import type { GmailAccountTask, GmailTaskStep } from "../channels/gmail/job.ts";
import { type GmailSyncServices, transact } from "../channels/gmail/sync-binding.ts";
import { id, integer } from "../jobs/values.ts";
import { MAX_WAIT_MS, nextTick } from "../kernel/clock.ts";
import { newId } from "../kernel/ids.ts";
import type { JsonMemberWriter } from "../plugins/broker/blob/projection.ts";
import type { SqlReader, SqlTransaction } from "../store/store.ts";
import type { MetadataAccountRef } from "./apply.ts";
import { NativeSyncCursors, type SyncScan } from "./cursors.ts";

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

interface Row extends GmailRescan {
	readonly userId: string;
	readonly pluginInstanceId: string;
	readonly ownerEpoch: number;
	readonly mode: string;
	readonly attempts: number;
	readonly nextAt: number;
}

const current = NativeSyncCursors.prototype.current;

const MAX_ATTEMPTS = 5;
const FIRST_RETRY_MS = 30_000;
const STALE_MS = 5_000;
const WORKED: GmailTaskStep = Object.freeze({ worked: true, waitMs: 0 });
const idle = (waitMs: number): GmailTaskStep => Object.freeze({ worked: false, waitMs });

function refuse(): never {
	throw new Error("Gmail rescan refused");
}

function row(sql: SqlReader, accountId: string): Row | undefined {
	return sql.get<Row>(
		`SELECT scan_id AS scanId,user_id AS userId,generation,plugin_instance_id AS pluginInstanceId,
 owner_epoch AS ownerEpoch,mode,since,scanned_at AS scannedAt,completed_at AS completedAt,
 attempts,next_at AS nextAt,removed,kept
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
		[accountId, generation, since, id(scan.scanId), scan.resyncCount],
	).changes;
	const { changes } = sql.run(
		`INSERT INTO main.gmail_rescans(account_id,user_id,generation,plugin_instance_id,owner_epoch,mode,
 scan_id,since,scanned_at,attempts,next_at,removed,kept,completed_at)
 VALUES(?,?,?,?,?,?,?,?,?,0,0,0,0,?)
 ON CONFLICT(account_id) DO UPDATE SET generation=excluded.generation,
  plugin_instance_id=excluded.plugin_instance_id,owner_epoch=excluded.owner_epoch,mode=excluded.mode,
  scan_id=excluded.scan_id,since=excluded.since,scanned_at=excluded.scanned_at,
  attempts=0,next_at=0,removed=0,kept=0,completed_at=excluded.completed_at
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
			unlisted === 0 ? now : null,
		],
	);
	if (changes !== 1) refuse();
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
 * its pages, and it leaves out spam and trash.
 */
export class GmailRescanCheck implements GmailAccountTask {
	readonly #services: GmailSyncServices;
	constructor(services: GmailSyncServices) {
		this.#services = services;
	}

	async step(account: MetadataAccountRef, signal: AbortSignal): Promise<GmailTaskStep> {
		let next: { readonly scanId: string; readonly messageId: string } | GmailTaskStep;
		try {
			next = this.#next(account);
		} catch {
			return idle(STALE_MS);
		}
		if ("worked" in next) return next;
		const { messageId, scanId } = next;
		const read = await readGmailMessage(this.#services, account, messageId, {
			lane: "background",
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
				return this.#settle(account, scanId, messageId, "failed");
			case "missing":
			case "outside":
				return this.#settle(account, scanId, messageId, "kept");
			default:
				return this.#store(account, scanId, messageId, read);
		}
	}

	/** The next message to ask about. Marks the rescan complete once none is left. */
	#next(
		account: MetadataAccountRef,
	): { readonly scanId: string; readonly messageId: string } | GmailTaskStep {
		const { clock, cursors, database } = this.#services;
		return transact(database, (scope, sql) => {
			const { ownerId } = current.call(cursors, scope, account);
			const scan = row(sql, account.accountId);
			if (scan === undefined) return idle(MAX_WAIT_MS);
			if (!this.#current(scan, account, ownerId)) {
				deleteGmailRescan(sql, account.accountId);
				return idle(MAX_WAIT_MS);
			}
			if (scan.completedAt !== null) return idle(MAX_WAIT_MS);
			const { accountId, generation } = account;
			const key = { accountId, userId: ownerId, generation };
			// The end of a listing replaces this pass with its own.
			if (readGmailSyncState(sql, key).stopCode !== null || gmailListingOpen(sql, account))
				return idle(MAX_WAIT_MS);
			const now = integer(clock.wallMs());
			if (scan.nextAt > now) return idle(nextTick(now, scan.nextAt));
			const next = sql.get<{ messageId: string; stored: number }>(
				`SELECT c.message_id AS messageId,m.id IS NOT NULL AS stored
 FROM main.gmail_rescan_checks c
 LEFT JOIN main.content_messages m ON m.id=c.message_id AND m.account_id=c.account_id AND m.generation=?
 WHERE c.account_id=? ORDER BY c.message_id LIMIT 1`,
				[generation, accountId],
			);
			if (next?.stored === 1) return { scanId: scan.scanId, messageId: next.messageId };
			if (next) {
				// The mailbox's own changes were faster.
				this.#checked(sql, accountId, next.messageId);
				return WORKED;
			}
			sql.run("UPDATE main.gmail_rescans SET completed_at=? WHERE account_id=? AND scan_id=?", [
				now,
				account.accountId,
				scan.scanId,
			]);
			return WORKED;
		});
	}

	#current(scan: Row, account: MetadataAccountRef, ownerId: string): boolean {
		return (
			scan.userId === ownerId &&
			scan.generation === account.generation &&
			scan.pluginInstanceId === account.pluginInstanceId &&
			scan.ownerEpoch === account.ownerEpoch &&
			scan.mode === account.mode
		);
	}

	#store(
		account: MetadataAccountRef,
		scanId: string,
		messageId: string,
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
				this.#advance(sql, account, scanId, messageId, read.kind === "gone" ? "removed" : "kept");
			});
			return WORKED;
		} catch {
			releaseGmailRead(this.#services, read.lease);
			return this.#settle(account, scanId, messageId, "failed");
		}
	}

	#settle(
		account: MetadataAccountRef,
		scanId: string,
		messageId: string,
		result: "kept" | "failed",
	): GmailTaskStep {
		const { clock, database } = this.#services;
		try {
			return transact(database, (_scope, sql) => {
				const scan = row(sql, account.accountId);
				if (scan === undefined || scan.scanId !== scanId) return idle(STALE_MS);
				const attempts = scan.attempts + 1;
				if (result === "kept" || attempts >= MAX_ATTEMPTS) {
					this.#advance(sql, account, scanId, messageId, "kept");
					return WORKED;
				}
				const waitMs = FIRST_RETRY_MS * 2 ** (attempts - 1);
				const nextAt = integer(clock.wallMs()) + waitMs;
				sql.run(
					"UPDATE main.gmail_rescans SET attempts=?,next_at=? WHERE account_id=? AND scan_id=?",
					[attempts, nextAt, account.accountId, scanId],
				);
				return idle(waitMs);
			});
		} catch {
			return idle(STALE_MS);
		}
	}

	#checked(sql: SqlTransaction, accountId: string, messageId: string): void {
		const { changes } = sql.run(
			"DELETE FROM main.gmail_rescan_checks WHERE account_id=? AND message_id=?",
			[accountId, id(messageId)],
		);
		if (changes !== 1) refuse();
	}

	#advance(
		sql: SqlTransaction,
		account: MetadataAccountRef,
		scanId: string,
		messageId: string,
		result: "removed" | "kept",
	): void {
		this.#checked(sql, account.accountId, messageId);
		const { changes } = sql.run(
			`UPDATE main.gmail_rescans SET attempts=0,next_at=0,removed=removed+?,kept=kept+?
 WHERE account_id=? AND scan_id=?`,
			[result === "removed" ? 1 : 0, result === "kept" ? 1 : 0, account.accountId, scanId],
		);
		if (changes !== 1) refuse();
	}
}
