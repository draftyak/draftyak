import type { SqlTransaction } from "../../src/store/store.ts";
import type { MetadataAccountRef } from "../../src/sync/apply.ts";

/** Starts another copy of the mailbox, as an earlier version of the hub did at every sign-in. */
export function startCopy(sql: SqlTransaction, account: MetadataAccountRef): void {
	sql.run(
		`INSERT INTO main.content_checkpoints(account_id,generation,user_id,plugin_instance_id,mode,cursor,revision)
 SELECT account_id,?,user_id,plugin_instance_id,?,cursor,revision FROM main.content_checkpoints
 WHERE account_id=? ORDER BY generation DESC LIMIT 1`,
		[account.generation, account.mode, account.accountId],
	);
}
