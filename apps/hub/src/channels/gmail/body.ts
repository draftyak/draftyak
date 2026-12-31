import { setImmediate as yieldTurn } from "node:timers/promises";
import { NativeMailIngestor } from "../../content/ingest.ts";
import { type JobLease, JobQueue } from "../../jobs/queue.ts";
import { id, integer } from "../../jobs/values.ts";
import { MAX_WAIT_MS, withDeadline } from "../../kernel/clock.ts";
import { newId } from "../../kernel/ids.ts";
import type { JsonMemberWriter } from "../../plugins/broker/blob/projection.ts";
import type { SqlTransaction } from "../../store/store.ts";
import type { MetadataAccountRef } from "../../sync/apply.ts";
import { stepCommittedBodyEviction } from "../../sync/committed-body-eviction.ts";
import { NativeSyncCursors } from "../../sync/cursors.ts";
import {
	MAX_PARSED_ACCOUNT_BYTES,
	MAX_PARSED_ACCOUNT_RECORDS,
	MAX_PARSED_JSON_BYTES,
	type NativeParsedRecord,
	NativeParsedStore,
} from "../../sync/parsed.ts";
import { NativeRawStore, RAW_CONTENT_MAX_BYTES } from "../../sync/raw-store.ts";
import { clearRemovedTexts } from "../../sync/removed-texts.ts";
import { storedAs } from "../../sync/stored-as.ts";
import {
	applyGmailRead,
	GMAIL_BODY_TOTAL_MS,
	readGmailMessage,
	releaseGmailRead,
} from "./body-read.ts";
import { gmailListingOpen } from "./cursor.ts";
import type { GmailAccountTask, GmailTaskStep } from "./job.ts";
import {
	type GmailChannelError,
	type GmailSyncServices,
	sameGmailAccount,
	transact,
} from "./sync-binding.ts";
import type { GmailReadLane } from "./sync-budget.ts";

export type GmailBodyFault =
	/** Gmail, or the hub, no longer has the message. */
	| "missing"
	/** The message is older than the configured history, and nobody opened it. */
	| "outside"
	| "too_large"
	/** The message arrived but could not be read as mail. */
	| "unreadable"
	/** Gmail refused or did not answer; `error` says how. */
	| "failed"
	/** Too many bodies are already being waited for. */
	| "busy"
	/** The account changed, or no worker took the request in time. */
	| "stale"
	| "late";

export type GmailBodyResult =
	| { readonly kind: "ready"; readonly body: NativeParsedRecord }
	| {
			readonly kind: "unavailable";
			readonly reason: GmailBodyFault;
			readonly error?: GmailChannelError;
	  };

export type GmailBodyFetch =
	| GmailBodyResult
	| { readonly kind: "wait"; readonly waitMs: number }
	| { readonly kind: "cancelled" };

export interface GmailBodiesOptions {
	readonly services: GmailSyncServices;
	readonly raw: NativeRawStore;
	readonly parsed: NativeParsedStore;
	readonly ingestor: NativeMailIngestor;
	/** Days a body is kept after it was last opened. */
	readonly keepDays?: number;
	/** Tells the account's worker that a body is being waited for. */
	readonly wake?: (accountId: string) => void;
}

interface BodyRow {
	readonly messageId: string;
	readonly generation: number;
	readonly rawRef: string;
	readonly accessedAt: number;
	readonly evictionId: string | null;
	/** How often in a row reading the stored bytes was begun and never ended. */
	readonly unfinished: number;
}
type Cached =
	| GmailBodyResult
	| { readonly kind: "absent" }
	| { readonly kind: "evicting" }
	| {
			readonly kind: "raw";
			readonly rawRef: string;
			readonly ownerId: string;
			readonly unfinished: number;
	  };

interface Request {
	readonly account: MetadataAccountRef;
	readonly messageId: string;
	readonly result: Promise<GmailBodyResult>;
	readonly finish: (result: GmailBodyResult) => void;
	waiting: number;
	attempts: number;
	dueAt: number;
}

const current = NativeSyncCursors.prototype.current;
const readParsed = NativeParsedStore.prototype.read;
const beginRaw = NativeRawStore.prototype.begin;
const hasRoom = NativeRawStore.prototype.hasRoom;
const expireStaging = NativeRawStore.prototype.expireStaging;
const ingestMail = NativeMailIngestor.prototype.ingest;
const enqueueJob = JobQueue.prototype.enqueue;
const claimJob = JobQueue.prototype.claim;
const cancelJob = JobQueue.prototype.cancel;

export const GMAIL_BODY_KEEP_DAYS = 90;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const BUSY_MS = 1_000;
const MAX_REQUESTS = 32;
const MAX_ATTEMPTS = 3;
const MAX_UNFINISHED = 3;
// A request that no worker finishes within a minute is given up.
const REQUEST_TURNS = 4;
const ROOM_BATCH = 32;
const FULL_RECORDS = MAX_PARSED_ACCOUNT_RECORDS - ROOM_BATCH;
const FULL_BYTES = MAX_PARSED_ACCOUNT_BYTES - MAX_PARSED_JSON_BYTES;
const BODY = `SELECT message_id AS messageId,generation,raw_ref AS rawRef,accessed_at AS accessedAt,
 eviction_id AS evictionId,unfinished FROM main.gmail_bodies`;
// What open replies answer, and whether one of them waits for its approval or its send. Neither is
// possible without the text of that mail.
const ANSWERED = `WITH answered(id,waiting) AS MATERIALIZED (
 SELECT CASE WHEN json_valid(s.payload) THEN json_extract(s.payload,'$.source.messageId') END,
  max(EXISTS(SELECT 1 FROM main.outbox o WHERE o.draft_id=d.id
   AND o.state IN ('PENDING_APPROVAL','APPROVED','SCHEDULED','SENDING','RETRY_WAIT','UNKNOWN')))
 FROM main.native_drafts d CROSS JOIN main.native_reply_sources s ON s.draft_id=d.id
 WHERE CASE WHEN json_valid(d.payload) THEN json_extract(d.payload,'$.draft.state')='open' END
 GROUP BY 1)`;

const WORKED: GmailTaskStep = Object.freeze({ worked: true, waitMs: 0 });
const idle = (waitMs: number): GmailTaskStep => Object.freeze({ worked: false, waitMs });
const CANCELLED: GmailBodyFetch = Object.freeze({ kind: "cancelled" });
const wait = (waitMs: number): GmailBodyFetch => Object.freeze({ kind: "wait", waitMs });
const unavailable = (reason: GmailBodyFault, error?: GmailChannelError): GmailBodyResult =>
	Object.freeze({ kind: "unavailable", reason, ...(error === undefined ? {} : { error }) });

function refuse(): never {
	throw new Error("Gmail body refused");
}

const staged = (sql: SqlTransaction, accountId: string): readonly string[] =>
	sql
		.all<{ id: string }>(
			"SELECT id FROM main.rawcontent_objects WHERE account_id=? AND state='staged'",
			[accountId],
		)
		.map((object) => object.id);

/**
 * Message bodies, fetched when they are first opened and dropped again after they were not opened
 * for a while. The account's one worker does the fetching, so a body never races a sync page.
 */
export class GmailBodies implements GmailAccountTask {
	readonly requested = true;
	readonly #options: GmailBodiesOptions;
	readonly #keepMs: number;
	readonly #requests = new Map<string, Request[]>();
	readonly #ahead = new Map<string, { messageId: string | null; stop: AbortController }>();
	/** The raw messages whose bytes are still on their way. */
	readonly #arriving = new Set<string>();
	constructor(options: GmailBodiesOptions) {
		this.#options = options;
		this.#keepMs = integer(options.keepDays ?? GMAIL_BODY_KEEP_DAYS, 1, 365) * DAY_MS;
	}

	/**
	 * Returns a stored body at once, or waits for the account's worker to fetch it. Once the signal
	 * aborts, nobody waits for it here any longer.
	 */
	async open(
		account: MetadataAccountRef,
		messageId: string,
		signal?: AbortSignal,
	): Promise<GmailBodyResult> {
		const { services, wake } = this.#options;
		let cached: Cached;
		try {
			cached = this.#cached(account, id(messageId));
		} catch {
			return unavailable("stale");
		}
		if (cached.kind === "ready" || cached.kind === "unavailable") return cached;
		const { accountId } = account;
		const queue = this.#requests.get(accountId) ?? [];
		let request = queue.find(
			(other) => other.messageId === messageId && sameGmailAccount(other.account, account),
		);
		if (!request) {
			if (queue.length >= MAX_REQUESTS) return unavailable("busy");
			const { promise, resolve } = Promise.withResolvers<GmailBodyResult>();
			request = {
				account,
				messageId,
				result: promise,
				finish: resolve,
				waiting: 0,
				attempts: 0,
				dueAt: services.clock.monotonicMs(),
			};
			this.#requests.set(accountId, [...queue, request]);
			// Nobody waits for a body that is fetched ahead, unless it is this very one.
			const ahead = this.#ahead.get(accountId);
			if (ahead?.messageId !== messageId) ahead?.stop.abort();
		}
		const { result } = request;
		request.waiting++;
		wake?.(accountId);
		try {
			for (let turn = 0; turn < REQUEST_TURNS && !signal?.aborted; turn++) {
				const done = await withDeadline(services.clock, MAX_WAIT_MS, () => result, signal);
				if (done.ok) return done.value;
			}
			return unavailable("late");
		} finally {
			if (--request.waiting === 0) this.#drop(request);
		}
	}

	async step(account: MetadataAccountRef, signal: AbortSignal): Promise<GmailTaskStep> {
		const { clock } = this.#options.services;
		const now = clock.monotonicMs();
		const queue = this.#requests.get(account.accountId) ?? [];
		const request = queue.find(({ dueAt }) => dueAt <= now);
		if (!request)
			return idle(Math.min(MAX_WAIT_MS, ...queue.map(({ dueAt }) => Math.ceil(dueAt - now))));
		const done = sameGmailAccount(request.account, account)
			? await this.fetch(account, request.messageId, { lane: "body", signal })
			: unavailable("stale");
		if (done.kind === "cancelled") return idle(0);
		if (done.kind === "wait") {
			request.dueAt = clock.monotonicMs() + done.waitMs;
			return idle(done.waitMs);
		}
		const code = done.kind === "unavailable" ? done.error?.code : undefined;
		const again =
			(done.kind === "unavailable" && done.reason === "unreadable") ||
			code === "TRANSIENT" ||
			code === "RATE_LIMITED";
		const asked = done.kind === "unavailable" ? done.error?.retryAfterMs : undefined;
		// A longer wait than anybody's is as good as an answer, such as while the plugin is off.
		const inTime = (asked ?? 0) < REQUEST_TURNS * MAX_WAIT_MS;
		if (again && inTime && ++request.attempts < MAX_ATTEMPTS) {
			request.dueAt = clock.monotonicMs() + (asked ?? BUSY_MS * 2 ** request.attempts);
			return WORKED;
		}
		request.finish(done);
		this.#drop(request);
		return WORKED;
	}

	#drop(request: Request): void {
		const { accountId } = request.account;
		const left = (this.#requests.get(accountId) ?? []).filter((other) => other !== request);
		if (left.length === 0) this.#requests.delete(accountId);
		else this.#requests.set(accountId, left);
	}

	/**
	 * Brings one body into the store, from Gmail only when its bytes are not already here. In the
	 * background lane it gives way as soon as somebody opens another message.
	 */
	async fetch(
		account: MetadataAccountRef,
		messageId: string,
		options: { readonly lane: GmailReadLane; readonly signal: AbortSignal },
	): Promise<GmailBodyFetch> {
		const { lane, signal } = options;
		if (lane !== "background") return this.#fetch(account, messageId, options);
		if (this.#requests.has(account.accountId)) return wait(BUSY_MS);
		return this.#aside(account, messageId, signal, (either) =>
			this.#fetch(account, messageId, { lane, signal: either }),
		);
	}

	/** Reads a message's stored bytes again once its text is gone. Never asks Gmail. */
	reread(
		account: MetadataAccountRef,
		messageId: string,
		signal: AbortSignal,
	): Promise<GmailBodyFetch> {
		return this.#aside(account, messageId, signal, (either) =>
			this.#fetch(account, messageId, { lane: "background", signal: either, stored: true }),
		);
	}

	/** Runs a step of other work that nobody waits for. It gives way to every body that is opened. */
	async background(
		account: MetadataAccountRef,
		signal: AbortSignal,
		step: (signal: AbortSignal) => Promise<GmailTaskStep>,
	): Promise<GmailTaskStep> {
		if (this.#requests.has(account.accountId)) return idle(BUSY_MS);
		return this.#aside(account, null, signal, step);
	}

	/** Runs work nobody waits for, and breaks it off once somebody opens another message. */
	async #aside<T>(
		{ accountId }: MetadataAccountRef,
		messageId: string | null,
		signal: AbortSignal,
		work: (signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		const ahead = { messageId, stop: new AbortController() };
		this.#ahead.set(accountId, ahead);
		try {
			return await work(AbortSignal.any([signal, ahead.stop.signal]));
		} finally {
			if (this.#ahead.get(accountId) === ahead) this.#ahead.delete(accountId);
		}
	}

	async #fetch(
		account: MetadataAccountRef,
		messageId: string,
		options: {
			readonly lane: GmailReadLane;
			readonly signal: AbortSignal;
			/** Reads only bytes that are already here. */
			readonly stored?: boolean;
		},
	): Promise<GmailBodyFetch> {
		const { services } = this.#options;
		const { lane, signal, stored } = options;
		const wanted = lane !== "background";
		let cached: Cached;
		for (;;) {
			if (signal.aborted) return CANCELLED;
			try {
				cached = this.#cached(account, id(messageId), wanted);
				if (cached.kind !== "evicting") break;
				this.#evict(account, messageId);
			} catch {
				return unavailable("stale");
			}
			await yieldTurn();
		}
		if (cached.kind === "ready" || cached.kind === "unavailable") return cached;
		if (cached.kind === "raw") {
			// Mail that keeps ending the process is left alone until somebody opens it.
			if (!wanted && cached.unfinished >= MAX_UNFINISHED) return unavailable("unreadable");
			const lease = this.#claim(account, cached.ownerId, messageId);
			if (lease === "stale") return unavailable("stale");
			if (lease === undefined) return wait(BUSY_MS);
			return this.#ingest(account, messageId, lease, cached.rawRef, wanted, signal);
		}
		if (stored) return unavailable("missing");
		const held = await this.#awaitRoom(account, signal);
		if (held) return held;
		let saved: string | undefined;
		let refused = false;
		const read = await readGmailMessage(services, account, messageId, {
			lane,
			signal,
			openRaw: () => {
				try {
					if (saved !== undefined) refuse();
					const opened = this.#save(account, messageId);
					saved = opened.rawRef;
					this.#arriving.add(saved);
					return opened.writer;
				} catch (error) {
					refused = saved === undefined;
					throw error;
				}
			},
		}).finally(() => saved !== undefined && this.#arriving.delete(saved));
		switch (read.kind) {
			case "found":
				// Only the bytes this very call saved are ever taken for the message.
				if (saved !== undefined && read.message.raw.ref === saved)
					return this.#ingest(account, messageId, read.lease, saved, wanted, signal);
				releaseGmailRead(services, read.lease);
				return unavailable("failed", { code: "TRANSIENT" });
			case "gone":
				try {
					transact(services.database, (scope, sql) => {
						// An open listing, or the changes that follow it, remove the message as well.
						if (gmailListingOpen(sql, account))
							cancelJob.call(services.jobs, scope, read.lease.job.id);
						else
							applyGmailRead(services, scope, account, read, {
								kind: "email.deleted",
								providerId: read.providerId,
							});
					});
					return unavailable("missing");
				} catch {
					releaseGmailRead(services, read.lease);
					return unavailable("stale");
				}
			case "failed":
				return refused ? wait(BUSY_MS) : unavailable("failed", read.error);
			case "wait":
				return wait(read.waitMs);
			case "cancelled":
				return CANCELLED;
			default:
				return unavailable(read.kind);
		}
	}

	/**
	 * Clears bytes that are on their way out until one more message may be saved. Gmail isn't asked
	 * without that room: each refused download would cost some of its quota.
	 */
	async #awaitRoom(
		account: MetadataAccountRef,
		signal: AbortSignal,
	): Promise<GmailBodyFetch | undefined> {
		const { raw, services } = this.#options;
		for (;;) {
			if (signal.aborted) return CANCELLED;
			let cleared: boolean | undefined;
			try {
				cleared = transact(services.database, (scope) => {
					if (hasRoom.call(raw, scope, account)) return undefined;
					const { deletedChunks, deletedObjects } = expireStaging.call(raw, scope);
					return deletedChunks > 0 || deletedObjects > 0;
				});
			} catch {
				return unavailable("stale");
			}
			if (cleared === undefined) return undefined;
			if (!cleared) return wait(BUSY_MS);
			await yieldTurn();
		}
	}

	/** What is stored for a message. Finding its body counts as opening it, unless told otherwise. */
	#cached(account: MetadataAccountRef, messageId: string, opened = true): Cached {
		const { parsed, services } = this.#options;
		return transact(services.database, (scope, sql): Cached => {
			const { ownerId } = current.call(services.cursors, scope, account);
			const row = sql.get<BodyRow>(`${BODY} WHERE message_id=? AND account_id=?`, [
				messageId,
				account.accountId,
			]);
			const now = integer(services.clock.wallMs());
			const body = readParsed.call(parsed, scope, account, messageId);
			if (body) {
				if (row && row.unfinished > 0) this.#ended(sql, messageId);
				if (opened && row && Math.abs(now - row.accessedAt) >= HOUR_MS)
					sql.run("UPDATE main.gmail_bodies SET accessed_at=? WHERE message_id=?", [
						now,
						messageId,
					]);
				return Object.freeze({ kind: "ready", body });
			}
			if (row?.evictionId) return { kind: "evicting" };
			if (row && this.#arriving.has(row.rawRef)) return { kind: "absent" };
			const { generation, mode } = storedAs(sql, account);
			const message = sql.get<{ sizeBytes: number | null }>(
				`SELECT size_bytes AS sizeBytes FROM main.content_messages
 WHERE id=? AND account_id=? AND generation=? AND user_id=?`,
				[messageId, account.accountId, generation, ownerId],
			);
			if (!message) return unavailable("missing");
			if (row) {
				const saved = sql.get(
					`SELECT 1 FROM main.rawcontent_objects WHERE id=? AND state='committed' AND account_id=?
 AND generation=? AND user_id=? AND plugin_instance_id=? AND mode=?`,
					[row.rawRef, account.accountId, generation, ownerId, account.pluginInstanceId, mode],
				);
				if (saved) return { kind: "raw", rawRef: row.rawRef, ownerId, unfinished: row.unfinished };
				// Its bytes never arrived completely; what did arrive expires on its own.
				sql.run("DELETE FROM main.gmail_bodies WHERE message_id=?", [messageId]);
			}
			if (message.sizeBytes !== null && message.sizeBytes > RAW_CONTENT_MAX_BYTES)
				return unavailable("too_large");
			return { kind: "absent" };
		});
	}

	/** Opens the raw message's storage and links it to the message in the same write. */
	#save(
		account: MetadataAccountRef,
		messageId: string,
	): { readonly rawRef: string; readonly writer: JsonMemberWriter } {
		const { raw, services } = this.#options;
		return transact(services.database, (scope, sql) => {
			const before = staged(sql, account.accountId);
			const writer = beginRaw.call(raw, scope, account, {
				maxBytes: RAW_CONTENT_MAX_BYTES,
				totalMs: GMAIL_BODY_TOTAL_MS,
			});
			const rawRef =
				staged(sql, account.accountId).find((ref) => !before.includes(ref)) ?? refuse();
			const now = integer(services.clock.wallMs());
			sql.run(
				`INSERT INTO main.gmail_bodies(message_id,account_id,generation,raw_ref,fetched_at,accessed_at,eviction_id)
 VALUES(?,?,?,?,?,?,NULL)`,
				[messageId, account.accountId, storedAs(sql, account).generation, rawRef, now, now],
			);
			return { rawRef, writer };
		});
	}

	/** A job for reading bytes that are already here, which asks nothing of Gmail. */
	#claim(
		account: MetadataAccountRef,
		ownerId: string,
		messageId: string,
	): JobLease | "stale" | undefined {
		const { database, cursors, jobs } = this.#options.services;
		try {
			return transact(database, (scope) => {
				current.call(cursors, scope, account);
				const jobId = newId();
				enqueueJob.call(jobs, scope, {
					id: jobId,
					accountId: account.accountId,
					ownerId,
					kind: "sync",
					refId: messageId,
					maxAttempts: 1,
				});
				const lease = claimJob.call(jobs, scope, account.accountId, jobId);
				if (!lease) cancelJob.call(jobs, scope, jobId);
				return lease;
			});
		} catch {
			return "stale";
		}
	}

	async #ingest(
		account: MetadataAccountRef,
		messageId: string,
		lease: JobLease,
		rawRef: string,
		wanted: boolean,
		signal: AbortSignal,
	): Promise<GmailBodyFetch> {
		const { ingestor, services } = this.#options;
		try {
			transact(services.database, (_scope, sql) =>
				sql.run("UPDATE main.gmail_bodies SET unfinished=min(unfinished+1,?) WHERE message_id=?", [
					MAX_UNFINISHED,
					messageId,
				]),
			);
			await ingestMail.call(ingestor, lease, account, messageId, { ref: rawRef }, signal);
		} catch {
			releaseGmailRead(services, lease);
			try {
				transact(services.database, (_scope, sql) => this.#ended(sql, messageId));
				if (signal.aborted) return CANCELLED;
				// New mail has to show too, and the lists keep the mail that loses its text for it.
				return this.#makeRoom(account, messageId) ? wait(0) : unavailable("unreadable");
			} catch {
				return signal.aborted ? CANCELLED : unavailable("stale");
			}
		}
		try {
			const cached = this.#cached(account, messageId, wanted);
			return cached.kind === "ready" ? cached : unavailable("stale");
		} catch {
			return unavailable("stale");
		}
	}

	#ended(sql: SqlTransaction, messageId: string): void {
		sql.run("UPDATE main.gmail_bodies SET unfinished=0 WHERE message_id=?", [messageId]);
	}

	/**
	 * Evicts the longest unopened bodies until the account's store is no longer almost full. Mail
	 * that an open reply answers goes last while a body is kept anyway, and never before its send.
	 */
	#makeRoom(account: MetadataAccountRef, keep: string): boolean {
		const { services } = this.#options;
		return transact(services.database, (scope, sql) => {
			current.call(services.cursors, scope, account);
			const used = sql.get<{ records: number; bytes: number }>(
				`SELECT count(*) AS records,coalesce(sum(length(CAST(parsed_json AS BLOB))),0) AS bytes
 FROM main.content_parsed_messages WHERE account_id=? AND generation=?`,
				[account.accountId, storedAs(sql, account).generation],
			);
			let { records, bytes } = used ?? refuse();
			const oldest = sql.all<BodyRow>(
				`${ANSWERED} ${BODY} b WHERE account_id=? AND eviction_id IS NULL AND message_id<>?
 AND message_id NOT IN (SELECT id FROM answered WHERE waiting AND id IS NOT NULL)
 AND EXISTS(SELECT 1 FROM main.content_parsed_messages p WHERE p.message_id=b.message_id)
 ORDER BY accessed_at>? AND message_id IN (SELECT id FROM answered WHERE id IS NOT NULL),
  accessed_at,message_id LIMIT ?`,
				[account.accountId, keep, integer(services.clock.wallMs()) - this.#keepMs, ROOM_BATCH],
			);
			let made = false;
			for (const row of oldest) {
				if (records < FULL_RECORDS && bytes < FULL_BYTES) break;
				const parsed = sql.get<{ bytes: number }>(
					"SELECT length(CAST(parsed_json AS BLOB)) AS bytes FROM main.content_parsed_messages WHERE message_id=?",
					[row.messageId],
				);
				made = this.#start(sql, account, row);
				records--;
				bytes -= parsed?.bytes ?? 0;
			}
			return made;
		});
	}

	/**
	 * One bounded step of housekeeping: goes on with an eviction, or starts the next one due.
	 * Returns false once nothing is left to do.
	 */
	evict(account: MetadataAccountRef): boolean {
		return this.#evict(account);
	}

	#evict(account: MetadataAccountRef, messageId?: string): boolean {
		const { raw, services } = this.#options;
		const { accountId } = account;
		return transact(services.database, (scope, sql) => {
			current.call(services.cursors, scope, account);
			const started = sql.get<BodyRow>(
				`${BODY} WHERE account_id=? AND eviction_id IS NOT NULL AND (?='' OR message_id=?)
 ORDER BY accessed_at,message_id LIMIT 1`,
				[accountId, messageId ?? "", messageId ?? ""],
			);
			if (started) return this.#remove(sql, account, started);
			if (messageId !== undefined) return false;
			// Bodies of deleted messages, or of an earlier copy of the mailbox, belong to nothing any more.
			const orphan = sql.get<BodyRow>(
				`${BODY} b WHERE b.account_id=? AND (b.generation<>? OR NOT EXISTS(
  SELECT 1 FROM main.content_messages m
  WHERE m.id=b.message_id AND m.account_id=b.account_id AND m.generation=b.generation)) LIMIT 1`,
				[accountId, storedAs(sql, account).generation],
			);
			if (orphan) {
				// The message of an earlier copy is still stored, so nothing else removes its text.
				sql.run("DELETE FROM main.content_parsed_messages WHERE message_id=? AND account_id=?", [
					orphan.messageId,
					accountId,
				]);
				clearRemovedTexts(sql, accountId);
				sql.run(
					"UPDATE main.rawcontent_objects SET state='discarding',sha256='' WHERE id=? AND account_id=? AND state='committed'",
					[orphan.rawRef, accountId],
				);
				sql.run("DELETE FROM main.gmail_bodies WHERE message_id=?", [orphan.messageId]);
				return true;
			}
			const cleaned = expireStaging.call(raw, scope);
			if (cleaned.deletedChunks > 0 || cleaned.deletedObjects > 0) return true;
			const now = integer(services.clock.wallMs());
			const due = sql.get<BodyRow>(
				`${ANSWERED} ${BODY} WHERE account_id=? AND eviction_id IS NULL AND accessed_at<=?
 AND message_id NOT IN (SELECT id FROM answered WHERE id IS NOT NULL)
 ORDER BY accessed_at,message_id LIMIT 1`,
				[accountId, now - this.#keepMs],
			);
			return due !== undefined && this.#start(sql, account, due);
		});
	}

	/** Begins an eviction. The parsed body, its search text and the first bytes go at once. */
	#start(sql: SqlTransaction, account: MetadataAccountRef, row: BodyRow): boolean {
		const evictionId = newId();
		sql.run("UPDATE main.gmail_bodies SET eviction_id=? WHERE message_id=?", [
			evictionId,
			row.messageId,
		]);
		return this.#remove(sql, account, { ...row, evictionId });
	}

	#remove(sql: SqlTransaction, account: MetadataAccountRef, row: BodyRow): boolean {
		const evictionId = row.evictionId ?? refuse();
		const source = sql.get<{
			readonly userId: string;
			readonly pluginInstanceId: string;
			readonly mode: "full" | "read_only";
			readonly ownerEpoch: number;
			readonly rawSha256: string;
			readonly rawBytes: number;
			readonly chunkCount: number;
		}>(
			`SELECT user_id AS userId,plugin_instance_id AS pluginInstanceId,mode,owner_epoch AS ownerEpoch,
 raw_sha256 AS rawSha256,raw_bytes AS rawBytes,chunk_count AS chunkCount
 FROM main.committed_body_evictions WHERE eviction_id=?
 UNION ALL SELECT user_id,plugin_instance_id,mode,owner_epoch,sha256,byte_count,chunk_count
 FROM main.rawcontent_objects WHERE id=? AND account_id=? AND state='committed' LIMIT 1`,
			[evictionId, row.rawRef, account.accountId],
		);
		const more =
			source !== undefined &&
			stepCommittedBodyEviction(sql, {
				evictionId,
				messageId: row.messageId,
				raw: { ref: row.rawRef },
				accountId: account.accountId,
				generation: row.generation,
				...source,
			}).more;
		if (!more) {
			sql.run("DELETE FROM main.committed_body_evictions WHERE eviction_id=?", [evictionId]);
			sql.run("DELETE FROM main.gmail_bodies WHERE message_id=?", [row.messageId]);
		}
		return true;
	}
}

/** Evicts bodies that nobody opened for the configured time, looking again every hour. */
export class GmailBodyEviction implements GmailAccountTask {
	readonly #services: GmailSyncServices;
	readonly #bodies: GmailBodies;
	readonly #nextAt = new Map<string, number>();
	constructor(services: GmailSyncServices, bodies: GmailBodies) {
		this.#services = services;
		this.#bodies = bodies;
	}

	step(account: MetadataAccountRef): Promise<GmailTaskStep> {
		const now = this.#services.clock.monotonicMs();
		const nextAt = this.#nextAt.get(account.accountId) ?? now;
		if (nextAt > now) return Promise.resolve(idle(Math.min(MAX_WAIT_MS, Math.ceil(nextAt - now))));
		try {
			if (this.#bodies.evict(account)) return Promise.resolve(WORKED);
		} catch {
			// The account changed, or its store refused; the next hour starts afresh.
		}
		this.#nextAt.set(account.accountId, now + HOUR_MS);
		return Promise.resolve(idle(MAX_WAIT_MS));
	}
}
