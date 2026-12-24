import type { Account } from "@draftyak/protocol/entities/account";
import { OutboxItem, type OutboxState, type StateReason } from "@draftyak/protocol/entities/outbox";
import type { SchedulingStatus } from "@draftyak/protocol/hub-runtime";
import { UtcMs } from "@draftyak/protocol/scalars";
import type { ScheduledItem } from "@draftyak/protocol/scheduled-summary";
import { Authorizer } from "../authz/authorizer.ts";
import { AuthzError } from "../authz/errors.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { immutableDraftData } from "../drafts/revisions.ts";
import {
	type NativeRuntimeState,
	nativeRuntimeStatusInTransaction,
} from "../lifecycle/native-runtime-state.ts";
import type { HubSession } from "../lifecycle/session.ts";
import { requireNativeOutboxCancelPermission } from "../outbox/cancel-permission.ts";
import { NativeOutboxProposals, type NativeProposalRecord } from "../outbox/propose.ts";
import type { HoldKind, HoldView } from "../outbox/scheduler-ports.ts";
import {
	ACCOUNT_KEPT,
	type NativeOutboxReadContext,
	operateNativeOutbox,
	ownedOutboxReader,
	scheduledItemOf,
} from "./device/outbox-context.ts";

export interface NativeSchedulingSources {
	readonly outbox: NativeOutboxReadContext;
	readonly runtime: NativeRuntimeState;
	/** The running scheduler's holds. Without this the page says that it can't tell. */
	readonly holds?: () => readonly HoldView[];
}
export interface ScheduledHold {
	readonly kind: HoldKind;
	readonly since: number;
}
export interface ScheduledSend {
	readonly item: OutboxItem;
	readonly summary: ScheduledItem;
	/** False for a message that starts a conversation, where no reply can arrive first. */
	readonly inConversation: boolean;
	readonly accountMode: Account["mode"];
	readonly hold: ScheduledHold | null;
}
export interface ScheduledSendPage {
	readonly scheduling: SchedulingStatus;
	readonly holdsKnown: boolean;
	readonly sends: readonly ScheduledSend[];
	readonly nextId: string | null;
}
export interface OutboxCancelResult {
	readonly outboxId: string;
	readonly outcome: "cancelled" | "unchanged";
	readonly state: OutboxState;
	readonly stateReason: StateReason | null;
}
export interface SchedulingOutboxHandle {
	page(peer: NativeDevicePeer, afterId: string | null): ScheduledSendPage;
	/** Undefined for an id that isn't one of the owner's. */
	cancel(peer: NativeDevicePeer, outboxId: string): OutboxCancelResult | undefined;
}

export const SCHEDULED_PAGE_SIZE = 50;
const shownStates = new Set<OutboxState>([
	"SCHEDULED",
	"SENDING",
	"RETRY_WAIT",
	"UNKNOWN",
	"NEEDS_REAPPROVAL",
]);
const holdable = new Set<OutboxState>(["SCHEDULED", "RETRY_WAIT"]);
// A voided send stays listed until its draft is proposed again, sent or discarded.
const PAGE = `SELECT o.id AS id FROM main.outbox AS o
 WHERE o.user_id=? AND o.schedule_kind='at' AND o.id>? AND ${ACCOUNT_KEPT} AND (
  o.state IN ('SCHEDULED','SENDING','RETRY_WAIT','UNKNOWN') OR (o.state='NEEDS_REAPPROVAL'
   AND NOT EXISTS (SELECT 1 FROM main.outbox AS n WHERE n.draft_id=o.draft_id AND n.audit_seq>o.audit_seq)
   AND EXISTS (SELECT 1 FROM main.native_drafts AS d WHERE d.id=o.draft_id
    AND json_extract(d.payload,'$.draft.state')='open')))
 ORDER BY o.id LIMIT ?`;
const cancelInTransaction = NativeOutboxProposals.prototype.cancelInTransaction;

function itemOf(record: NativeProposalRecord): OutboxItem {
	return OutboxItem.parse({
		id: record.id,
		accountId: record.accountId,
		draftId: record.draftId,
		rev: record.rev,
		proposedBy: { kind: "owner", id: record.userId },
		contentHash: record.contentHash,
		flagsHash: record.flagsHash,
		notBefore: record.notBefore,
		deliverBy: record.deliverBy,
		requiredApprovals: record.requiredApprovals,
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
		state: record.state,
		stateReason: record.stateReason,
	});
}

function readHolds(source: NativeSchedulingSources["holds"]): readonly HoldView[] | undefined {
	try {
		return source?.();
	} catch {
		return undefined;
	}
}

function holdOf(
	{ id, accountId, state }: NativeProposalRecord,
	holds: readonly HoldView[] = [],
): ScheduledHold | null {
	if (!holdable.has(state)) return null;
	const own = holds.filter((hold) => hold.accountId === accountId);
	const hold =
		own.find(({ scope, outboxId }) => scope === "item" && outboxId === id) ??
		own.find(({ scope }) => scope === "account");
	return hold === undefined ? null : { kind: hold.kind, since: UtcMs.parse(hold.sinceWall) };
}

/** Saved scheduling data and withdrawal. Nothing here approves, schedules or sends. */
export function createSchedulingOutbox(
	session: HubSession,
	{ outbox, runtime, holds: source }: NativeSchedulingSources,
): SchedulingOutboxHandle {
	const authorizer = new Authorizer(session.devices);
	return Object.freeze({
		page(peer: NativeDevicePeer, afterId: string | null): ScheduledSendPage {
			return operateNativeOutbox(outbox, peer, "read", (proposals, tx, grant) => {
				const owned = ownedOutboxReader(session, proposals, tx, grant);
				const ids = tx.all<{ id: string }>(PAGE, [
					grant.ownerUserId,
					afterId ?? "",
					SCHEDULED_PAGE_SIZE + 1,
				]);
				const holds = readHolds(source);
				const sends = ids.slice(0, SCHEDULED_PAGE_SIZE).map(({ id }) => {
					const found = owned(id);
					if (!shownStates.has(found.record.state)) throw new AuthzError("UNAVAILABLE");
					return {
						item: itemOf(found.record),
						summary: scheduledItemOf(found),
						inConversation: found.record.snapshot.conversation !== null,
						accountMode: found.account.mode,
						hold: holdOf(found.record, holds),
					};
				});
				return immutableDraftData<ScheduledSendPage>({
					scheduling: nativeRuntimeStatusInTransaction(runtime, tx),
					holdsKnown: holds !== undefined,
					sends,
					nextId: ids.length > SCHEDULED_PAGE_SIZE ? (sends.at(-1)?.item.id ?? null) : null,
				});
			});
		},
		cancel(peer: NativeDevicePeer, outboxId: string): OutboxCancelResult | undefined {
			return operateNativeOutbox(outbox, peer, "draft", (proposals, tx, _grant, scope) => {
				// The cancellation checks this too, but reports every refusal as the same failure.
				requireNativeOutboxCancelPermission(session.store, session.devices, authorizer, tx, peer);
				const result = cancelInTransaction.call(proposals, scope, peer, outboxId);
				if (result === undefined) return undefined;
				const { id, state, stateReason } = result.record;
				return Object.freeze({
					outboxId: id,
					outcome: result.cancelled ? "cancelled" : "unchanged",
					state,
					stateReason,
				});
			});
		},
	});
}
