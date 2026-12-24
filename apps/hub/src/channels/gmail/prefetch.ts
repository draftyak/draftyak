import { NativeAccounts } from "../../accounts/records.ts";
import { JOB_MAX_RETRY_MS } from "../../jobs/queue.ts";
import { integer } from "../../jobs/values.ts";
import { MAX_WAIT_MS, nextTick } from "../../kernel/clock.ts";
import type { SqlTransaction } from "../../store/store.ts";
import type { MetadataAccountRef } from "../../sync/apply.ts";
import { NativeSyncCursors } from "../../sync/cursors.ts";
import type { GmailBodies, GmailBodyFetch } from "./body.ts";
import { readGmailSyncState } from "./cursor.ts";
import type { GmailAccountTask, GmailTaskStep } from "./job.ts";
import { type GmailSyncServices, transact } from "./sync-binding.ts";

export interface GmailPrefetchOptions {
	readonly services: GmailSyncServices;
	readonly bodies: GmailBodies;
	/** The most messages of the last days that are fetched ahead for one account. */
	readonly limit?: number;
	/** The most bytes these may take up. */
	readonly maxBytes?: number;
}

interface Fetch {
	readonly messageId: string;
	readonly attempt: number;
}

const current = NativeSyncCursors.prototype.current;
const getAccount = NativeAccounts.prototype.get;

export const GMAIL_PREFETCH_DAYS = 7;
export const GMAIL_PREFETCH_LIMIT = 1_000;
export const GMAIL_PREFETCH_BYTES: number = 256 * 1024 * 1024;
const DAY_MS = 86_400_000;
const MAX_MESSAGE_BYTES = 5 * 1024 * 1024;
const MAX_ATTEMPTS = 3;
// Several polls long; a mailbox that fell further behind cannot be reached at the moment.
const IN_STEP_MS = 120_000;
const STALE_MS = 5_000;
const WORKED: GmailTaskStep = Object.freeze({ worked: true, waitMs: 0 });
const idle = (waitMs: number): GmailTaskStep => Object.freeze({ worked: false, waitMs });
const pauseMs = (attempt: number): number => 60_000 * 2 ** (attempt - 1);

/**
 * Fetches the bodies of the last seven days ahead of time, one after the other, newest first and
 * each at most once. It takes the same path as opening a message, only at the lowest priority, and
 * rests whenever syncing itself does. A failed fetch holds up the ones after it.
 */
export class GmailPrefetch implements GmailAccountTask {
	readonly #services: GmailSyncServices;
	readonly #bodies: GmailBodies;
	readonly #limit: number;
	readonly #maxBytes: number;
	constructor(options: GmailPrefetchOptions) {
		this.#services = options.services;
		this.#bodies = options.bodies;
		this.#limit = integer(options.limit ?? GMAIL_PREFETCH_LIMIT, 1, GMAIL_PREFETCH_LIMIT);
		this.#maxBytes = integer(options.maxBytes ?? GMAIL_PREFETCH_BYTES, 1, GMAIL_PREFETCH_BYTES);
	}

	async step(account: MetadataAccountRef, signal: AbortSignal): Promise<GmailTaskStep> {
		let next: Fetch | number;
		try {
			next = this.#next(account);
		} catch {
			return idle(STALE_MS);
		}
		if (typeof next === "number") return idle(next);
		const done = await this.#bodies.fetch(account, next.messageId, { lane: "background", signal });
		if (done.kind === "unavailable" && done.reason === "stale") return idle(STALE_MS);
		try {
			this.#settle(account, next, done);
		} catch {
			return idle(STALE_MS);
		}
		if (done.kind === "cancelled") return idle(0);
		return done.kind === "wait" ? idle(done.waitMs) : WORKED;
	}

	/**
	 * The message to fetch, or how long to wait. An attempt is counted before it is made, so mail
	 * that keeps ending the process is given up as well.
	 */
	#next(account: MetadataAccountRef): Fetch | number {
		const { accounts, clock, cursors, database } = this.#services;
		const { accountId, generation } = account;
		return transact(database, (scope, sql) => {
			const { ownerId } = current.call(cursors, scope, account);
			const key = { accountId, userId: ownerId, generation };
			const { stopCode, syncedAt } = readGmailSyncState(sql, key);
			const now = integer(clock.wallMs());
			if (syncedAt === null || stopCode !== null || now - syncedAt > IN_STEP_MS) return MAX_WAIT_MS;
			const limit = getAccount.call(accounts, scope, ownerId, accountId)?.account.historyLimitDays;
			const since = Math.max(0, now - Math.min(GMAIL_PREFETCH_DAYS, integer(limit, 1)) * DAY_MS);
			sql.run(
				"DELETE FROM main.gmail_prefetch WHERE account_id=? AND (generation<>? OR internal_date<?)",
				[accountId, generation, since],
			);
			const open = sql.get<{ messageId: string; attempts: number; nextAt: number }>(
				`SELECT message_id AS messageId,attempts,next_at AS nextAt FROM main.gmail_prefetch
 WHERE account_id=? AND next_at IS NOT NULL LIMIT 1`,
				[accountId],
			);
			if (open) {
				const { attempts, messageId, nextAt } = open;
				// No pause is ever longer than this, unless the clock was set back.
				if (nextAt > now && nextAt <= now + JOB_MAX_RETRY_MS) return nextTick(now, nextAt);
				const attempt = attempts + 1;
				if (attempt <= MAX_ATTEMPTS) {
					this.#write(sql, messageId, attempt, now + pauseMs(attempt));
					return { messageId, attempt };
				}
				this.#write(sql, messageId, attempts, null);
			}
			const messageId = this.#start(sql, account, ownerId, since, now);
			return messageId === undefined ? MAX_WAIT_MS : { messageId, attempt: 1 };
		});
	}

	/** Takes the newest message that has no body yet and was not tried before. */
	#start(
		sql: SqlTransaction,
		{ accountId, generation }: MetadataAccountRef,
		ownerId: string,
		since: number,
		now: number,
	): string | undefined {
		const used = sql.get<{ messages: number; bytes: number }>(
			`SELECT count(*) AS messages,coalesce(sum(o.byte_count),0) AS bytes FROM main.gmail_prefetch p
 LEFT JOIN main.gmail_bodies b ON b.message_id=p.message_id
 LEFT JOIN main.rawcontent_objects o ON o.id=b.raw_ref WHERE p.account_id=?`,
			[accountId],
		);
		const left = this.#maxBytes - (used?.bytes ?? 0);
		if ((used?.messages ?? 0) >= this.#limit || left <= 0) return undefined;
		const newest = sql.get<{ id: string; internalDate: number }>(
			`SELECT m.id AS id,m.internal_date AS internalDate FROM main.content_messages m
 WHERE m.account_id=? AND m.generation=? AND m.user_id=? AND m.internal_date>=?
 AND (m.size_bytes IS NULL OR m.size_bytes<=?)
 AND instr(m.label_json,'"SPAM"')=0 AND instr(m.label_json,'"TRASH"')=0
 AND NOT EXISTS(SELECT 1 FROM main.gmail_prefetch p WHERE p.message_id=m.id)
 AND NOT EXISTS(SELECT 1 FROM main.gmail_bodies b WHERE b.message_id=m.id)
 ORDER BY m.internal_date DESC,m.id DESC LIMIT 1`,
			[accountId, generation, ownerId, since, Math.min(MAX_MESSAGE_BYTES, left)],
		);
		if (!newest) return undefined;
		sql.run(
			`INSERT INTO main.gmail_prefetch(message_id,account_id,generation,internal_date,attempts,next_at)
 VALUES(?,?,?,?,1,?)`,
			[newest.id, accountId, generation, newest.internalDate, now + pauseMs(1)],
		);
		return newest.id;
	}

	#settle(account: MetadataAccountRef, { messageId, attempt }: Fetch, done: GmailBodyFetch): void {
		const { clock, cursors, database } = this.#services;
		const now = integer(clock.wallMs());
		transact(database, (scope, sql) => {
			current.call(cursors, scope, account);
			// Nothing was asked, or it was broken off for something more urgent.
			if (done.kind === "wait" || done.kind === "cancelled")
				return this.#write(sql, messageId, attempt - 1, now);
			const error = done.kind === "unavailable" ? done.error : undefined;
			const pause = error && Math.max(pauseMs(attempt), error.retryAfterMs ?? 0);
			this.#write(sql, messageId, attempt, pause === undefined ? null : now + pause);
		});
	}

	/** An empty due time settles the message for good. */
	#write(sql: SqlTransaction, messageId: string, attempts: number, nextAt: number | null): void {
		sql.run("UPDATE main.gmail_prefetch SET attempts=?,next_at=? WHERE message_id=?", [
			attempts,
			nextAt,
			messageId,
		]);
	}
}
