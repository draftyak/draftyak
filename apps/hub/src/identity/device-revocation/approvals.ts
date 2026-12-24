import { Authorizer } from "../../authz/authorizer.ts";
import { NativeDraftRevisions } from "../../drafts/revisions.ts";
import { appendOutboxRestoreChangedInTransaction, EventLog } from "../../events/log.ts";
import { WorkDatabase, type WorkScope } from "../../jobs/database.ts";
import type { TimerClock } from "../../kernel/clock.ts";
import type { MasterKey } from "../../kernel/master-key.ts";
import type { HubSession } from "../../lifecycle/session.ts";
import {
	destroyNativeOutboxProposals,
	NativeOutboxProposals,
	returnRevokedNativeOutboxInTransaction,
} from "../../outbox/propose.ts";
import { ApprovalRows } from "../../outbox/verifier-rows.ts";
import type { HubStore, SqlTransaction } from "../../store/store.ts";

/**
 * Ends every approval the device gave that nobody used, because it can't approve any longer. Says
 * how many approved, scheduled or retrying messages need approval again.
 */
export type EndApprovals = (device: string) => number;

const destroyRevisions = NativeDraftRevisions.prototype.destroy;
// A message waiting to retry was claimed, so the approval it depends on is already consumed.
const APPROVED_WITH = `SELECT DISTINCT o.id FROM main.outbox o JOIN main.approvals a ON a.outbox_id=o.id
 WHERE a.device_id=? AND a.voided_at IS NULL AND o.state IN ('APPROVED','SCHEDULED','RETRY_WAIT') ORDER BY o.id`;

/** One transaction for a decision that can take a device's right to approve. */
export function decideAboutApprover<T>(
	session: HubSession,
	parts: {
		readonly store: HubStore;
		readonly masterKey: MasterKey;
		readonly clock: TimerClock;
	},
	decide: (tx: SqlTransaction, endApprovals: EndApprovals) => T,
): T {
	const { store, masterKey, clock } = parts;
	const { audit, devices, identity } = session;
	const database = new WorkDatabase(store);
	const events = new EventLog(database, () => clock.wallMs());
	const approvals = new ApprovalRows(store, audit, masterKey);
	// Its own outbox: a device can still lose its rights when the session's approvals can't be opened.
	const revisions = new NativeDraftRevisions(store, audit, masterKey, clock);
	try {
		const outbox = new NativeOutboxProposals(
			store,
			audit,
			masterKey,
			revisions,
			devices,
			new Authorizer(devices),
			identity,
			clock,
		);
		try {
			return database.write((work: WorkScope) => {
				const tx = database.sql(work);
				return decide(tx, (device) => {
					const at = clock.wallMs();
					const affected = tx.all<{ id: string }>(APPROVED_WITH, [device]).map(({ id }) => id);
					const voided = approvals.voidRevoked(tx, device, affected, at);
					const reapproval = returnRevokedNativeOutboxInTransaction(outbox, tx, affected, at);
					// An item still collecting approvals stays pending, one approval short.
					for (const lost of voided)
						if (!affected.includes(lost.outboxId))
							appendOutboxRestoreChangedInTransaction(events, tx, lost);
					return reapproval;
				});
			});
		} finally {
			destroyNativeOutboxProposals(outbox);
		}
	} finally {
		destroyRevisions.call(revisions);
	}
}
