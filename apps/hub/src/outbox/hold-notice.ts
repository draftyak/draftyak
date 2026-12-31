import { canonicalize } from "@draftyak/protocol/jcs";
import { Ulid } from "@draftyak/protocol/scalars";
import type { AuditChain } from "../audit/chain.ts";
import { EVENT_PAGE_SIZE, type EventLog } from "../events/log.ts";
import type { WorkDatabase } from "../jobs/database.ts";
import { newId } from "../kernel/ids.ts";
import type { SqlTransaction } from "../store/store.ts";
import { WAITING_SQL } from "./due-items.ts";
import type { HoldView } from "./scheduler-ports.ts";
import { PREFLIGHT_LEAD_MS } from "./scheduler-rules.ts";

const LAST_ENTRY =
	"SELECT seq,at FROM main.audit_events WHERE action=? AND refs=? ORDER BY seq DESC LIMIT 1";
/**
 * A waiting item that was approved before an entry, and due by a certain time. One that can't say
 * when it is due counts as well.
 */
const WAITED_SINCE = `SELECT 1 FROM main.outbox WHERE id IN (${WAITING_SQL}) AND audit_seq<?
 AND coalesce(CASE WHEN json_valid(payload) THEN json_extract(payload,'$.notBefore')<=? END,1) LIMIT 1`;

export interface HoldNoticeOptions {
	readonly database: WorkDatabase;
	readonly audit: AuditChain;
	readonly events: EventLog;
	readonly ownerUserId: string;
	readonly now: () => number;
}

/**
 * Notes that a planned send is held, for the tick's onHold: an entry in the audit log and, in the
 * same write, an event that makes the devices read the item again, or every waiting item of an
 * account that is held as a whole. The entry has the ids and the reason, the event only the ids. It
 * throws when the write fails, and the tick then calls it again, as long as the hold lasts.
 *
 * The tick forgets its holds when the hub stops, so after a start it reports those again that still
 * last. The log knows them, and they get no second entry. The event is sent all the same: a device
 * that has read before the first tick doesn't show the hold otherwise.
 */
export function createHoldNotice({
	database,
	audit,
	events,
	ownerUserId,
	now,
}: HoldNoticeOptions): (hold: HoldView) => void {
	/** What this run of the hub has noted. The tick reports it again only when it comes back. */
	const noted = new Set<string>();

	/** Whether an earlier run has noted a hold that still lasts, as far as the log can tell. */
	function lasts(
		tx: SqlTransaction,
		{ outboxId, accountId, kind }: HoldView,
		action: string,
		refs: string,
	): boolean {
		const last = audit
			.lookup(tx, outboxId ?? accountId)
			.get<{ seq: number; at: number }>(LAST_ENTRY, [action, refs]);
		if (last === undefined || outboxId !== null) return last !== undefined;
		// A message that can't be read holds its account at once, however far ahead it is planned.
		const until = kind === "data" ? Number.MAX_SAFE_INTEGER : last.at + PREFLIGHT_LEAD_MS;
		return tx.get(WAITED_SINCE, [accountId, last.seq, until]) !== undefined;
	}
	function waiting(tx: SqlTransaction, accountId: string): string[] {
		return tx
			.all<{ id: unknown }>(WAITING_SQL, [accountId])
			.map(({ id }) => id)
			.filter((id): id is string => Ulid.safeParse(id).success);
	}

	return (hold) => {
		const { outboxId, accountId, kind } = hold,
			action = `outbox.held.${kind}`,
			refs = { account: accountId, ...(outboxId !== null && { outbox: outboxId }) },
			key = `${outboxId ?? accountId} ${kind}`;
		database.write((scope) => {
			const tx = database.sql(scope);
			audit.verify(tx);
			if (noted.has(key) || !lasts(tx, hold, action, canonicalize(refs))) {
				const at = now();
				audit.append(tx, { id: newId(at), at, action, actor: { kind: "hub", id: null }, refs });
			}
			const ids = outboxId === null ? waiting(tx, accountId) : [outboxId];
			for (let from = 0; from === 0 || from < ids.length; from += EVENT_PAGE_SIZE)
				events.append(scope, {
					userId: ownerUserId,
					accountId,
					dataClass: "hub.state",
					kind: "outbox.changed",
					ids: ids.slice(from, from + EVENT_PAGE_SIZE),
				});
		});
		noted.add(key);
	};
}
