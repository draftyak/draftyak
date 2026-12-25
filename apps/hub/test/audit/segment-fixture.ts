import Database from "better-sqlite3-multiple-ciphers";
import { vi } from "vitest";
import type { AuditChain, AuditInput } from "../../src/audit/chain.ts";
import { auditHeadTag } from "../../src/audit/head.ts";
import { newId } from "../../src/kernel/ids.ts";
import {
	dropStalePages,
	type HubStore,
	type SqlTransaction,
	storeProof,
} from "../../src/store/store.ts";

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
