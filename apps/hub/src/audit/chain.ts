import { createHmac, timingSafeEqual } from "node:crypto";
import { types } from "node:util";
import { AuditEvent } from "@draftyak/protocol/entities/audit";
import { canonicalize } from "@draftyak/protocol/jcs";
import { type Clock, systemClock } from "../kernel/clock.ts";
import {
	afterScope,
	isStoreReader,
	type ReadStamp,
	readStamp,
	sameReadStamp,
} from "../store/read-stamp.ts";
import type { SqlReader, SqlTransaction } from "../store/store.ts";
import { auditHeadTag } from "./head.ts";

export type AuditInput = AuditEvent;
interface AuditRow {
	seq: number;
	id: string;
	at: number;
	action: string;
	actor_kind: string;
	actor_id: string | null;
	refs: string;
	previous: string;
	mac: string;
}
interface Head {
	audit_seq: number;
	audit_head: string;
	audit_tag: string;
}
interface Segment {
	readonly stamp: ReadStamp;
	readonly from: number;
	readonly previous: string;
	readonly seq: number;
	readonly mac: string;
	/** Monotonic time at which the read that these rows belong to began. */
	readonly readAt: number;
}
/** A full read in steps: the head it reads up to, and the last row it has read so far. */
interface Pass {
	readonly stamp: ReadStamp;
	readonly readAt: number;
	readonly head: Head;
	readonly seq: number;
	readonly mac: string;
}
export interface AuditStep {
	readonly rows: number;
	readonly more: boolean;
}
export interface AuditExportOptions {
	readonly afterSeq?: number;
	readonly limit?: number;
}
export interface AuditExportHead {
	readonly seq: number;
	readonly mac: string;
}
export interface AuditExportPage {
	readonly jsonl: string;
	readonly count: number;
	readonly nextAfterSeq: number | null;
	readonly head: AuditExportHead;
}
export interface AuditPage {
	/** Newest first. */
	readonly events: readonly AuditEvent[];
	/** The last event shown while older ones remain; null once the page reaches the first. */
	readonly nextId: string | null;
}
export const AUDIT_VERIFY_BATCH_SIZE: number = 128;
export const AUDIT_PAGE_MAX_EVENTS: number = 50;
/** The first check this long after the last full read began reads every row again. */
export const AUDIT_FULL_READ_MS: number = 24 * 60 * 60_000;
/** Called through this often, verifyStep has always read the log before a check has to. */
export const AUDIT_STEPS_EVERY_MS: number = 23 * 60 * 60_000;
export const AUDIT_STEP_ROWS: number = 8 * AUDIT_VERIFY_BATCH_SIZE;
export const AUDIT_EXPORT_MAX_EVENTS: number = 1000;
export const AUDIT_EXPORT_MAX_BYTES: number = 2 * 1024 * 1024;
const HASH = /^[0-9a-f]{64}$/;
const matches = (value: unknown): value is string =>
	typeof value === "string" && HASH.exec(value)?.[0] === value;
const HEAD_SQL = [
	"SELECT CASE WHEN typeof(audit_seq)='integer' AND audit_seq BETWEEN 0 AND 9007199254740991 THEN audit_seq ELSE NULL END AS audit_seq,",
	"CASE WHEN typeof(audit_head)='text' AND length(CAST(audit_head AS BLOB))<=64 THEN audit_head ELSE NULL END AS audit_head,",
	"CASE WHEN typeof(audit_tag)='text' AND length(CAST(audit_tag AS BLOB))=64 THEN audit_tag ELSE NULL END AS audit_tag",
	"FROM main.audit_meta WHERE singleton=1",
].join(" ");
// Every variable-width stored field is bounded before crossing into JavaScript.
const ROW_SQL = [
	"SELECT CASE WHEN typeof(seq)='integer' AND seq BETWEEN 1 AND 9007199254740991 THEN seq ELSE NULL END AS seq,",
	"CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))=26 THEN id ELSE NULL END AS id,",
	"CASE WHEN typeof(at)='integer' AND at BETWEEN 0 AND 9007199254740991 THEN at ELSE NULL END AS at,",
	"CASE WHEN typeof(action)='text' AND length(CAST(action AS BLOB)) BETWEEN 1 AND 64 THEN action ELSE NULL END AS action,",
	"CASE WHEN typeof(actor_kind)='text' AND length(CAST(actor_kind AS BLOB)) BETWEEN 3 AND 7 THEN actor_kind ELSE NULL END AS actor_kind,",
	"CASE WHEN actor_id IS NULL OR (typeof(actor_id)='text' AND length(CAST(actor_id AS BLOB))=26) THEN actor_id ELSE '!' END AS actor_id,",
	"CASE WHEN typeof(refs)='text' AND length(CAST(refs AS BLOB)) BETWEEN 2 AND 4096 THEN refs ELSE NULL END AS refs,",
	"CASE WHEN typeof(previous)='text' AND length(CAST(previous AS BLOB)) IN(0,64) THEN previous ELSE NULL END AS previous,",
	"CASE WHEN typeof(mac)='text' AND length(CAST(mac AS BLOB))=64 THEN mac ELSE NULL END AS mac",
].join(" ");
const BATCH_SQL = `${ROW_SQL} FROM main.audit_events WHERE main.audit_events.seq>? AND main.audit_events.seq<=? ORDER BY main.audit_events.seq LIMIT ?`;
const ANCHOR_SQL = `${ROW_SQL} FROM main.audit_events WHERE main.audit_events.seq=?`;
const POSITION_SQL = "SELECT seq FROM main.audit_events WHERE id=?";
const SURPLUS_SQL = "SELECT 1 FROM main.audit_events WHERE seq<1 OR seq>? LIMIT 1";

class AuditVerificationError extends Error {}
const chainFailure = (): Error => new AuditVerificationError("Audit chain verification failed");
const headFailure = (): Error => new AuditVerificationError("Audit head verification failed");
const equalMac = (actual: string, expected: string): boolean =>
	matches(actual) && timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
const sameHead = (left: Head, right: Head): boolean =>
	left.audit_seq === right.audit_seq &&
	left.audit_head === right.audit_head &&
	left.audit_tag === right.audit_tag;
// The store's own writes only append; another connection's commit or a schema change ends reuse.
const sameFile = (left: ReadStamp, right: ReadStamp): boolean =>
	left.owner === right.owner &&
	left.dataVersion === right.dataVersion &&
	left.schemaVersion === right.schemaVersion;
const sameScope = (left: ReadStamp, right: ReadStamp): boolean =>
	left.revision === right.revision && sameFile(left, right);

function pageOptions(options: AuditExportOptions): { afterSeq: number; limit: number } {
	if (
		options === null ||
		typeof options !== "object" ||
		types.isProxy(options) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(options))
	)
		throw new Error("Invalid export options");
	if (Reflect.ownKeys(options).some((key) => key !== "afterSeq" && key !== "limit"))
		throw new Error("Invalid export options");
	const value = (name: string, fallback: number): number => {
		const descriptor = Object.getOwnPropertyDescriptor(options, name);
		if (!descriptor) return fallback;
		if (!("value" in descriptor)) throw new Error("Invalid export options");
		if (descriptor.value === undefined) return fallback;
		if (!Number.isSafeInteger(descriptor.value)) throw new Error("Invalid export options");
		return descriptor.value as number;
	};
	const afterSeq = value("afterSeq", 0),
		limit = value("limit", 100);
	if (afterSeq < 0 || limit < 1 || limit > AUDIT_EXPORT_MAX_EVENTS)
		throw new Error("Invalid export options");
	return { afterSeq, limit };
}
function validate(input: unknown): AuditEvent {
	const parsed = AuditEvent.safeParse(input);
	if (!parsed.success || Object.keys(parsed.data.refs).length > 32)
		throw new Error("Audit metadata is invalid");
	return parsed.data;
}

/**
 * The append-only audit log. Each row's MAC covers the one before it, and the tagged head names the
 * last. The first check of a chain reads every row, and so does the first one a day after the last
 * full read began. The checks in between count the rows, authenticate the head and read only the
 * rows after the last one that is already checked. So a change to an older row, by something that
 * writes through the store's own connection, is found by the next full read and not before it.
 */
export class AuditChain {
	readonly #key: Buffer;
	readonly #clock: Pick<Clock, "monotonicMs">;
	#destroyed = false;
	// One bounded resume position. It retains no reader, database or caller callback.
	#resume: { stamp: ReadStamp; head: Head; afterSeq: number; previous: string } | undefined;
	readonly #segments = new WeakMap<SqlReader, Segment>();
	// The committed rows from the first on that are checked already. A rolled-back write never moves it.
	#point: Segment | undefined;
	#pass: Pass | undefined;
	constructor(key: Uint8Array, clock: Pick<Clock, "monotonicMs"> = systemClock) {
		if (key.byteLength !== 32) throw new Error("Invalid audit key");
		this.#clock = clock;
		this.#key = Buffer.alloc(32);
		this.#key.set(key);
	}
	#mac(row: Omit<AuditRow, "mac">): string {
		if (this.#destroyed) throw new Error("Audit is locked");
		return createHmac("sha256", this.#key)
			.update("draftyak/audit/v1\n")
			.update(canonicalize(row))
			.digest("hex");
	}
	append(tx: SqlTransaction, input: AuditEvent): void {
		const event = validate(input),
			head = this.#head(tx);
		if (!Number.isSafeInteger(head.audit_seq + 1)) throw new Error("Audit head is unavailable");
		const row = {
			seq: head.audit_seq + 1,
			id: event.id,
			at: event.at,
			action: event.action,
			actor_kind: event.actor.kind,
			actor_id: event.actor.id,
			refs: canonicalize(event.refs),
			previous: head.audit_head,
		};
		const mac = this.#mac(row),
			tag = auditHeadTag(this.#key, row.seq, mac);
		tx.run(
			"INSERT INTO main.audit_events(seq,id,at,action,actor_kind,actor_id,refs,previous,mac) VALUES(?,?,?,?,?,?,?,?,?)",
			[
				row.seq,
				row.id,
				row.at,
				row.action,
				row.actor_kind,
				row.actor_id,
				row.refs,
				row.previous,
				mac,
			],
		);
		if (
			tx.run(
				"UPDATE main.audit_meta SET audit_seq=?,audit_head=?,audit_tag=? WHERE singleton=1 AND audit_seq=? AND audit_head=? AND audit_tag=?",
				[row.seq, mac, tag, head.audit_seq, head.audit_head, head.audit_tag],
			).changes !== 1
		)
			throw new Error("Audit append conflicted");
	}
	#head(db: SqlReader): Head {
		if (this.#destroyed) throw new Error("Audit is locked");
		const head = db.get<Head>(HEAD_SQL);
		if (
			!head ||
			!Number.isSafeInteger(head.audit_seq) ||
			head.audit_seq < 0 ||
			(head.audit_seq === 0 ? head.audit_head !== "" : !matches(head.audit_head)) ||
			!equalMac(head.audit_tag, auditHeadTag(this.#key, head.audit_seq, head.audit_head))
		)
			throw headFailure();
		return head;
	}
	#event(row: AuditRow): AuditEvent {
		if (typeof row.refs !== "string") throw chainFailure();
		const event = validate({
			id: row.id,
			at: row.at,
			action: row.action,
			actor: { kind: row.actor_kind, id: row.actor_id },
			refs: JSON.parse(row.refs),
		});
		if (canonicalize(event.refs) !== row.refs) throw chainFailure();
		return event;
	}
	#rows(
		db: SqlReader,
		seq: number,
		end: number,
		previous: string,
		accept?: (row: AuditRow, event: AuditEvent) => void,
	): { seq: number; previous: string } {
		while (seq < end) {
			const rows = db.all<AuditRow>(BATCH_SQL, [seq, end, AUDIT_VERIFY_BATCH_SIZE]);
			if (!Array.isArray(rows) || !rows.length || rows.length > AUDIT_VERIFY_BATCH_SIZE)
				throw chainFailure();
			for (const row of rows) {
				if (
					!Number.isSafeInteger(row.seq) ||
					row.seq !== seq + 1 ||
					row.seq > end ||
					typeof row.previous !== "string" ||
					row.previous !== previous ||
					!matches(row.mac)
				)
					throw chainFailure();
				const event = this.#event(row);
				const { mac, ...body } = row;
				if (!equalMac(mac, this.#mac(body))) throw chainFailure();
				seq = row.seq;
				previous = mac;
				accept?.(row, event);
			}
		}
		return { seq, previous };
	}
	#count(db: SqlReader, head: Head): void {
		const count = db.get<{ events: number }>("SELECT COUNT(*) AS events FROM main.audit_events");
		if (!count || !Number.isSafeInteger(count.events) || count.events !== head.audit_seq)
			throw headFailure();
	}
	/**
	 * One row for every place from 1 to the head: as many as the head says, and none elsewhere.
	 * SQLite counts the entries of the id index: a missing row whose entry stayed isn't seen here.
	 */
	#complete(db: SqlReader, head: Head): void {
		this.#count(db, head);
		if (db.get(SURPLUS_SQL, [head.audit_seq]) !== undefined) throw headFailure();
	}
	#anchor(db: SqlReader, seq: number, mac: string): void {
		if (seq === 0) {
			if (mac !== "") throw chainFailure();
			return;
		}
		const row = db.get<AuditRow>(ANCHOR_SQL, [seq]);
		if (!row || row.seq !== seq || !equalMac(row.mac, mac)) throw chainFailure();
		this.#event(row);
		const { mac: actual, ...body } = row;
		if (!equalMac(actual, this.#mac(body))) throw chainFailure();
	}
	#first(db: SqlReader, seq: number): Pick<AuditRow, "id" | "previous" | "mac"> {
		const row = db.get<AuditRow>(ANCHOR_SQL, [seq]);
		if (
			!row ||
			row.seq !== seq ||
			typeof row.previous !== "string" ||
			(seq === 1 ? row.previous !== "" : !matches(row.previous)) ||
			!matches(row.mac)
		)
			throw chainFailure();
		this.#event(row);
		const { mac, ...body } = row;
		if (!equalMac(mac, this.#mac(body))) throw chainFailure();
		return { id: row.id, previous: row.previous, mac };
	}
	#verifyPages(db: SqlReader, accept?: (row: AuditRow, event: AuditEvent) => void): Head {
		const head = this.#head(db);
		this.#count(db, head);
		const final = this.#rows(db, 0, head.audit_seq, "", accept);
		if (final.previous !== head.audit_head || !sameHead(head, this.#head(db))) throw headFailure();
		this.#count(db, head);
		return head;
	}
	/** Keeps the rows for this scope and, if it reaches back to the first one, for later scopes. */
	#remember(db: SqlReader, segment: Segment): void {
		if (!this.#segments.has(db))
			afterScope(db, () => {
				const last = this.#segments.get(db);
				if (last?.from === 1) this.#point = last;
			});
		this.#segments.set(db, segment);
	}
	/** After a failed check of the store's log, the next one reads every row. */
	#forget(db: SqlReader): void {
		this.#segments.delete(db);
		if (!isStoreReader(db)) return;
		this.#point = undefined;
		this.#pass = undefined;
	}
	/** The error a failed check reports. */
	#refusal(db: SqlReader, error: unknown): Error {
		this.#forget(db);
		if (this.#destroyed) return new Error("Audit is locked");
		return error instanceof AuditVerificationError ? error : chainFailure();
	}
	/** Whether the last full read of this file began less than `ms` ago. */
	#recent(stamp: ReadStamp, ms: number): boolean {
		if (!this.#point || !sameFile(this.#point.stamp, stamp)) return false;
		const age = this.#clock.monotonicMs() - this.#point.readAt;
		return age >= 0 && age < ms;
	}
	/** The checked rows a check can start after: this scope's own, or those of earlier scopes. */
	#known(db: SqlReader, stamp: ReadStamp, head: Head): Segment | undefined {
		const own = this.#segments.get(db),
			point = this.#point;
		if (own && sameScope(own.stamp, stamp) && head.audit_seq >= own.seq) return own;
		if (!point || head.audit_seq < point.seq || !this.#recent(stamp, AUDIT_FULL_READ_MS))
			return undefined;
		try {
			this.#anchor(db, point.seq, point.mac);
			return point;
		} catch {
			// Not proof of a change yet. The full read that follows decides.
			return undefined;
		}
	}
	#whole(db: SqlReader): void {
		try {
			const stamp = readStamp(db),
				readAt = this.#clock.monotonicMs(),
				head = this.#verifyPages(db);
			if (!stamp) return;
			if (!sameReadStamp(stamp, readStamp(db))) throw chainFailure();
			this.#remember(db, {
				stamp,
				from: 1,
				previous: "",
				seq: head.audit_seq,
				mac: head.audit_head,
				readAt,
			});
		} catch (error) {
			throw this.#refusal(db, error);
		}
	}
	#segment(db: SqlReader, fromSeq: number): void {
		try {
			const stamp = readStamp(db),
				head = this.#head(db);
			if (!Number.isSafeInteger(fromSeq) || fromSeq < 1 || fromSeq > head.audit_seq)
				throw chainFailure();
			this.#count(db, head);
			const known = stamp && this.#known(db, stamp, head),
				readAt = known ? known.readAt : this.#clock.monotonicMs();
			let from = fromSeq,
				previous: string;
			if (known) {
				if (this.#rows(db, known.seq, head.audit_seq, known.mac).previous !== head.audit_head)
					throw headFailure();
				if (fromSeq < known.from) {
					const first = this.#first(db, fromSeq);
					if (this.#rows(db, fromSeq, known.from - 1, first.mac).previous !== known.previous)
						throw chainFailure();
					previous = first.previous;
				} else {
					from = known.from;
					previous = known.previous;
				}
			} else {
				const first = fromSeq === 1 ? { previous: "", mac: "" } : this.#first(db, fromSeq),
					start = fromSeq === 1 ? 0 : fromSeq;
				if (this.#rows(db, start, head.audit_seq, first.mac).previous !== head.audit_head)
					throw headFailure();
				previous = first.previous;
			}
			if (!sameHead(head, this.#head(db))) throw headFailure();
			this.#count(db, head);
			if (stamp) {
				if (!sameReadStamp(stamp, readStamp(db))) throw chainFailure();
				this.#remember(db, {
					stamp,
					from,
					previous,
					seq: head.audit_seq,
					mac: head.audit_head,
					readAt,
				});
			}
		} catch (error) {
			throw this.#refusal(db, error);
		}
	}
	#check(db: SqlReader): void {
		try {
			if (this.#head(db).audit_seq === 0) this.#whole(db);
			else this.#segment(db, 1);
		} catch (error) {
			throw this.#refusal(db, error);
		}
	}
	/**
	 * Authenticates the chain: its tagged head, the row count and every row that no earlier check
	 * has read. It reads all of them the first time, a day after the last full read began, after a
	 * failed check, after another connection's commit or a schema change, if the last checked row is
	 * no longer in place, and always for a reader that the store did not issue.
	 */
	verify(db: SqlReader): void {
		this.#check(db);
	}
	/** Reads and authenticates every row, whatever was checked before: for backups and restores. */
	verifyWhole(db: SqlReader): void {
		this.#whole(db);
	}
	/**
	 * Authenticates the rows from fromSeq through the tag-checked head and the total count, except
	 * those that this scope or an earlier check has read; rows before fromSeq are left to verify.
	 */
	verifySegment(db: SqlReader, fromSeq: number): void {
		this.#segment(db, fromSeq);
	}
	/** The same check as verify, for callers that repeat it in one scope. */
	verifyScope(db: SqlReader): void {
		this.#check(db);
	}
	/**
	 * One step of a full read that lets other work in between. Call it in reads of their own until
	 * `more` is false. The first step pins the head; the steps read up to it and on to the rows
	 * appended meanwhile, and the last one ends in the head as it is then. It has nothing to do
	 * within an hour of a full read. If another connection writes in between, the next check reads
	 * every row itself. A failed step counts as a failed check.
	 */
	verifyStep(db: SqlReader): AuditStep {
		try {
			const stamp = readStamp(db);
			if (!stamp) throw chainFailure();
			const head = this.#head(db),
				started = this.#pass;
			if (
				started
					? !sameFile(started.stamp, stamp)
					: this.#recent(stamp, AUDIT_FULL_READ_MS - AUDIT_STEPS_EVERY_MS)
			) {
				this.#pass = undefined;
				return { rows: 0, more: false };
			}
			const pass = started ?? {
				stamp,
				readAt: this.#clock.monotonicMs(),
				head,
				seq: 0,
				mac: "",
			};
			const end = Math.min(pass.seq + AUDIT_STEP_ROWS, pass.head.audit_seq),
				rows = end - pass.seq,
				{ previous: mac } = this.#rows(db, pass.seq, end, pass.mac),
				pinned = end === pass.head.audit_seq,
				more = end < head.audit_seq;
			if (pinned && mac !== pass.head.audit_head) throw headFailure();
			if (!more) {
				if (end !== head.audit_seq || mac !== head.audit_head) throw headFailure();
				this.#count(db, head);
			}
			if (!sameReadStamp(stamp, readStamp(db))) throw chainFailure();
			if (more) this.#pass = { ...pass, head: pinned ? head : pass.head, seq: end, mac };
			else {
				this.#pass = undefined;
				this.#remember(db, { stamp, from: 1, previous: "", seq: end, mac, readAt: pass.readAt });
			}
			return { rows, more };
		} catch (error) {
			throw this.#refusal(db, error);
		}
	}
	/**
	 * The latest events, or those right before the event beforeId names; undefined when there is no
	 * such event. Every row shown, its place in the chain and the head are authenticated. A surplus
	 * row anywhere is an error, and so is a missing one while the id index is intact. What the other
	 * rows say is left to verify.
	 */
	page(db: SqlReader, beforeId: string | null): AuditPage | undefined {
		try {
			const stamp = readStamp(db),
				head = this.#head(db);
			this.#complete(db, head);
			let end = head.audit_seq,
				mac = head.audit_head;
			if (beforeId !== null) {
				const newer = db.get<{ seq: number }>(POSITION_SQL, [beforeId]);
				if (!newer) return undefined;
				const { id, previous } = this.#first(db, newer.seq);
				// An index named the place; only the row itself says which event is there.
				if (id !== beforeId) throw chainFailure();
				mac = previous;
				end = newer.seq - 1;
			}
			const start = Math.max(0, end - AUDIT_PAGE_MAX_EVENTS),
				events: AuditEvent[] = [];
			const page = this.#rows(
				db,
				start,
				end,
				start === 0 ? "" : this.#first(db, start).mac,
				(_row, event) => events.unshift(event),
			);
			if (page.previous !== mac || !sameHead(head, this.#head(db))) throw headFailure();
			// An unchanged stamp says that nothing was written since the first count.
			if (!stamp) this.#complete(db, head);
			else if (!sameReadStamp(stamp, readStamp(db))) throw chainFailure();
			return Object.freeze({
				events: Object.freeze(events),
				nextId: start === 0 ? null : (events.at(-1)?.id ?? null),
			});
		} catch (error) {
			throw this.#refusal(db, error);
		}
	}
	/** A page is released only after its pinned chain and final authenticated head verify. */
	exportVerifiedJsonl(db: SqlReader, options: AuditExportOptions = {}): AuditExportPage {
		try {
			const { afterSeq, limit } = pageOptions(options),
				stamp = readStamp(db);
			const lines: string[] = [];
			let bytes = 0,
				last = afterSeq,
				lastMac: string | undefined = afterSeq === 0 ? "" : undefined,
				pageFull = false;
			const accept = (row: AuditRow, event: AuditEvent): void => {
				if (row.seq === afterSeq) lastMac = row.mac;
				if (row.seq <= afterSeq || lines.length >= limit || pageFull) return;
				const line = `${canonicalize({ ...event, seq: row.seq, previous: row.previous, mac: row.mac })}\n`;
				const size = Buffer.byteLength(line, "utf8");
				if (bytes + size > AUDIT_EXPORT_MAX_BYTES) {
					pageFull = true;
					return;
				}
				bytes += size;
				lines.push(line);
				last = row.seq;
				lastMac = row.mac;
			};
			let head: Head;
			if (
				this.#resume &&
				afterSeq === this.#resume.afterSeq &&
				stamp?.owner === this.#resume.stamp.owner &&
				stamp?.dataVersion === this.#resume.stamp.dataVersion &&
				stamp?.schemaVersion === this.#resume.stamp.schemaVersion
			) {
				try {
					head = this.#head(db);
					if (head.audit_seq < this.#resume.head.audit_seq) throw headFailure();
					this.#count(db, head);
					this.#anchor(db, this.#resume.head.audit_seq, this.#resume.head.audit_head);
					this.#anchor(db, afterSeq, this.#resume.previous);
					const tail = this.#rows(
						db,
						this.#resume.head.audit_seq,
						head.audit_seq,
						this.#resume.head.audit_head,
					);
					if (tail.previous !== head.audit_head) throw headFailure();
					lastMac = this.#resume.previous;
					const final = this.#rows(
						db,
						afterSeq,
						Math.min(head.audit_seq, afterSeq + limit),
						lastMac,
						accept,
					);
					if (
						(final.seq === head.audit_seq && final.previous !== head.audit_head) ||
						!sameHead(head, this.#head(db))
					)
						throw headFailure();
					this.#count(db, head);
				} catch {
					// A rolled-back write can invalidate a checkpoint without corrupting the chain.
					this.#resume = undefined;
					lines.length = 0;
					bytes = 0;
					last = afterSeq;
					lastMac = afterSeq === 0 ? "" : undefined;
					pageFull = false;
					head = this.#verifyPages(db, accept);
				}
			} else head = this.#verifyPages(db, accept);
			if (afterSeq > head.audit_seq || (stamp && !sameReadStamp(stamp, readStamp(db))))
				throw chainFailure();
			this.#resume =
				stamp && lastMac !== undefined
					? { stamp, head, afterSeq: last, previous: lastMac }
					: undefined;
			return Object.freeze({
				jsonl: lines.join(""),
				count: lines.length,
				nextAfterSeq: last < head.audit_seq ? last : null,
				head: Object.freeze({ seq: head.audit_seq, mac: head.audit_head }),
			});
		} catch {
			this.#resume = undefined;
			this.#forget(db);
			throw new Error("Audit export unavailable");
		}
	}
	destroy(): void {
		this.#key.fill(0);
		this.#resume = undefined;
		this.#point = undefined;
		this.#pass = undefined;
		this.#destroyed = true;
	}
}
