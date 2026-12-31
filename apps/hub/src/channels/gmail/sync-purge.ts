import { id, integer } from "../../jobs/values.ts";
import type { SqlTransaction } from "../../store/store.ts";

const TABLES = [
	"gmail_prefetch",
	"committed_body_evictions",
	"gmail_bodies",
	"gmail_rescan_checks",
	"gmail_rescans",
	"gmail_sync_state",
	"gmail_poll_journal",
] as const;

export const GMAIL_SYNC_PURGE_BATCH = 500;

/**
 * Removes what syncing keeps about an account beside its mail, in the caller's write and at most
 * one batch of each table at a time. The caller decides whether the account may be purged.
 */
export function purgeGmailSync(
	sql: SqlTransaction,
	accountId: string,
	batch: number = GMAIL_SYNC_PURGE_BATCH,
): { readonly deleted: number; readonly more: boolean } {
	const account = id(accountId);
	const limit = integer(batch, 1, GMAIL_SYNC_PURGE_BATCH);
	let deleted = 0;
	for (const table of TABLES)
		deleted += sql.run(
			`DELETE FROM main.${table} WHERE rowid IN
 (SELECT rowid FROM main.${table} WHERE account_id=? LIMIT ?)`,
			[account, limit],
		).changes;
	const more = TABLES.some(
		(table) =>
			sql.get(`SELECT 1 FROM main.${table} WHERE account_id=? LIMIT 1`, [account]) !== undefined,
	);
	return Object.freeze({ deleted, more });
}
