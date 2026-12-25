import type { EndAccountSends } from "../accounts/records.ts";
import type { WorkScope } from "../jobs/database.ts";
import { id } from "../jobs/values.ts";
import type { SqlTransaction } from "../store/store.ts";
import {
	joinNativeOutboxTarget,
	type NativeOutboxVoidReason,
	withdrawNativeOutboxTarget,
	writeNativeOutboxTarget,
} from "./propose.ts";
import { refuseProposal as refused } from "./propose-errors.ts";

/** What the service that switches plugins on and off asks for. */
export interface PluginSendsEnd {
	/** After a switch-off, in writes of its own. Throws if one of them fails. */
	readonly switchedOff: (instance: { readonly pluginInstanceId: string }) => void;
	/** In the write that puts a version with another reviewed surface in place of the last one. */
	readonly surfaceReplaced: (tx: SqlTransaction, pluginInstanceId: string) => void;
}

export const OUTBOX_WITHDRAW_PAGE_SIZE = 100;
const OPEN = "state IN ('PENDING_APPROVAL','APPROVED','SCHEDULED','RETRY_WAIT')";
/**
 * How the account itself ends its unsent items: cancelled while it is read-only, being disconnected
 * or gone, and with a reason once its sign-in is lost. A pause can be over soon, so it ends nothing.
 */
const ACCOUNT_ENDING = `(SELECT CASE
 WHEN a.account_json IS NULL THEN 'cancelled'
 WHEN NOT json_valid(a.account_json) THEN NULL
 WHEN json_extract(a.account_json,'$.mode')<>'full'
  OR json_extract(a.account_json,'$.status')='disconnecting' THEN 'cancelled'
 WHEN json_extract(a.account_json,'$.status')='credential_lost' THEN 'credential_lost' END
 FROM main.accounts AS a WHERE a.id=main.outbox.account_id)`;
// A credential whose refresh is under way or was cut off is not lost: its account waits.
const NO_CREDENTIAL = `NOT EXISTS (SELECT 1 FROM main.credentials AS c
 WHERE c.owner_kind='account' AND c.owner_id=main.outbox.account_id
 AND c.kind IN ('gmail-oauth','slack-token') AND c.status IN ('active','refreshing'))`;
/** Open items that a cause has left without their ground, for the scheduler's sweep. */
export const GROUNDLESS: string = `${OPEN} AND (${ACCOUNT_ENDING} IS NOT NULL OR ${NO_CREDENTIAL})`;
const GROUNDLESS_ITEM = `SELECT ${ACCOUNT_ENDING} AS ending FROM main.outbox WHERE id=? AND ${GROUNDLESS}`;
const itemsOf = (owner: string): string => `SELECT
 CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))=26 THEN id END AS id,
 ${ACCOUNT_ENDING} AS ending FROM main.outbox
 WHERE ${owner} AND ${OPEN} AND id COLLATE BINARY>?
 ORDER BY id COLLATE BINARY LIMIT ${OUTBOX_WITHDRAW_PAGE_SIZE + 1}`;
const OF_ACCOUNT = itemsOf("account_id=?");
const OF_PLUGIN = itemsOf(
	"account_id IN (SELECT id FROM main.accounts WHERE plugin_instance_id=?)",
);

interface Ending {
	readonly ending: "cancelled" | "credential_lost" | null;
}
interface Candidate extends Ending {
	readonly id: string | null;
}
const reasonOf = (
	{ ending }: Ending,
	cause: NativeOutboxVoidReason,
): NativeOutboxVoidReason | null => (ending === "cancelled" ? null : (ending ?? cause));

/** Ends one page of an owner's items. Returns where the next page starts, or null after the last. */
function endPage(
	target: unknown,
	tx: SqlTransaction,
	scope: WorkScope,
	sql: string,
	owner: string,
	cause: NativeOutboxVoidReason,
	after = "",
): string | null {
	const rows = tx.all<Candidate>(sql, [owner, after]);
	let last = after;
	for (const row of rows.slice(0, OUTBOX_WITHDRAW_PAGE_SIZE)) {
		if (row.id === null) continue;
		last = row.id;
		withdrawNativeOutboxTarget(target, tx, scope, last, reasonOf(row, cause));
	}
	return rows.length > OUTBOX_WITHDRAW_PAGE_SIZE && last !== after ? last : null;
}

/**
 * The port of the accounts and of the credential vault. It ends one page in their write. No claim
 * accepts the items behind it, because the account or its credential is gone for the claim too, and
 * the scheduler's sweep ends them, also after a restart.
 */
export function endNativeAccountSends(target: unknown): EndAccountSends {
	return (tx, accountId) => {
		const owner = id(accountId);
		joinNativeOutboxTarget(target, tx, (joined, scope) => {
			endPage(target, joined, scope, OF_ACCOUNT, owner, "credential_lost");
		});
	};
}

/** The port of the plugin service, for the items of all accounts of a plugin's instance. */
export function endNativePluginSends(target: unknown): PluginSendsEnd {
	const cause = "plugin_quarantined";
	return Object.freeze({
		switchedOff: ({ pluginInstanceId }: { readonly pluginInstanceId: string }): void => {
			const owner = id(pluginInstanceId);
			// A read that fails looks like damage. The second round ends what only failed once.
			for (let round = 0; round < 2; round++)
				for (let next: string | null = ""; next !== null; ) {
					const after: string = next;
					next = writeNativeOutboxTarget(target, (tx, scope) =>
						endPage(target, tx, scope, OF_PLUGIN, owner, cause, after),
					);
				}
		},
		surfaceReplaced: (tx: SqlTransaction, pluginInstanceId: string): void => {
			const owner = id(pluginInstanceId);
			// The new version is on as soon as this write commits, so all pages have to end in it.
			joinNativeOutboxTarget(target, tx, (joined, scope) => {
				for (let next: string | null = ""; next !== null; )
					next = endPage(target, joined, scope, OF_PLUGIN, owner, cause, next);
			});
		},
	});
}

/**
 * Ends an open item whose account or credential is gone, and returns false for any other. It refuses
 * a damaged one, which the sweep reports before it goes on with the next.
 */
export function endGroundlessItem(target: unknown, outboxId: string): boolean {
	return writeNativeOutboxTarget(target, (tx, scope) => {
		const row = tx.get<Ending>(GROUNDLESS_ITEM, [id(outboxId)]);
		if (!row) return false;
		const reason = reasonOf(row, "credential_lost"),
			outcome = withdrawNativeOutboxTarget(target, tx, scope, outboxId, reason);
		if (outcome === "damaged") refused();
		return outcome === "withdrawn";
	});
}
