import { integer } from "../jobs/values.ts";
import type { SqlReader } from "../store/store.ts";
import type { MetadataAccountRef } from "./account-ref.ts";

/** For a statement with an account's row as `a`: the generation that its stored mail carries. */
export const STORED_GENERATION = `coalesce((SELECT max(k.generation) FROM main.content_checkpoints k
 WHERE k.account_id=a.id AND k.generation<=a.generation),a.generation)`;

/**
 * The account as its stored mail names it: as it was when the first page came. A new sign-in
 * gives the account another generation, which ends all work begun before it, but no stored row.
 */
export function storedAs<T extends Pick<MetadataAccountRef, "accountId" | "generation" | "mode">>(
	sql: SqlReader,
	account: T,
): T {
	const row = sql.get<{ generation: number; mode: string }>(
		`SELECT generation,mode FROM main.content_checkpoints WHERE account_id=? AND generation<=?
 ORDER BY generation DESC LIMIT 1`,
		[account.accountId, account.generation],
	);
	if (row === undefined) return account;
	const { generation, mode } = row;
	if (mode !== "full" && mode !== "read_only") throw new Error("Stored mailbox refused");
	return Object.freeze({ ...account, generation: integer(generation, 1), mode });
}
