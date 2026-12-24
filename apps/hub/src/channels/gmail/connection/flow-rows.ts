import type { AccountMode } from "@draftyak/protocol/entities/common";
import type { SqlReader, SqlTransaction } from "../../../store/store.ts";
import type { GmailFlowCleanup, GmailFlowReason } from "./flow-values.ts";

/** What survives of a flow in the database: who asked for what, and how it ended. */
export interface FlowRow {
	readonly id: string;
	readonly generation: number;
	readonly userId: string;
	readonly deviceId: string;
	readonly accountId: string;
	readonly reconnect: 0 | 1;
	readonly alias: string;
	readonly mode: AccountMode;
	readonly historyLimitDays: number;
	readonly disclosureVersion: number;
	/** `open`: Google was not asked for tokens yet. */
	readonly phase: "open" | "exchanging" | "review" | "connected" | "failed";
	readonly reason: GmailFlowReason | null;
	readonly cleanup: GmailFlowCleanup;
	readonly createdAt: number;
	readonly expiresAt: number;
}
export type NewFlow = Omit<FlowRow, "generation" | "phase" | "reason" | "cleanup">;

const TABLE = "main.gmail_connection_flows";
const SELECT = `SELECT id,generation,user_id AS userId,device_id AS deviceId,account_id AS accountId,
 reconnect,alias,mode,history_limit_days AS historyLimitDays,disclosure_version AS disclosureVersion,
 phase,reason,cleanup,created_at AS createdAt,expires_at AS expiresAt FROM ${TABLE}`;

/** The newest flow this device started, live or ended. */
export function latestFlow(sql: SqlReader, userId: string, deviceId: string): FlowRow | undefined {
	return sql.get<FlowRow>(
		`${SELECT} WHERE user_id=? AND device_id=? ORDER BY generation DESC LIMIT 1`,
		[userId, deviceId],
	);
}

export function flowOutcome(
	sql: SqlReader,
	flowId: string,
): Pick<FlowRow, "phase" | "cleanup"> | undefined {
	return sql.get(`SELECT phase,cleanup FROM ${TABLE} WHERE id=?`, [flowId]);
}

/**
 * Adds a live flow in place of the same device's earlier one. Generations never repeat: the audit
 * log also counts the flows that the purge of an account has deleted.
 */
export function insertFlow(sql: SqlTransaction, flow: NewFlow): FlowRow {
	const last = sql.get<{ last: number }>(
		`SELECT max(coalesce(max(generation),0),(SELECT count(*) FROM main.audit_events
		 WHERE action='gmail.connect.started')) AS last FROM ${TABLE}`,
	);
	const generation = (last?.last ?? 0) + 1;
	sql.run(
		`INSERT INTO ${TABLE}(id,generation,live,user_id,device_id,account_id,reconnect,alias,mode,
		 history_limit_days,disclosure_version,phase,cleanup,created_at,expires_at)
		 VALUES(?,?,1,?,?,?,?,?,?,?,?,'open','none',?,?)`,
		[
			flow.id,
			generation,
			flow.userId,
			flow.deviceId,
			flow.accountId,
			flow.reconnect,
			flow.alias,
			flow.mode,
			flow.historyLimitDays,
			flow.disclosureVersion,
			flow.createdAt,
			flow.expiresAt,
		],
	);
	sql.run(`DELETE FROM ${TABLE} WHERE user_id=? AND device_id=? AND generation<?`, [
		flow.userId,
		flow.deviceId,
		generation,
	]);
	return Object.freeze({ ...flow, generation, phase: "open", reason: null, cleanup: "none" });
}

/** False when the flow had already ended or moved on; the caller then changes nothing. */
export function moveFlow(
	sql: SqlTransaction,
	flowId: string,
	from: "open" | "exchanging",
	to: "exchanging" | "review",
): boolean {
	return (
		sql.run(`UPDATE ${TABLE} SET phase=? WHERE id=? AND live=1 AND phase=?`, [to, flowId, from])
			.changes === 1
	);
}

export function connectFlow(
	sql: SqlTransaction,
	flowId: string,
	generation: number,
	cleanup: "none" | "unconfirmed",
): boolean {
	return (
		sql.run(
			`UPDATE ${TABLE} SET live=NULL,phase='connected',cleanup=?
			 WHERE id=? AND generation=? AND live=1 AND phase='review'`,
			[cleanup, flowId, generation],
		).changes === 1
	);
}

export function failFlow(
	sql: SqlTransaction,
	flowId: string,
	reason: GmailFlowReason,
	cleanup: GmailFlowCleanup,
): boolean {
	return (
		sql.run(
			`UPDATE ${TABLE} SET live=NULL,phase='failed',reason=?,cleanup=? WHERE id=? AND live=1`,
			[reason, cleanup, flowId],
		).changes === 1
	);
}

/** False when the row says so already. */
export function settleFlow(
	sql: SqlTransaction,
	flowId: string,
	cleanup: Exclude<GmailFlowCleanup, "pending">,
): boolean {
	return (
		sql.run(`UPDATE ${TABLE} SET cleanup=? WHERE id=? AND phase='failed' AND cleanup<>?`, [
			cleanup,
			flowId,
			cleanup,
		]).changes === 1
	);
}

/** Part of an account's purge. A flow still under way ends by itself once its account is going. */
export function purgeFlows(sql: SqlTransaction, accountId: string): void {
	sql.run(`DELETE FROM ${TABLE} WHERE account_id=?`, [accountId]);
}

export type LeftFlow = Pick<FlowRow, "id" | "userId" | "accountId" | "cleanup"> & {
	readonly reason: GmailFlowReason;
};
/** Ends the flow and the open cleanup an earlier process left behind, and returns their rows. */
export function interruptFlows(sql: SqlTransaction): readonly LeftFlow[] {
	const left = sql.all<LeftFlow>(
		`SELECT id,user_id AS userId,account_id AS accountId,coalesce(reason,'interrupted') AS reason,
		 CASE phase WHEN 'open' THEN 'none' ELSE 'unconfirmed' END AS cleanup
		 FROM ${TABLE} WHERE live=1 OR cleanup='pending' ORDER BY generation`,
	);
	for (const { id, reason, cleanup } of left)
		sql.run(`UPDATE ${TABLE} SET live=NULL,phase='failed',reason=?,cleanup=? WHERE id=?`, [
			reason,
			cleanup,
			id,
		]);
	return left;
}
