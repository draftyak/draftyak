import { createHash, type Hash } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import { HOST_JSON_MEMBER_MAX_DECODED_BYTES } from "@draftyak/protocol/host-channel";
import type { BlobRef } from "@draftyak/protocol/normalized-change";
import { NativeAccounts } from "../accounts/records.ts";
import { DeviceRegistry } from "../identity/devices.ts";
import { WorkDatabase, type WorkScope } from "../jobs/database.ts";
import { fields, id, integer } from "../jobs/values.ts";
import type { Clock } from "../kernel/clock.ts";
import { newId } from "../kernel/ids.ts";
import type { JsonMemberMessage } from "../plugins/broker/blob/decoder.ts";
import type { JsonMemberWriter } from "../plugins/broker/blob/projection.ts";
import type { SqlTransaction } from "../store/store.ts";
import { keepsMail, type MetadataAccountRef } from "./account-ref.ts";
import { storedAs } from "./stored-as.ts";

export const RAW_CONTENT_MIGRATIONS: string = fileURLToPath(
	new URL(
		import.meta.url.endsWith(".ts") ? "./raw-migrations/" : "./sync/raw-migrations/",
		import.meta.url,
	),
);
export const RAW_CONTENT_CHUNK_BYTES = 65_536;
export const RAW_CONTENT_MAX_BYTES: number = HOST_JSON_MEMBER_MAX_DECODED_BYTES;
export const RAW_CONTENT_STAGING_MS = 60_000;
export const RAW_CONTENT_STREAM_MS = 600_000;
const MAX_TIME = 0xffffffffffff;
const DELETE_BATCH = 64;
const SEARCH_BATCH = 2_048;
// Far longer than any step between storing bytes and recording them in a message or a draft.
const UNREFERENCED_MS = 86_400_000;
const BEGUN = `SELECT id FROM main.rawcontent_objects
 WHERE user_id=? AND state='discarding' ORDER BY expires_at,id LIMIT 2`;
// A row from the future was left before the clock was set back; nobody writes it any more either.
const EXPIRED = `SELECT id FROM main.rawcontent_objects
 WHERE user_id=? AND state='staged' AND (expires_at<=? OR created_at>?)
 ORDER BY expires_at,id LIMIT ?`;
// A damaged draft or link keeps every object that its text shows, and doesn't stop the search.
const DAMAGED = `WITH damaged AS MATERIALIZED (
 SELECT payload FROM main.native_draft_revisions WHERE NOT json_valid(payload)
 UNION ALL SELECT payload FROM main.native_reply_sources WHERE NOT json_valid(payload))`;
// Everything that can refer to stored bytes has to be listed here. A parsed row repeats the
// reference of its message, and an eviction names bytes that are already on their way out.
const UNREFERENCED = `${DAMAGED} SELECT o.id,o.expires_at AS expiresAt,CASE
 WHEN EXISTS(SELECT 1 FROM main.content_messages AS m WHERE m.account_id=o.account_id AND m.raw_ref=o.id) THEN 0
 WHEN EXISTS(SELECT 1 FROM main.gmail_bodies AS b WHERE b.raw_ref=o.id) THEN 0
 WHEN o.id IN (SELECT ref_id FROM main.jobs WHERE state IN ('PENDING','RUNNING')) THEN 0
 WHEN o.id IN (SELECT v.atom FROM main.native_draft_revisions AS r,json_tree(CASE WHEN json_valid(r.payload) THEN r.payload END) AS v WHERE length(v.atom)=26) THEN 0
 WHEN o.id IN (SELECT v.atom FROM main.native_reply_sources AS s,json_tree(CASE WHEN json_valid(s.payload) THEN s.payload END) AS v WHERE length(v.atom)=26) THEN 0
 WHEN EXISTS(SELECT 1 FROM damaged AS d WHERE instr(d.payload,o.id)>0) THEN 0
 ELSE 1 END AS unreferenced
 FROM main.rawcontent_objects AS o
 WHERE o.user_id=? AND o.state='committed' AND o.expires_at<=? AND (o.expires_at,o.id)>(?,?)
 ORDER BY o.expires_at,o.id LIMIT ${SEARCH_BATCH}`;
// The disk is full or fails, or the file is read-only or locked. Nothing is wrong with the data.
const UNWRITABLE =
	/^SQLITE_(?:FULL|BUSY(?:_\w+)?|READONLY(?!_DBMOVED)(?:_\w+)?|IOERR_(?:WRITE|FSYNC|LOCK|SHM\w+))$/;
const sqlFor = WorkDatabase.prototype.sql;
const poison = WorkDatabase.prototype.abort;
const write = WorkDatabase.prototype.write;
const accountGet = NativeAccounts.prototype.get;
const registryState = DeviceRegistry.prototype.state;
const signalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get;
const typedArray = Object.getPrototypeOf(Uint8Array.prototype) as object;
const arrayBuffer = Object.getOwnPropertyDescriptor(typedArray, "buffer")?.get;
const byteLength = Object.getOwnPropertyDescriptor(typedArray, "byteLength")?.get;
const byteOffset = Object.getOwnPropertyDescriptor(typedArray, "byteOffset")?.get;

export interface RawWriteLimits {
	readonly maxBytes?: number;
	readonly ttlMs?: number;
}
export interface RawStreamLimits extends RawWriteLimits {
	/** Lets every write start `ttlMs` again, so that only silence ends the writer before this time. */
	readonly totalMs?: number;
}
export interface RawContentSlice {
	readonly bytes: Uint8Array;
	readonly nextOffset: number | null;
	readonly totalBytes: number;
	readonly sha256: string;
}
export interface RawStagingCleanup {
	readonly deletedChunks: number;
	readonly deletedObjects: number;
	readonly more: boolean;
}
export class RawContentError extends Error {
	readonly code = "RAW_CONTENT_UNAVAILABLE";
	constructor() {
		super("Raw content unavailable");
		this.name = "RawContentError";
	}
}
/** The database refused to write, so unfinished bytes stay unreadable until a later clean-up. */
export class RawContentUnwritableError extends RawContentError {}
function refuse(): never {
	throw new RawContentError();
}
function monotonic(value: unknown): number {
	if (
		typeof value !== "number" ||
		!Number.isFinite(value) ||
		value < 0 ||
		value > Number.MAX_SAFE_INTEGER
	)
		refuse();
	return value;
}
function signal(signal: AbortSignal): void {
	if (types.isProxy(signal) || !signalAborted || signalAborted.call(signal) !== false) refuse();
}
function reference(raw: MetadataAccountRef): MetadataAccountRef {
	const value = fields(raw, ["accountId", "generation", "pluginInstanceId", "ownerEpoch", "mode"]);
	if (value.mode !== "full" && value.mode !== "read_only") refuse();
	return Object.freeze({
		accountId: id(value.accountId),
		generation: integer(value.generation, 1),
		pluginInstanceId: id(value.pluginInstanceId),
		ownerEpoch: integer(value.ownerEpoch),
		mode: value.mode,
	});
}
function copyBytes(value: Uint8Array): Uint8Array {
	if (
		types.isProxy(value) ||
		!types.isUint8Array(value) ||
		!arrayBuffer ||
		!byteLength ||
		!byteOffset
	)
		refuse();
	const buffer: unknown = arrayBuffer.call(value);
	if (!types.isArrayBuffer(buffer) || types.isSharedArrayBuffer(buffer)) refuse();
	const length = integer(byteLength.call(value), 0, RAW_CONTENT_MAX_BYTES);
	const offset = integer(byteOffset.call(value));
	// Constructing this view also refuses a detached backing buffer, including an empty one.
	const view = new Uint8Array(buffer, offset, length);
	const result = new Uint8Array(length);
	Uint8Array.prototype.set.call(result, view);
	return result;
}
/** The id of a mail that has gone out, so of no draft and of none that waits for its time. */
function sentId(message: JsonMemberMessage | undefined): string | null {
	const labels = message?.labelIds ?? [];
	const sent =
		labels.includes("SENT") && !labels.includes("DRAFT") && !labels.includes("SCHEDULED");
	return message !== undefined && sent ? message.id : null;
}
interface ObjectRow {
	valid: number;
	userId: string;
	accountId: string;
	generation: number;
	pluginInstanceId: string;
	mode: string;
	ownerEpoch: number;
	state: string;
	byteCount: number;
	chunkCount: number;
	maxBytes: number;
	expiresAt: number;
	sha256: string;
}
const OBJECT = `SELECT
 CASE WHEN length(CAST(user_id AS BLOB))=26 AND length(CAST(account_id AS BLOB))=26
 AND length(CAST(plugin_instance_id AS BLOB))=26 AND generation BETWEEN 1 AND 9007199254740991
 AND owner_epoch BETWEEN 0 AND 9007199254740991 AND mode IN ('full','read_only')
 AND state IN ('staged','committed','discarding') AND max_bytes BETWEEN 0 AND ${RAW_CONTENT_MAX_BYTES}
 AND byte_count BETWEEN 0 AND max_bytes AND chunk_count BETWEEN 0 AND 512
 AND expires_at BETWEEN 1 AND 9007199254740991 AND typeof(sha256)='text' AND length(sha256) IN (0,64)
 THEN 1 ELSE 0 END AS valid,
 CASE WHEN length(CAST(user_id AS BLOB))=26 THEN user_id END AS userId,
 CASE WHEN length(CAST(account_id AS BLOB))=26 THEN account_id END AS accountId,
 CASE WHEN generation BETWEEN 1 AND 9007199254740991 THEN generation END AS generation,
 CASE WHEN length(CAST(plugin_instance_id AS BLOB))=26 THEN plugin_instance_id END AS pluginInstanceId,
 CASE WHEN mode IN ('full','read_only') THEN mode END AS mode,
 CASE WHEN owner_epoch BETWEEN 0 AND 9007199254740991 THEN owner_epoch END AS ownerEpoch,
 CASE WHEN state IN ('staged','committed','discarding') THEN state END AS state,
 CASE WHEN byte_count BETWEEN 0 AND ${RAW_CONTENT_MAX_BYTES} THEN byte_count END AS byteCount,
 CASE WHEN chunk_count BETWEEN 0 AND 512 THEN chunk_count END AS chunkCount,
 CASE WHEN max_bytes BETWEEN 0 AND ${RAW_CONTENT_MAX_BYTES} THEN max_bytes END AS maxBytes,
 CASE WHEN expires_at BETWEEN 1 AND 9007199254740991 THEN expires_at END AS expiresAt,
 CASE WHEN typeof(sha256)='text' AND length(sha256) IN (0,64) THEN sha256 END AS sha256
 FROM main.rawcontent_objects WHERE id=?`;
const NOTHING: RawStagingCleanup = Object.freeze({
	deletedChunks: 0,
	deletedObjects: 0,
	more: false,
});
const SEARCH_START: { readonly expiresAt: number; readonly id: string } = Object.freeze({
	expiresAt: 0,
	id: "",
});
interface WriterState {
	readonly blobId: string;
	readonly ownerId: string;
	readonly ref: MetadataAccountRef;
	/** The account as the row names it. */
	readonly stored: MetadataAccountRef;
	readonly expiresAt: number;
	readonly startsAt: number;
	readonly ttlMs: number;
	readonly lastsUntil: number;
	readonly maxBytes: number;
	readonly pending: Uint8Array;
	readonly hash: Hash;
	endsAt: number;
	used: number;
	total: number;
	persisted: number;
	chunks: number;
	busy: boolean;
	delivered: boolean;
	phase: "open" | "committed" | "aborted";
	cleanup?: Promise<void>;
}

/**
 * Encrypted, account-confined untrusted bytes for the broker's existing streaming writer.
 * The native caller separately admits its source and keeps the store open through async drain.
 * References and database scopes grant no source, file, send or retention authority.
 * Every hub creates the RAW_CONTENT_MIGRATIONS tables when it opens; that alone activates nothing.
 */
export class NativeRawStore {
	readonly #database: WorkDatabase;
	readonly #accounts: NativeAccounts;
	readonly #devices: DeviceRegistry;
	readonly #clock: Clock;
	/** How far the wall clock was ahead of the monotonic one at the start. */
	readonly #lead: number;
	/** The open writers' ids with their ends on the monotonic clock. */
	readonly #open = new Map<string, number>();
	#searched = SEARCH_START;
	constructor(
		database: WorkDatabase,
		accounts: NativeAccounts,
		devices: DeviceRegistry,
		clock: Clock,
	) {
		this.#database = database;
		this.#accounts = accounts;
		this.#devices = devices;
		this.#clock = clock;
		this.#lead = clock.wallMs() - clock.monotonicMs();
	}
	#work<T>(scope: WorkScope, work: (sql: SqlTransaction) => T): T {
		try {
			return work(sqlFor.call(this.#database, scope));
		} catch {
			try {
				poison.call(this.#database, scope);
			} catch {
				/* Foreign scopes remain refused. */
			}
			throw new RawContentError();
		}
	}
	#owner(sql: SqlTransaction): string {
		const state = registryState.call(this.#devices, sql);
		if (!state.bootstrapDone || state.ownerUserId === null) refuse();
		return id(state.ownerUserId);
	}
	#account(scope: WorkScope, sql: SqlTransaction, ref: MetadataAccountRef, kept = false): string {
		const state = registryState.call(this.#devices, sql);
		if (!state.bootstrapDone || state.ownerUserId === null || state.epoch !== ref.ownerEpoch)
			refuse();
		const current = accountGet.call(this.#accounts, scope, state.ownerUserId, ref.accountId);
		const now = integer(this.#clock.wallMs(), 0, MAX_TIME);
		if (
			!current ||
			current.generation !== ref.generation ||
			current.account.userId !== state.ownerUserId ||
			current.account.pluginInstanceId !== ref.pluginInstanceId ||
			current.account.mode !== ref.mode ||
			(!kept && current.account.status !== "active") ||
			!keepsMail(current.account, now)
		)
			refuse();
		return id(state.ownerUserId);
	}
	#object(sql: SqlTransaction, blobId: string): ObjectRow | undefined {
		const row = sql.get<ObjectRow>(OBJECT, [blobId]);
		if (!row) return undefined;
		if (row.valid !== 1) refuse();
		id(row.userId);
		id(row.accountId);
		id(row.pluginInstanceId);
		if (row.state === "committed" ? !/^[0-9a-f]{64}$/.test(row.sha256) : row.sha256 !== "")
			refuse();
		return row;
	}
	#matches(row: ObjectRow, ownerId: string, stored: MetadataAccountRef): void {
		// Creation epoch fences an unfinished writer. Retained bytes are data; a read
		// separately proves the live epoch/bootstrap and current account generation.
		if (
			row.userId !== ownerId ||
			row.accountId !== stored.accountId ||
			row.generation !== stored.generation ||
			row.pluginInstanceId !== stored.pluginInstanceId ||
			row.mode !== stored.mode
		)
			refuse();
	}
	/** Only the monotonic clock ends a writer: the wall clock can jump while a message arrives. */
	#live(state: WriterState): void {
		const now = monotonic(this.#clock.monotonicMs());
		if (state.phase !== "open" || now < state.startsAt || now >= state.endsAt) refuse();
	}
	/** The stored row keeps its first date, which only counts once this process is gone. */
	#prolong(state: WriterState): void {
		const now = monotonic(this.#clock.monotonicMs());
		state.endsAt = Math.min(state.lastsUntil, now + state.ttlMs);
		this.#open.set(state.blobId, state.endsAt);
	}
	#free(sql: SqlTransaction, accountId: string): boolean {
		return (
			sql.all(
				"SELECT id FROM main.rawcontent_objects WHERE state IN ('staged','discarding') LIMIT 5",
			).length < 4 &&
			sql.all(
				"SELECT id FROM main.rawcontent_objects WHERE state IN ('staged','discarding') AND account_id=? LIMIT 3",
				[accountId],
			).length < 2
		);
	}
	/** Whether the account may begin one more object now, or too many are still on their way. */
	hasRoom(scope: WorkScope, input: MetadataAccountRef): boolean {
		return this.#work(scope, (sql) => {
			const ref = reference(input);
			this.#account(scope, sql, ref);
			return this.#free(sql, ref.accountId);
		});
	}
	begin(
		scope: WorkScope,
		input: MetadataAccountRef,
		limits: RawStreamLimits = {},
	): JsonMemberWriter {
		return this.#work(scope, (sql) => {
			const ref = reference(input);
			const ownerId = this.#account(scope, sql, ref);
			const options = fields(limits, [], ["maxBytes", "ttlMs", "totalMs"]);
			const maxBytes = integer(
				options.maxBytes === undefined ? RAW_CONTENT_MAX_BYTES : options.maxBytes,
				0,
				RAW_CONTENT_MAX_BYTES,
			);
			const ttl = integer(
				options.ttlMs === undefined ? RAW_CONTENT_STAGING_MS : options.ttlMs,
				1,
				RAW_CONTENT_STAGING_MS,
			);
			const total = integer(
				options.totalMs === undefined ? ttl : options.totalMs,
				ttl,
				RAW_CONTENT_STREAM_MS,
			);
			const createdAt = integer(this.#clock.wallMs(), 0, MAX_TIME - RAW_CONTENT_STAGING_MS);
			const startsAt = monotonic(this.#clock.monotonicMs());
			if (!this.#free(sql, ref.accountId)) refuse();
			const blobId = newId(createdAt);
			const stored = storedAs(sql, ref);
			sql.run(
				`INSERT INTO main.rawcontent_objects
 (id,user_id,account_id,generation,plugin_instance_id,mode,owner_epoch,state,created_at,expires_at,max_bytes,byte_count,chunk_count,sha256)
 VALUES (?,?,?,?,?,?,?,'staged',?,?,?,0,0,'')`,
				[
					blobId,
					ownerId,
					stored.accountId,
					stored.generation,
					stored.pluginInstanceId,
					stored.mode,
					stored.ownerEpoch,
					createdAt,
					createdAt + ttl,
					maxBytes,
				],
			);
			this.#open.set(blobId, startsAt + ttl);
			return this.#writer({
				blobId,
				ownerId,
				ref,
				stored,
				expiresAt: createdAt + ttl,
				startsAt,
				ttlMs: ttl,
				lastsUntil: startsAt + total,
				endsAt: startsAt + ttl,
				maxBytes,
				pending: new Uint8Array(RAW_CONTENT_CHUNK_BYTES),
				hash: createHash("sha256"),
				used: 0,
				total: 0,
				persisted: 0,
				chunks: 0,
				busy: false,
				delivered: false,
				phase: "open",
			});
		});
	}
	#flush(state: WriterState): void {
		if (state.used === 0) return;
		const bytes = Buffer.from(state.pending.subarray(0, state.used));
		try {
			write.call(this.#database, (scope) =>
				this.#work(scope, (sql) => {
					this.#live(state);
					if (this.#account(scope, sql, state.ref) !== state.ownerId) refuse();
					const row = this.#object(sql, state.blobId);
					if (!row) refuse();
					this.#matches(row, state.ownerId, state.stored);
					if (
						row.state !== "staged" ||
						row.ownerEpoch !== state.ref.ownerEpoch ||
						row.byteCount !== state.persisted ||
						row.chunkCount !== state.chunks ||
						row.maxBytes !== state.maxBytes ||
						row.expiresAt !== state.expiresAt
					)
						refuse();
					sql.run(
						"INSERT INTO main.rawcontent_chunks(object_id,seq,bytes,sha256) VALUES(?,?,?,?)",
						[state.blobId, state.chunks, bytes, createHash("sha256").update(bytes).digest("hex")],
					);
					if (
						sql.run(
							"UPDATE main.rawcontent_objects SET byte_count=byte_count+?,chunk_count=chunk_count+1 WHERE id=? AND state='staged'",
							[bytes.length, state.blobId],
						).changes !== 1
					)
						refuse();
				}),
			);
			state.persisted += bytes.length;
			state.chunks++;
			state.pending.fill(0);
			state.used = 0;
		} finally {
			bytes.fill(0);
		}
	}
	#writer(state: WriterState): JsonMemberWriter {
		const stop = (): Promise<void> => {
			state.phase = "aborted";
			this.#open.delete(state.blobId);
			state.pending.fill(0);
			state.used = 0;
			if (state.cleanup) return state.cleanup;
			const cleanup = this.#discard(state);
			state.cleanup = cleanup;
			// A failed cleanup can be repeated; otherwise its bytes stay until their limit.
			void cleanup.catch(() => {
				if (state.cleanup === cleanup) state.cleanup = undefined;
			});
			return cleanup;
		};
		const failed = async (): Promise<never> => {
			if (!state.delivered) {
				try {
					await stop();
				} catch {
					/* Preserve a fixed refusal. */
				}
			}
			throw new RawContentError();
		};
		return Object.freeze({
			write: async (input: Uint8Array, abortSignal: AbortSignal): Promise<void> => {
				let bytes: Uint8Array | undefined;
				try {
					if (state.busy || state.phase !== "open") refuse();
					signal(abortSignal);
					bytes = copyBytes(input);
					if (state.total + bytes.length > state.maxBytes) refuse();
					state.busy = true;
					state.total += bytes.length;
					state.hash.update(bytes);
					await Promise.resolve();
					this.#live(state);
					signal(abortSignal);
					if (bytes.length > 0) this.#prolong(state);
					write.call(this.#database, (scope) =>
						this.#work(scope, (sql) => {
							if (this.#account(scope, sql, state.ref) !== state.ownerId) refuse();
							const row = this.#object(sql, state.blobId);
							if (!row || row.state !== "staged" || row.ownerEpoch !== state.ref.ownerEpoch)
								refuse();
							this.#matches(row, state.ownerId, state.stored);
						}),
					);
					for (let offset = 0; offset < bytes.length; ) {
						this.#live(state);
						signal(abortSignal);
						const count = Math.min(bytes.length - offset, RAW_CONTENT_CHUNK_BYTES - state.used);
						state.pending.set(bytes.subarray(offset, offset + count), state.used);
						state.used += count;
						offset += count;
						if (state.used === RAW_CONTENT_CHUNK_BYTES) {
							this.#flush(state);
							await yieldTurn();
						}
					}
					this.#live(state);
					signal(abortSignal);
				} catch {
					return await failed();
				} finally {
					bytes?.fill(0);
					state.busy = false;
				}
			},
			commit: async (abortSignal: AbortSignal, message?: JsonMemberMessage): Promise<BlobRef> => {
				try {
					if (state.busy || state.phase !== "open") refuse();
					signal(abortSignal);
					state.busy = true;
					this.#live(state);
					this.#flush(state);
					const sha256 = state.hash.digest("hex");
					write.call(this.#database, (scope) =>
						this.#work(scope, (sql) => {
							this.#live(state);
							if (this.#account(scope, sql, state.ref) !== state.ownerId) refuse();
							const row = this.#object(sql, state.blobId);
							if (!row) refuse();
							this.#matches(row, state.ownerId, state.stored);
							if (
								row.state !== "staged" ||
								row.ownerEpoch !== state.ref.ownerEpoch ||
								row.byteCount !== state.total ||
								row.chunkCount !== state.chunks ||
								state.persisted !== state.total
							)
								refuse();
							if (
								sql.run(
									"UPDATE main.rawcontent_objects SET state='committed',sha256=?,sent_id=? WHERE id=? AND state='staged'",
									[sha256, sentId(message), state.blobId],
								).changes !== 1
							)
								refuse();
						}),
					);
					state.phase = "committed";
					this.#open.delete(state.blobId);
					await Promise.resolve();
					signal(abortSignal);
					if (state.phase !== "committed") refuse();
					state.delivered = true;
					return Object.freeze({ ref: state.blobId });
				} catch {
					return await failed();
				} finally {
					state.busy = false;
				}
			},
			abort: stop,
		});
	}
	async #discard(state: WriterState): Promise<void> {
		while (this.#discardBatch(state)) await yieldTurn();
	}
	#discardBatch(state: WriterState): boolean {
		try {
			return write.call(this.#database, (scope) => {
				const sql = sqlFor.call(this.#database, scope);
				const row = this.#object(sql, state.blobId);
				if (!row) return false;
				this.#matches(row, state.ownerId, state.stored);
				if (row.ownerEpoch !== state.ref.ownerEpoch) refuse();
				return this.#remove(sql, state.blobId).more;
			}) as boolean;
		} catch (error) {
			const code = (error as { code?: unknown } | null | undefined)?.code;
			if (typeof code === "string" && UNWRITABLE.test(code)) throw new RawContentUnwritableError();
			return refuse();
		}
	}
	#remove(sql: SqlTransaction, blobId: string, limit: number = DELETE_BATCH): RawStagingCleanup {
		sql.run("UPDATE main.rawcontent_objects SET state='discarding',sha256='' WHERE id=?", [blobId]);
		const deleted = sql.run(
			`DELETE FROM main.rawcontent_chunks WHERE object_id=? AND seq IN
 (SELECT seq FROM main.rawcontent_chunks WHERE object_id=? ORDER BY seq LIMIT ?)`,
			[blobId, blobId, limit],
		).changes;
		const more = !!sql.get("SELECT 1 FROM main.rawcontent_chunks WHERE object_id=? LIMIT 1", [
			blobId,
		]);
		const removed = more
			? 0
			: sql.run("DELETE FROM main.rawcontent_objects WHERE id=? AND state<>'committed'", [blobId])
					.changes;
		return Object.freeze({ deletedChunks: deleted, deletedObjects: removed, more });
	}
	read(
		scope: WorkScope,
		input: MetadataAccountRef,
		blob: BlobRef,
		offset: number = 0,
		maxBytes: number = RAW_CONTENT_CHUNK_BYTES,
	): RawContentSlice {
		return this.#read(scope, input, blob, offset, maxBytes, false);
	}
	/** Like `read`, for the owner's export: also when the account syncs no more but its mail is kept. */
	readKept(
		scope: WorkScope,
		input: MetadataAccountRef,
		blob: BlobRef,
		offset: number = 0,
		maxBytes: number = RAW_CONTENT_CHUNK_BYTES,
	): RawContentSlice {
		return this.#read(scope, input, blob, offset, maxBytes, true);
	}
	#read(
		scope: WorkScope,
		input: MetadataAccountRef,
		blob: BlobRef,
		offset: number,
		maxBytes: number,
		kept: boolean,
	): RawContentSlice {
		return this.#work(scope, (sql) => {
			const ref = reference(input),
				ownerId = this.#account(scope, sql, ref, kept);
			const blobId = id(fields(blob, ["ref"]).ref);
			const row = this.#object(sql, blobId);
			if (!row || row.state !== "committed" || !/^[0-9a-f]{64}$/.test(row.sha256)) refuse();
			this.#matches(row, ownerId, storedAs(sql, ref));
			if (row.chunkCount !== Math.ceil(row.byteCount / RAW_CONTENT_CHUNK_BYTES)) refuse();
			const layout = sql.get<{
				count: number;
				bytes: number | null;
				first: number | null;
				last: number | null;
			}>(
				"SELECT count(*) AS count,sum(length(bytes)) AS bytes,min(seq) AS first,max(seq) AS last FROM main.rawcontent_chunks WHERE object_id=?",
				[blobId],
			);
			if (
				!layout ||
				layout.count !== row.chunkCount ||
				(layout.bytes ?? 0) !== row.byteCount ||
				(row.chunkCount > 0 && (layout.first !== 0 || layout.last !== row.chunkCount - 1))
			)
				refuse();
			const start = integer(offset, 0, row.byteCount),
				count = Math.min(integer(maxBytes, 1, RAW_CONTENT_CHUNK_BYTES), row.byteCount - start);
			const result = new Uint8Array(count);
			for (let copied = 0; copied < count; ) {
				const position = start + copied,
					sequence = Math.floor(position / RAW_CONTENT_CHUNK_BYTES);
				const chunk = sql.get<{ bytes: Uint8Array | null; sha256: string | null }>(
					`SELECT
 CASE WHEN typeof(bytes)='blob' AND length(bytes) BETWEEN 1 AND ${RAW_CONTENT_CHUNK_BYTES} THEN bytes END AS bytes,
 CASE WHEN typeof(sha256)='text' AND length(sha256)=64 THEN sha256 END AS sha256
 FROM main.rawcontent_chunks WHERE object_id=? AND seq=?`,
					[blobId, sequence],
				);
				const expected = Math.min(
					RAW_CONTENT_CHUNK_BYTES,
					row.byteCount - sequence * RAW_CONTENT_CHUNK_BYTES,
				);
				if (
					!chunk ||
					!chunk.bytes ||
					chunk.bytes.length !== expected ||
					typeof chunk.sha256 !== "string" ||
					createHash("sha256").update(chunk.bytes).digest("hex") !== chunk.sha256
				)
					refuse();
				const from = position % RAW_CONTENT_CHUNK_BYTES,
					take = Math.min(count - copied, chunk.bytes.length - from);
				result.set(chunk.bytes.subarray(from, from + take), copied);
				copied += take;
			}
			return Object.freeze({
				bytes: result,
				nextOffset: start + count === row.byteCount ? null : start + count,
				totalBytes: row.byteCount,
				sha256: row.sha256,
			});
		});
	}
	/** Removes unfinished objects after their limit, but never the object of an open writer. */
	expireStaging(scope: WorkScope): RawStagingCleanup {
		return this.#work(scope, (sql) => {
			const owner = this.#owner(sql),
				wall = integer(this.#clock.wallMs(), 0, MAX_TIME),
				now = monotonic(this.#clock.monotonicMs());
			for (const [blobId, endsAt] of this.#open) if (now >= endsAt) this.#open.delete(blobId);
			const [next, ...others] = [
				...sql.all<{ id: string }>(BEGUN, [owner]),
				...sql.all<{ id: string }>(EXPIRED, [owner, wall, wall, this.#open.size + 2]),
			].filter((row) => !this.#open.has(row.id));
			if (!next) return NOTHING;
			const result = this.#remove(sql, id(next.id));
			return Object.freeze({ ...result, more: result.more || others.length > 0 });
		});
	}
	/**
	 * Removes stored objects that nothing has referred to for a day, such as a message whose hub was
	 * killed before it could record it. Each call goes on where the last one ended; `more` is false
	 * once every object was looked at.
	 */
	expireUnreferenced(scope: WorkScope): RawStagingCleanup {
		return this.#work(scope, (sql) => {
			const owner = this.#owner(sql),
				begun = sql.get<{ id: string }>(BEGUN, [owner]);
			if (begun) return Object.freeze({ ...this.#remove(sql, id(begun.id)), more: true });
			const rows = sql.all<{ id: string; expiresAt: number; unreferenced: number }>(UNREFERENCED, [
				owner,
				this.#settledMs() - UNREFERENCED_MS,
				this.#searched.expiresAt,
				this.#searched.id,
			]);
			const lost = rows.filter((row) => row.unreferenced === 1);
			if (lost.length === 0) {
				const last = rows.length < SEARCH_BATCH ? undefined : rows.at(-1);
				this.#searched = last ?? SEARCH_START;
				return Object.freeze({ ...NOTHING, more: last !== undefined });
			}
			let deletedChunks = 0,
				deletedObjects = 0;
			for (const row of lost) {
				const result = this.#remove(sql, id(row.id), DELETE_BATCH - deletedChunks);
				deletedChunks += result.deletedChunks;
				deletedObjects += result.deletedObjects;
				if (deletedChunks === DELETE_BATCH) break;
			}
			return Object.freeze({ deletedChunks, deletedObjects, more: true });
		});
	}
	/** The wall clock without its jumps forward since the start: they make nothing here old. */
	#settledMs(): number {
		const wall = integer(this.#clock.wallMs(), 0, MAX_TIME);
		return Math.floor(Math.min(wall, monotonic(this.#clock.monotonicMs()) + this.#lead));
	}
}
