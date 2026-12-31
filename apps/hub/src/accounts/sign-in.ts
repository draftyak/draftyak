import type { Account } from "@draftyak/protocol/entities/account";
import { readAuthority } from "../identity/devices-rows.ts";
import type { SqlReader } from "../store/store.ts";

/** Why an account needs a new sign-in although its status doesn't say so. */
export type SignInNeeded = "restored";

/**
 * A restore ends every sign-in and leaves the account's status as it is. Whatever else ends one has
 * to change the status in the same write, or the account counts as signed out by the last restore.
 */
export function signInNeeded(
	sql: SqlReader,
	{ id, status }: Pick<Account, "id" | "status">,
): SignInNeeded | null {
	if (status !== "active" && status !== "paused") return null;
	const signIns = sql.get<{ ended: number; usable: number }>(
		`SELECT count(*) FILTER (WHERE status='revoked') AS ended,
		 count(*) FILTER (WHERE status IN ('active','refreshing')) AS usable FROM main.credentials
		 WHERE owner_kind='account' AND owner_id=? AND kind IN ('gmail-oauth','slack-token')`,
		[id],
	);
	if (!signIns?.ended || signIns.usable > 0) return null;
	// Each restore, and nothing else, moves the epoch on.
	return readAuthority(sql).epoch > 0 ? "restored" : null;
}
