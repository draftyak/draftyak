import { AuditChain } from "../audit/chain.ts";
import type { SqlReader } from "../store/store.ts";

/** How many messages or approvals one step of a backup's check reads. The hub answers nobody during one. */
export const CHECKED_AT_ONCE = 32;

const lookup = AuditChain.prototype.lookup;
const LAST_TWO =
	"SELECT action FROM main.audit_events NOT INDEXED WHERE action LIKE ? AND json_extract(refs,?)=? ORDER BY seq DESC LIMIT 2";

/**
 * How a message or an approval ended that couldn't be verified any more, if the log says that of it
 * last. It holds whatever the stored row says, as long as the caller has checked the log.
 */
export function endOfDamaged(
	audit: AuditChain,
	db: SqlReader,
	kind: "outbox" | "approval",
	id: string,
): string | undefined {
	const [end, damage] = lookup
		.call(audit, db, id)
		.all<{ action: string }>(LAST_TWO, [`${kind}.%`, `$.${kind}`, id]);
	return damage?.action === `${kind}.damaged` ? end?.action : undefined;
}
