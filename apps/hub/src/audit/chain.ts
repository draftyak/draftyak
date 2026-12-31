import { createHmac, timingSafeEqual } from "node:crypto";
import { types } from "node:util";
import { AuditEvent } from "@draftyak/protocol/entities/audit";
import { canonicalize } from "@draftyak/protocol/jcs";
import { type Clock, systemClock } from "../kernel/clock.ts";
import { type ReadStamp, readStamp, sameReadStamp } from "../store/read-stamp.ts";
import {
	afterCommit,
	dropPages,
	dropStalePages,
	isStoreReader,
	type SqlReader,
	type SqlTransaction,
	type SqlValue,
	type StoreProof,
	storeProof,
} from "../store/store.ts";
import { auditHeadTag } from "./head.ts";
import { NamedRows } from "./named-rows.ts";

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
/** Rows that a check has authenticated, and what the store could prove then. */
interface Segment {
	readonly proof: StoreProof;
	/** Whether the triggers were in place. */
	readonly guarded: boolean;
	readonly from: number;
	readonly previous: string;
	readonly seq: number;
	readonly mac: string;
	/** Monotonic time at which the read that these rows belong to began. */
	readonly readAt: number;
	/** The ids that the rows name are the first `named` in here. */
	readonly names: NamedRows;
	readonly named: number;
}
/** A full read in steps: the head it reads up to, and the last row it has read so far. */
interface Pass {
	readonly proof: StoreProof;
	readonly readAt: number;
	readonly head: Head;
	readonly seq: number;
	readonly mac: string;
	readonly names: NamedRows;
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
/** A look-up reads so many rows at once, and the whole log if more than that are still unread. */
export const AUDIT_LOOKUP_MAX_PLACES: number = 1000;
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
const UNREAD_SQL = `SELECT seq FROM main.audit_events WHERE seq<1 OR seq>? LIMIT ${AUDIT_LOOKUP_MAX_PLACES + 1}`;
const LOOKUP_SOURCE = /\bFROM main\.audit_events(?: NOT INDEXED)?(?= WHERE )/;
// As 0001_chain.sql creates them: no statement of this connection can change or remove a row.
const GUARDS = ["audit_no_update BEFORE UPDATE", "audit_no_delete BEFORE DELETE"].map(
	(guard) =>
		`CREATE TRIGGER ${guard} ON audit_events BEGIN\n  SELECT RAISE(ABORT, 'Audit is append only');\nEND`,
);
const GUARDS_SQL =
	"SELECT COUNT(*) AS guards FROM main.sqlite_schema WHERE type='trigger' AND sql IN (?,?)";

class AuditVerificationError extends Error {}
const chainFailure = (): Error => new AuditVerificationError("Audit chain verification failed");
const headFailure = (): Error => new AuditVerificationError("Audit head verification failed");
const equalMac = (actual: string, expected: string): boolean =>
	matches(actual) && timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
const sameHead = (left: Head, right: Head): boolean =>
	left.audit_seq === right.audit_seq &&
	left.audit_head === right.audit_head &&
	left.audit_tag === right.audit_tag;
// Neither a commit of another connection nor another schema.
const sameVersion = (left: StoreProof, right: StoreProof): boolean =>
	left.owner === right.owner &&
	left.dataVersion === right.dataVersion &&
	left.schemaVersion === right.schemaVersion;
/** Takes in the ids that the rows name, and holds the log to the known rows, which it goes on from. */
const naming =
	(names: NamedRows, known: Segment | undefined) =>
	(row: AuditRow, { action, refs }: AuditEvent): void => {
		if (row.seq === known?.seq && row.mac !== known.mac) throw headFailure();
		for (const id of Object.values(refs)) names.add(row.seq, id, action);
	};
const guarded = (db: SqlReader): boolean =>
	db.get<{ guards: number }>(GUARDS_SQL, GUARDS)?.guards === GUARDS.length;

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
 * last. The first check of a chain reads every row. A later one reads the rows added since, while
 * nothing shows that the others have changed: only the store's own writes have changed the files,
 * under the same schema, and the table's triggers refuse every change and removal. Otherwise, after
 * a failed check and a day after the last full read, a check reads every row again. What the files'
 * times don't show is left to that daily read, which verifyStep makes in steps before it is due.
 * Unless another connection has committed, the log also has to go on from the rows checked before.
 */
export class AuditChain {
	readonly #key: Buffer;
	readonly #clock: Pick<Clock, "monotonicMs">;
	#destroyed = false;
	// One bounded resume position. It retains no reader, database or caller callback.
	#resume: { stamp: ReadStamp; head: Head; afterSeq: number; previous: string } | undefined;
	readonly #segments = new WeakMap<SqlReader, Segment>();
	// The committed rows that are checked already. A rolled-back write never moves it.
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
	#count(db: SqlReader, head: Head, known?: Segment): void {
		// The known rows are all in place, so only one elsewhere can be too many.
		if (known?.from === 1) {
			if (db.get(SURPLUS_SQL, [head.audit_seq]) !== undefined) throw headFailure();
			return;
		}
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
	#first(
		db: SqlReader,
		seq: number,
		accept?: (row: AuditRow, event: AuditEvent) => void,
	): Pick<AuditRow, "id" | "previous" | "mac"> {
		const row = db.get<AuditRow>(ANCHOR_SQL, [seq]);
		if (
			!row ||
			row.seq !== seq ||
			typeof row.previous !== "string" ||
			(seq === 1 ? row.previous !== "" : !matches(row.previous)) ||
			!matches(row.mac)
		)
			throw chainFailure();
		const event = this.#event(row);
		const { mac, ...body } = row;
		if (!equalMac(mac, this.#mac(body))) throw chainFailure();
		accept?.(row, event);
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
	/** Keeps the rows for this scope and, unless its write is undone, for later ones. */
	#remember(db: SqlReader, segment: Segment): void {
		if (!this.#segments.has(db))
			afterCommit(db, () => {
				this.#point = this.#segments.get(db);
			});
		this.#segments.set(db, segment);
	}
	/** The rows that the log has to go on from: what this scope or else an earlier one has checked. */
	#known(db: SqlReader, proof: StoreProof | undefined): Segment | undefined {
		const rows = this.#segments.get(db) ?? this.#point;
		return rows && proof && sameVersion(rows.proof, proof) ? rows : undefined;
	}
	/** Whether nothing shows a change to known rows since they were read, less than `ms` ago. */
	#unchanged(rows: Segment, proof: StoreProof, ms = AUDIT_FULL_READ_MS): boolean {
		const age = this.#clock.monotonicMs() - rows.readAt;
		return rows.guarded && rows.proof.foreign === proof.foreign && age >= 0 && age < ms;
	}
	/**
	 * Authenticates the head and the rows from `fromSeq` on, and that they go on from the known ones.
	 * Of these it reads only the last again, unless they may have changed or `whole` asks for all.
	 */
	#read(db: SqlReader, fromSeq: number | null, whole: boolean): void {
		const proof = storeProof(db),
			stamp = proof ?? readStamp(db),
			head = this.#head(db);
		if (
			fromSeq !== null &&
			(!Number.isSafeInteger(fromSeq) || fromSeq < 1 || fromSeq > head.audit_seq)
		)
			throw chainFailure();
		const known = this.#known(db, proof);
		if (known && known.seq > head.audit_seq) throw headFailure();
		const kept = known && proof && !whole && this.#unchanged(known, proof) ? known : undefined,
			from = Math.min(fromSeq ?? 1, known?.from ?? Number.POSITIVE_INFINITY),
			readAt = kept ? kept.readAt : this.#clock.monotonicMs(),
			names = kept ? kept.names : new NamedRows(),
			accept = naming(names, known);
		if (kept) names.keep(kept.named);
		// What nothing shows can only be found on the disk, not in what SQLite has in its memory.
		else if (known && known.proof.foreign === proof?.foreign) dropPages(db);
		const span = (end: number): { previous: string; mac: string } => {
			const first = from === 1 ? { previous: "", mac: "" } : this.#first(db, from, accept);
			const { previous: mac } = this.#rows(db, from === 1 ? 0 : from, end, first.mac, accept);
			return { previous: first.previous, mac };
		};
		let previous: string;
		this.#count(db, head, kept);
		if (kept) {
			if (kept === this.#point) this.#anchor(db, kept.seq, kept.mac);
			const tail = this.#rows(db, kept.seq, head.audit_seq, kept.mac, accept);
			if (tail.previous !== head.audit_head) throw headFailure();
			previous = kept.previous;
			if (from < kept.from) {
				const earlier = span(kept.from - 1);
				if (earlier.mac !== kept.previous) throw chainFailure();
				previous = earlier.previous;
			}
		} else {
			const all = span(head.audit_seq);
			if (all.mac !== head.audit_head) throw headFailure();
			previous = all.previous;
		}
		if (!sameHead(head, this.#head(db))) throw headFailure();
		this.#count(db, head, kept);
		const safe = kept !== undefined || (proof !== undefined && guarded(db));
		if (stamp && !sameReadStamp(stamp, storeProof(db) ?? readStamp(db))) throw chainFailure();
		if (proof)
			this.#remember(db, {
				proof,
				guarded: safe,
				from,
				previous,
				seq: head.audit_seq,
				mac: head.audit_head,
				readAt,
				names,
				named: names.size,
			});
	}
	/** Checks the whole log, or from `fromSeq` on if that isn't null. */
	#check(db: SqlReader, fromSeq: number | null, whole = false): void {
		try {
			this.#read(db, fromSeq, whole);
			// After a foreign change that was the log as SQLite had it. The one on the disk has to be
			// right too, and to go on from it.
			if (dropStalePages(db)) this.#read(db, fromSeq, true);
		} catch (error) {
			throw this.#refusal(db, error);
		}
	}
	/**
	 * Authenticates the log: its tagged head, that no row is missing or too many, and every row that
	 * no earlier check has read. For a reader that the store did not issue, that is always every row.
	 */
	verify(db: SqlReader): void {
		this.#check(db, null);
	}
	/** Reads and authenticates every row, whatever was checked before: for backups and restores. */
	verifyWhole(db: SqlReader): void {
		this.#check(db, null, true);
	}
	/**
	 * Authenticates every row from fromSeq through the tag-checked head and the total count, except
	 * those that an earlier check has read; rows before fromSeq are left to verify.
	 */
	verifySegment(db: SqlReader, fromSeq: number): void {
		this.#check(db, fromSeq);
	}
	/** The same check as verify, for callers that repeat it in one scope. */
	verifyScope(db: SqlReader): void {
		this.#check(db, null);
	}
	/**
	 * One step of a full read that lets other work in between. Call it in reads of their own until
	 * `more` is false. The first step pins the head and makes SQLite read the disk again; the steps
	 * read up to the head and on to the rows appended meanwhile, and the last one ends in the head as
	 * it is then. There is nothing to do within an hour of a full read. If something else changes the
	 * files in between, or has done so past SQLite since the last check, the next check reads every
	 * row itself. A failed step counts as a failed check.
	 */
	verifyStep(db: SqlReader): AuditStep {
		try {
			const proof = storeProof(db);
			if (!proof || this.#destroyed) throw chainFailure();
			const started = this.#pass,
				known = this.#known(db, proof),
				last = (started ?? known)?.proof,
				changed = last && !(sameVersion(last, proof) && last.foreign === proof.foreign),
				recent =
					!started &&
					known?.from === 1 &&
					this.#unchanged(known, proof, AUDIT_FULL_READ_MS - AUDIT_STEPS_EVERY_MS);
			if (changed || recent) {
				this.#pass = undefined;
				return { rows: 0, more: false };
			}
			if (!started) dropPages(db);
			const head = this.#head(db);
			if (known && known.seq > head.audit_seq) throw headFailure();
			const pass = started ?? {
				proof,
				readAt: this.#clock.monotonicMs(),
				head,
				seq: 0,
				mac: "",
				names: new NamedRows(),
			};
			const end = Math.min(pass.seq + AUDIT_STEP_ROWS, pass.head.audit_seq),
				rows = end - pass.seq,
				{ previous: mac } = this.#rows(db, pass.seq, end, pass.mac, naming(pass.names, known)),
				pinned = end === pass.head.audit_seq,
				more = end < head.audit_seq;
			if (pinned && mac !== pass.head.audit_head) throw headFailure();
			if (!more) {
				if (end !== head.audit_seq || mac !== head.audit_head) throw headFailure();
				this.#count(db, head);
			}
			const safe = guarded(db);
			if (!sameReadStamp(proof, storeProof(db))) throw chainFailure();
			if (more) this.#pass = { ...pass, head: pinned ? head : pass.head, seq: end, mac };
			else {
				this.#pass = undefined;
				this.#remember(db, {
					proof,
					guarded: safe,
					from: 1,
					previous: "",
					seq: end,
					mac,
					readAt: pass.readAt,
					names: pass.names,
					named: pass.names.size,
				});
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
	/** Authenticates the rows at these places, each by itself. */
	#again(db: SqlReader, places: readonly number[]): void {
		const rows = db.all<AuditRow>(
			`${ROW_SQL} FROM main.audit_events NOT INDEXED WHERE seq IN (${places.join()})`,
		);
		if (rows.length !== new Set(places).size) throw chainFailure();
		for (const row of rows) {
			this.#event(row);
			const { mac, ...body } = row;
			if (!equalMac(mac, this.#mac(body))) throw chainFailure();
		}
	}
	/** The places of the rows that name the id and of those not read yet; undefined means all rows. */
	#places(db: SqlReader, id: string, actions?: readonly string[]): number[] | undefined {
		const proof = storeProof(db),
			known = this.#known(db, proof);
		if (!proof || known?.from !== 1 || !this.#unchanged(known, proof)) return undefined;
		const places = known.names.find(id, known.named, actions);
		// The answer comes from these rows alone, so each is authenticated again: a change may not show.
		for (let at = 0; at < places.length; at += AUDIT_LOOKUP_MAX_PLACES)
			this.#again(db, places.slice(at, at + AUDIT_LOOKUP_MAX_PLACES));
		const unread = db.all<{ seq: number }>(UNREAD_SQL, [known.seq]).map(({ seq }) => seq);
		if (unread.length > AUDIT_LOOKUP_MAX_PLACES || !unread.every(Number.isSafeInteger))
			return undefined;
		places.push(...unread);
		return places.length ? places : [0];
	}
	/**
	 * A reader for look-ups of one id in the log. Its queries `FROM main.audit_events` read only the
	 * rows that name the id, authenticated again each time, and those that no check has read yet. They
	 * find them by their places in the table: the MACs cover rows, not indexes, so no index is asked.
	 * A query must need no other rows. Without checked rows to go by it reads the whole log.
	 *
	 * A renewed sign-in names its account or provider every hour. A query that only needs rows with
	 * certain `actions` says so, and none of the others is read for it.
	 */
	lookup(db: SqlReader, id: string, actions?: readonly string[]): SqlReader {
		const run = <T>(sql: string, read: (sql: string) => T): T => {
			if (!LOOKUP_SOURCE.test(sql)) return read(sql);
			try {
				const places = this.#places(db, id, actions);
				if (!places) return read(sql);
				const rows = `FROM (SELECT * FROM main.audit_events NOT INDEXED WHERE seq IN (${places.join()}))`;
				return read(sql.replace(LOOKUP_SOURCE, rows));
			} catch (error) {
				this.#forget(db);
				throw error;
			}
		};
		return Object.freeze({
			get: <T>(sql: string, bindings?: readonly SqlValue[]): T | undefined =>
				run(sql, (text) => db.get<T>(text, bindings)),
			all: <T>(sql: string, bindings?: readonly SqlValue[]): T[] =>
				run(sql, (text) => db.all<T>(text, bindings)),
		});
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
