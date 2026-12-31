import { Ulid } from "@draftyak/protocol/scalars";
import type { EndAccountSends } from "../accounts/records.ts";
import type { WorkScope } from "../jobs/database.ts";
import { id } from "../jobs/values.ts";
import type { SqlTransaction } from "../store/store.ts";
import {
	endDamagedNativeOutboxTarget,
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
/** Open items without their ground, such as one proposed after it was gone. The sweep ends them. */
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

/**
 * Ends one page of an owner's items and names the damaged ones, which stay. Returns where the next
 * page starts, or null after the last.
 */
function endPage(
	target: unknown,
	tx: SqlTransaction,
	scope: WorkScope,
	sql: string,
	owner: string,
	cause: NativeOutboxVoidReason,
	after: string,
	damaged: string[],
): string | null {
	const rows = tx.all<Candidate>(sql, [owner, after]);
	let last = after;
	for (const row of rows.slice(0, OUTBOX_WITHDRAW_PAGE_SIZE)) {
		if (row.id === null) continue;
		last = row.id;
		const outcome = withdrawNativeOutboxTarget(target, tx, scope, last, reasonOf(row, cause));
		// The log names an item by its id, so one whose id is damaged can't be ended.
		if (outcome === "damaged" && Ulid.safeParse(last).success) damaged.push(last);
	}
	return rows.length > OUTBOX_WITHDRAW_PAGE_SIZE && last !== after ? last : null;
}

/** Works in a write of its own each time, or always in the caller's. */
type Write = <T>(work: (tx: SqlTransaction, scope: WorkScope) => T) => T;

/**
 * Ends all of an owner's items. It goes through all pages twice, because a read that failed only once
 * looks like damage. What is still damaged then ends for good.
 */
function endItems(
	target: unknown,
	write: Write,
	sql: string,
	owner: string,
	cause: NativeOutboxVoidReason,
): void {
	let damaged: string[] = [];
	const endNext = (after: string): string | null =>
		write((tx, scope) => endPage(target, tx, scope, sql, owner, cause, after, damaged));
	for (let round = 0; round < 2; round++) {
		damaged = [];
		for (let next: string | null = ""; next !== null; ) next = endNext(next);
	}
	for (const sent of [false, true])
		for (let from = 0; from < damaged.length; from += OUTBOX_WITHDRAW_PAGE_SIZE) {
			const page = damaged.slice(from, from + OUTBOX_WITHDRAW_PAGE_SIZE);
			write((tx, scope) => endDamagedNativeOutboxTarget(target, tx, scope, page, sent));
		}
}

/**
 * Ends all of an owner's items in the write of their cause. Nothing would find one that is left over
 * once the cause is taken back, by a new sign-in for example, and it could go out with its old
 * approval. An account never has very many: at most 100 scheduled items, and a proposal that nobody
 * approves is over after a day.
 */
function endAll(
	target: unknown,
	tx: SqlTransaction,
	sql: string,
	owner: string,
	cause: NativeOutboxVoidReason,
): void {
	joinNativeOutboxTarget(target, tx, (joined, scope) =>
		endItems(target, (work) => work(joined, scope), sql, owner, cause),
	);
}

/** The port of the accounts and of the credential vault. */
export function endNativeAccountSends(target: unknown): EndAccountSends {
	return (tx, accountId) => endAll(target, tx, OF_ACCOUNT, id(accountId), "credential_lost");
}

/** The port of the plugin service, for the items of all accounts of a plugin's instance. */
export function endNativePluginSends(target: unknown): PluginSendsEnd {
	const cause = "plugin_quarantined";
	return Object.freeze({
		switchedOff: ({ pluginInstanceId }: { readonly pluginInstanceId: string }): void => {
			const owner = id(pluginInstanceId),
				write: Write = (work) => writeNativeOutboxTarget(target, work);
			endItems(target, write, OF_PLUGIN, owner, cause);
		},
		surfaceReplaced: (tx: SqlTransaction, pluginInstanceId: string): void =>
			endAll(target, tx, OF_PLUGIN, id(pluginInstanceId), cause),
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
