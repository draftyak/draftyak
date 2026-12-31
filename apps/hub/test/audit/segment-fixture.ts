import { copyFileSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import { vi } from "vitest";
import type { AuditChain, AuditInput } from "../../src/audit/chain.ts";
import { auditHeadTag } from "../../src/audit/head.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { MasterKey } from "../../src/kernel/master-key.ts";
import {
	dropStalePages,
	type HubStore,
	type SqlTransaction,
	storeProof,
} from "../../src/store/store.ts";
import { nativeBinding, overwrite } from "../store/helpers.ts";

export interface AuditRow {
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
export interface AuditHead {
	audit_seq: number;
	audit_head: string;
	audit_tag: string;
}

/** The fixture's migrations count as a change by something else: the next check would read twice. */
export function settle(store: HubStore): void {
	store.read((db) => {
		storeProof(db);
		dropStalePages(db);
	});
}
/** The connection of another program that has the database key. */
export function openOutside(filename: string, key: MasterKey): Database.Database {
	const dbKey = key.derive("db"),
		db = new Database(filename, { nativeBinding });
	db.pragma("cipher='chacha20'");
	db.key(dbKey);
	dbKey.fill(0);
	return db;
}
export const AUDIT_TRIGGERS = ["audit_no_update", "audit_no_delete"] as const;
export type Run = (sql: string, bindings?: readonly (string | number | null)[]) => unknown;
/** Lifts the triggers for one change of another program, and puts them back as they were. */
export function editLog(db: Database.Database, work: (run: Run) => void): void {
	const triggers = db.prepare("SELECT sql FROM main.sqlite_schema WHERE type='trigger'").all() as {
		sql: string;
	}[];
	db.transaction(() => {
		for (const name of AUDIT_TRIGGERS) db.exec(`DROP TRIGGER ${name}`);
		work((sql, bindings = []) => db.prepare(sql).run(...bindings));
		for (const { sql } of triggers) db.exec(sql);
	})();
}
const REFUSAL = "RAISE(ABORT,";
/** Stands in for it during a change. It is as long, so that the file needs no other pages. */
const NO_REFUSAL = "/*allowed*/(";
/** The store's file as it would be after the change, with the same schema and no more pages. */
export function changedFile(
	{ store, filename, key }: { store: HubStore; filename: string; key: MasterKey },
	change: (run: Run) => void,
): Buffer {
	store.checkpoint();
	const copy = path.join(path.dirname(filename), "copy.db");
	copyFileSync(filename, copy);
	// SQLite lets a program write into the schema only in this mode.
	const db = openOutside(copy, key).unsafeMode();
	const rewrite = (from: string, to: string): void => {
		db.pragma("writable_schema = ON");
		db.prepare("UPDATE sqlite_schema SET sql=replace(sql,?,?) WHERE type='trigger'").run(from, to);
		db.pragma("writable_schema = RESET");
	};
	rewrite(REFUSAL, NO_REFUSAL);
	db.transaction(() => change((sql, bindings = []) => db.prepare(sql).run(...bindings)))();
	rewrite(NO_REFUSAL, REFUSAL);
	db.close();
	return readFileSync(copy);
}
/**
 * Overwrites the store's file, and returns what its files' times were. A test in which `statSync`
 * goes on giving these hides the change from the store, as a write through a memory map does.
 */
export function overwritten(filename: string, bytes: Uint8Array): Map<unknown, unknown> {
	const before = new Map<unknown, unknown>(
		[filename, `${filename}-wal`].map((file) => [file, statSync(file, { bigint: true })]),
	);
	overwrite(filename, bytes);
	return before;
}
/** Collects the seq of every audit row a chain check reads, until the mocks are restored. */
export function watchChainReads(): number[] {
	const seqs: number[] = [],
		prepare = Database.prototype.prepare;
	vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
		this: Database.Database,
		sql,
	) {
		const statement = (prepare<unknown[]>).call(this, sql);
		// Only the chain's own row queries qualify the seq column with its table.
		if (sql.includes("main.audit_events.seq")) {
			const { all, get } = statement;
			statement.all = (...bindings: unknown[]) => {
				const rows = all.apply(statement, bindings);
				for (const row of rows) seqs.push((row as AuditRow).seq);
				return rows;
			};
			statement.get = (...bindings: unknown[]) => {
				const row = get.apply(statement, bindings);
				if (row) seqs.push((row as AuditRow).seq);
				return row;
			};
		}
		return statement;
	});
	return seqs;
}
/**
 * The rows that chain checks read, those that look-ups go by, and the statements that go through the
 * whole audit log.
 */
export function watchLog(): { checked: number[]; placed: number[]; scans: string[] } {
	const seen = { checked: [] as number[], placed: [] as number[], scans: [] as string[] },
		prepare = Database.prototype.prepare;
	vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
		this: Database.Database,
		sql,
	) {
		const statement = (prepare<unknown[]>).call(this, sql);
		if (!sql.includes("main.audit_events") || sql.startsWith("INSERT")) return statement;
		const places = / WHERE seq IN \(([\d,]+)\)/.exec(sql)?.[1]?.split(",").map(Number) ?? [];
		const watch =
			<T>(read: (...bindings: unknown[]) => T, rows: (result: T) => unknown[]) =>
			(...bindings: unknown[]): T => {
				const plan = (prepare<unknown[]>).call(this, `EXPLAIN QUERY PLAN ${sql}`).all(...bindings);
				if (plan.some((step) => (step as { detail: string }).detail.startsWith("SCAN")))
					seen.scans.push(sql);
				seen.placed.push(...places);
				const result = read.apply(statement, bindings);
				// Only the chain's own row queries qualify the seq column with its table.
				if (sql.includes("main.audit_events.seq"))
					for (const row of rows(result)) seen.checked.push((row as { seq: number }).seq);
				return result;
			};
		statement.all = watch(statement.all, (rows) => rows);
		statement.get = watch(statement.get, (row) => (row ? [row] : []));
		return statement;
	});
	return seen;
}
/**
 * What goes through the log once all of its rows are checked, by which of them look-ups go, and by
 * which of the many renewed sign-ins at its end. These name whom they are for.
 */
export function watchRenewed(
	{ store, audit }: { store: HubStore; audit: AuditChain },
	named: Readonly<Record<string, string>> = {},
): { scans: string[]; placed: number[]; renewals(): number[] } {
	const many = 300;
	store.write((tx) => {
		for (let row = 0; row < many; row++)
			audit.append(tx, {
				id: newId(),
				at: 1,
				action: "credential.refreshed",
				actor: { kind: "hub", id: null },
				refs: { credential: newId(), ...named },
			});
	});
	const last = store.read((db) => {
		audit.verify(db);
		return db.get<AuditHead>("SELECT audit_seq FROM main.audit_meta")?.audit_seq ?? 0;
	});
	const { scans, placed } = watchLog();
	const renewals = (): number[] => placed.filter((seq) => seq > last - many && seq <= last);
	return { scans, placed, renewals };
}
/** Appends a row whose MAC is made up, under a head tag that verifies. */
export function appendForgedRow(tx: SqlTransaction, key: Uint8Array): void {
	const head = tx.get<AuditHead>(
		"SELECT audit_seq,audit_head,audit_tag FROM main.audit_meta WHERE singleton=1",
	);
	if (!head) throw new Error("missing audit head");
	const seq = head.audit_seq + 1,
		forged = "cd".repeat(32);
	tx.run(
		"INSERT INTO main.audit_events(seq,id,at,action,actor_kind,actor_id,refs,previous,mac) VALUES(?,?,1,'hub.seed','hub',NULL,'{}',?,?)",
		[seq, newId(), head.audit_head, forged],
	);
	tx.run("UPDATE main.audit_meta SET audit_seq=?,audit_head=?,audit_tag=? WHERE singleton=1", [
		seq,
		forged,
		auditHeadTag(key, seq, forged),
	]);
}
/** Captures authentic alternative rows and head tags without committing their append. */
export function rolledBackAppend(
	store: HubStore,
	audit: AuditChain,
	input: AuditInput,
): { row: AuditRow; head: AuditHead } {
	const captured: { row: AuditRow; head: AuditHead }[] = [],
		rollback = new Error("roll back alternate audit append");
	try {
		store.write((tx) => {
			audit.append(tx, input);
			const row = tx.get<AuditRow>("SELECT * FROM main.audit_events ORDER BY seq DESC LIMIT 1"),
				head = tx.get<AuditHead>(
					"SELECT audit_seq,audit_head,audit_tag FROM main.audit_meta WHERE singleton=1",
				);
			if (!row || !head) throw new Error("missing appended audit state");
			audit.verifySegment(tx, row.seq);
			captured.push({ row, head });
			throw rollback;
		});
	} catch (error) {
		if (error !== rollback) throw error;
	}
	const saved = captured[0];
	if (!saved) throw new Error("missing rolled-back audit append");
	return saved;
}
