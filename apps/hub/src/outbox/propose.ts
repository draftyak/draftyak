import { createHmac, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import { DataClass } from "@draftyak/protocol/data-class";
import { SendReview } from "@draftyak/protocol/device-api";
import type { Account } from "@draftyak/protocol/entities/account";
import { OutboxState, StateReason } from "@draftyak/protocol/entities/outbox";
import { type Flag, Flags, flagsHash } from "@draftyak/protocol/flags";
import { canonicalize } from "@draftyak/protocol/jcs";
import { Sha256Hex } from "@draftyak/protocol/scalars";
import { renderLocalWallTime } from "@draftyak/protocol/schedule";
import { CurrentSendSnapshotV1, contentHash, sendWindow } from "@draftyak/protocol/snapshot";
import { type AccountRecord, NativeAccounts } from "../accounts/records.ts";
import { AuditChain } from "../audit/chain.ts";
import { Authorizer, assertAuthorizerStore } from "../authz/authorizer.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { NativeDraftFreeze } from "../drafts/freeze.ts";
import {
	captureDraftBinding,
	captureDraftData,
	type DraftAppend,
	type DraftBinding,
	immutableDraftData,
	NativeDraftRevisions,
	type NativeRevision,
} from "../drafts/revisions.ts";
import { appendOutboxRestoreChangedInTransaction, EventLog } from "../events/log.ts";
import { DeviceRegistry } from "../identity/devices.ts";
import type { HubIdentity } from "../identity/hub-key.ts";
import { WorkDatabase, type WorkScope } from "../jobs/database.ts";
import { fields, id, integer } from "../jobs/values.ts";
import { type Clock, systemClock } from "../kernel/clock.ts";
import { newId } from "../kernel/ids.ts";
import { MasterKey } from "../kernel/master-key.ts";
import { readStamp } from "../store/read-stamp.ts";
import {
	assertStoreTransaction,
	HubStore,
	type SqlReader,
	type SqlTransaction,
} from "../store/store.ts";
import { requireNativeOutboxCancelPermission } from "./cancel-permission.ts";
import { ProposalError, refuseProposal as refused } from "./propose-errors.ts";
import { sendEnding } from "./settle.ts";
import { readSendAttemptInTransaction, type SendAttemptState } from "./ticket-storage.ts";
import { consumeVerifiedSendApproval, spendSealedApprovals } from "./verifier.ts";
import { ApprovalRows } from "./verifier-rows.ts";
import type {
	SendApplyResult,
	SendClaim,
	SendClaimFacts,
	SendClaimInput,
	SendTargetRecord,
	StoredSendApproval,
	VerifiedSendApproval,
} from "./verifier-types.ts";

export { NativeOutboxError, ProposalError, type ProposalErrorCode } from "./propose-errors.ts";
export const OUTBOX_MIGRATIONS: string = fileURLToPath(
	new URL(
		import.meta.url.endsWith(".ts") ? "./propose-migrations/" : "./outbox/propose-migrations/",
		import.meta.url,
	),
);
export const NATIVE_OUTBOX_DEFAULT_UNDO_MS = 10_000;
export const NATIVE_OUTBOX_DEFAULT_TTL_MS = 86_400_000;
export interface NativeOutboxSettings {
	readonly undoWindowMs?: number;
	readonly requiredApprovals?: number;
	readonly requiredUsers?: readonly string[];
	readonly proposalTtlMs?: number;
}
/** Candidate data only. Native currentness and account/flag facts are independently required. */
export interface NativeProposalInput {
	readonly binding: DraftBinding;
	readonly expectedRev: number;
	readonly snapshot: CurrentSendSnapshotV1;
	readonly dataClass: string;
	readonly requiredApprovals: number;
	readonly requiredUsers: readonly string[];
	readonly undoWindowMs: number;
	readonly expiresAt: number;
}
export interface NativeProposalFacts {
	readonly accountId: string;
	readonly conversationId: string | null;
	readonly dataClass: string;
	readonly footer: string;
	readonly kind: "email" | "chat";
	readonly email?: {
		readonly from: string;
		readonly threadId?: string;
		readonly inReplyTo?: string;
		readonly references: readonly string[];
	};
	readonly chat?: Extract<CurrentSendSnapshotV1, { kind: "chat" }>["chat"];
	/** The newest inbound message of the conversation, in whole microseconds, or null without one. */
	readonly inboundWatermark: number | null;
}
/** Native composition supplies data, never rights or a substitute target/approval proof. */
export interface NativeProposalProviders {
	readonly facts: (
		tx: SqlTransaction,
		binding: DraftBinding,
		revision: NativeRevision,
	) => NativeProposalFacts | undefined;
	readonly flags: (
		tx: SqlTransaction,
		binding: DraftBinding,
		revision: NativeRevision,
		snapshot: CurrentSendSnapshotV1,
	) => readonly Flag[] | undefined;
}
export interface NativeProposalRecord extends Omit<SendTargetRecord, "targetVersion"> {
	readonly binding: DraftBinding;
	readonly rev: number;
	readonly revisionContentHash: string;
	readonly lockId: string;
	readonly notBefore: number | null;
	readonly deliverBy: number | null;
	/** The newest inbound message when the item was proposed. With null, every inbound one is new. */
	readonly inboundWatermark: number | null;
	/** What the item was approved with. The claim spends these approvals and no others. */
	readonly sealedApprovals?: {
		readonly targetVersion: number;
		readonly approvalIds: readonly string[];
	};
	readonly createdAt: number;
	readonly updatedAt: number;
}
/** An item that can no longer be cancelled comes back as it stands. */
export interface NativeOutboxCancellation {
	readonly cancelled: boolean;
	readonly record: NativeProposalRecord;
}
export interface NativeOutboxAccountWithdrawal {
	readonly withdrawn: readonly string[];
	/** Where the next call continues, or null at the end of the account's items. */
	readonly afterId: string | null;
}
type ThreadFacts = Pick<NonNullable<NativeProposalFacts["email"]>, "inReplyTo" | "references">;
/** A reply's references up to the mail that it answers. After it comes the owner's own later mail. */
function answeredReferences({ inReplyTo, references }: ThreadFacts): readonly string[] {
	const end = inReplyTo === undefined ? -1 : references.lastIndexOf(inReplyTo);
	return end < 0 ? references : references.slice(0, end + 1);
}
interface Row {
	id: string;
	user_id: string;
	account_id: string;
	draft_id: string;
	state: string;
	schedule_kind: string;
	payload: string;
	audit_seq: number;
	mac: string;
}
interface Loaded {
	readonly record: NativeProposalRecord;
	readonly version: number;
	/** The text as it is stored, which an older record can't be written back to. */
	readonly payload: string;
}
/** What the scheduler can read. Nothing here writes, and none of it outlives the read. */
export interface NativeOutboxView {
	/** Finds candidates only: what it returns isn't authenticated. */
	readonly db: SqlReader;
	/** The owner's account, unless it is being disconnected. It may not be allowed to send now. */
	account(accountId: string): AccountRecord | undefined;
	/** The authenticated item, if it still waits for its send under today's owner, hub and epoch. */
	item(outboxId: string): Loaded | undefined;
}
const live = new Set<OutboxState>(["APPROVED", "SCHEDULED", "SENDING", "RETRY_WAIT", "UNKNOWN"]);
const terminal = new Set<OutboxState>([
	"SENT",
	"FAILED",
	"NEEDS_REAPPROVAL",
	"CANCELLED",
	"REJECTED",
	"SUPERSEDED",
	"EXPIRED",
]);
/** Why an open item may be stopped from outside. Every other reason has a path of its own. */
export const NATIVE_OUTBOX_VOID_REASONS = [
	"new_reply",
	"channel_changed",
	"approver_revoked",
	"credential_lost",
	"plugin_quarantined",
	"policy",
] as const;
Object.freeze(NATIVE_OUTBOX_VOID_REASONS);
export type NativeOutboxVoidReason = (typeof NATIVE_OUTBOX_VOID_REASONS)[number];
/** What became of an item whose ground is gone. */
export type NativeOutboxWithdrawal = "withdrawn" | "kept" | "damaged";
/** How the items that an account still had waiting ended when it was disconnected. */
export interface NativeOutboxDisconnectCounts {
	readonly cancelled: number;
	/** A send attempt may have delivered these. */
	readonly unknown: number;
	/** How many of both couldn't be verified. */
	readonly damaged: number;
}
interface Move {
	readonly from: readonly OutboxState[];
	readonly state: OutboxState;
	readonly reasons: readonly (StateReason | null)[];
}
/** Where a stored item can go, from which states and with which reason. */
const moves = {
	"outbox.superseded": { from: ["PENDING_APPROVAL"], state: "SUPERSEDED", reasons: [null] },
	"outbox.missed": {
		from: ["APPROVED", "SCHEDULED", "SENDING"],
		state: "NEEDS_REAPPROVAL",
		reasons: ["missed"],
	},
	"outbox.cancelled": {
		from: ["PENDING_APPROVAL", "APPROVED", "SCHEDULED", "RETRY_WAIT"],
		state: "CANCELLED",
		reasons: [null],
	},
	"outbox.voided": {
		from: ["PENDING_APPROVAL", "APPROVED", "SCHEDULED", "RETRY_WAIT"],
		state: "NEEDS_REAPPROVAL",
		reasons: NATIVE_OUTBOX_VOID_REASONS,
	},
	"outbox.claimed": { from: ["APPROVED", "SCHEDULED"], state: "SENDING", reasons: [null] },
	"outbox.sent": { from: ["SENDING", "UNKNOWN"], state: "SENT", reasons: [null] },
	"outbox.failed": { from: ["SENDING"], state: "FAILED", reasons: [null] },
	"outbox.refused": { from: ["SENDING"], state: "NEEDS_REAPPROVAL", reasons: ["policy"] },
	"outbox.unknown": { from: ["SENDING"], state: "UNKNOWN", reasons: [null] },
	"outbox.not_found": { from: ["UNKNOWN"], state: "NEEDS_REAPPROVAL", reasons: ["not_found"] },
} as const satisfies Record<string, Move>;
const WITHDRAW_BATCH = 32;
// These columns only find candidates. The target authenticates each item before it changes one.
const WITHDRAWABLE = `SELECT CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))=26 THEN id END AS id
 FROM main.outbox WHERE account_id=? AND id COLLATE BINARY>?
 AND state IN ('PENDING_APPROVAL','APPROVED','SCHEDULED','RETRY_WAIT')
 ORDER BY id COLLATE BINARY LIMIT ?`;
// With max(), SQLite takes the action from the row that has the highest seq.
const LAST_ATTEMPTS = `SELECT json_extract(refs,'$.outbox') AS id,action,max(seq) AS seq
 FROM main.audit_events WHERE action LIKE 'send.%'
 AND json_extract(refs,'$.outbox') IN (SELECT value FROM json_each(?)) GROUP BY 1`;
/** How the audit log ends a send attempt that delivered nothing. */
const unsent = new Set(
	(["FAILED", "NEEDS_REAPPROVAL", "EXPIRED"] satisfies SendAttemptState[]).map(
		(state) => `send.${state.toLowerCase()}`,
	),
);
const owners = new WeakMap<object, HubStore>();
const apply = Reflect.apply;
const accountGet = NativeAccounts.prototype.getInTransaction;
const storeRead = HubStore.prototype.read;
const storeWrite = HubStore.prototype.write;
const assertMasterKey = HubStore.prototype.assertMasterKey;
const derive = MasterKey.prototype.derive;
const revision = Object.freeze({
	assertStore: NativeDraftRevisions.prototype.assertStore,
	currentInTransaction: NativeDraftRevisions.prototype.currentInTransaction,
	appendInTransaction: NativeDraftRevisions.prototype.appendInTransaction,
	auditOutboxInTransaction: NativeDraftRevisions.prototype.auditOutboxInTransaction,
	assertConsumedInTransaction: NativeDraftRevisions.prototype.assertConsumedInTransaction,
	settleConsumedInTransaction: NativeDraftRevisions.prototype.settleConsumedInTransaction,
});
const freeze = Object.freeze({
	freezeInTransaction: NativeDraftFreeze.prototype.freezeInTransaction,
	proofInTransaction: NativeDraftFreeze.prototype.proofInTransaction,
	consumeInTransaction: NativeDraftFreeze.prototype.consumeInTransaction,
	releaseInTransaction: NativeDraftFreeze.prototype.releaseInTransaction,
});
const authorizer = Object.freeze({
	requirePeerDevice: Authorizer.prototype.requirePeerDevice,
	requireDevice: Authorizer.prototype.requireDevice,
	assertCurrentGrant: Authorizer.prototype.assertCurrentGrant,
});
const registry = Object.freeze({
	assertStore: DeviceRegistry.prototype.assertStore,
	assertIdentity: DeviceRegistry.prototype.assertIdentity,
	state: DeviceRegistry.prototype.state,
});
const auditVerify = AuditChain.prototype.verify;
const auditVerifyScope = AuditChain.prototype.verifyScope;
const auditVerifySegment = AuditChain.prototype.verifySegment;
const auditAppend = AuditChain.prototype.append;
const auditLookup = AuditChain.prototype.lookup;
const workAssertTransaction = WorkDatabase.prototype.assertTransaction;
const workWrite = WorkDatabase.prototype.write;
const workJoin = WorkDatabase.prototype.join;
const workSql = WorkDatabase.prototype.sql;
const workAbort = WorkDatabase.prototype.abort;
const appendEvent = EventLog.prototype.append;
const endApprovals = ApprovalRows.prototype.end;
const assertApprovalsIntact = ApprovalRows.prototype.assertIntact;
const listed = (states: readonly OutboxState[]): string =>
	states.map((state) => `'${state}'`).join(",");
const WAITING = `state IN (${listed(moves["outbox.cancelled"].from)})`;
const WAITING_ITEMS = `SELECT CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))=26 THEN id END AS id
 FROM main.outbox WHERE account_id=? AND ${WAITING} ORDER BY id`;
const UNKNOWN_STATE = `SELECT 1 FROM main.outbox WHERE account_id=?
 AND state NOT IN (${listed(OutboxState.options)}) LIMIT 1`;
/** The last thing that the log says about a send of each of these items. */
const LAST_SENDS = `SELECT json_extract(refs,'$.outbox') AS id,action,max(seq) AS seq
 FROM main.audit_events NOT INDEXED WHERE action LIKE 'send.%'
 AND json_extract(refs,'$.outbox') IN (SELECT value FROM json_each(?)) GROUP BY 1`;
/** After any other of its entries, a send may have gone out. */
const nothingSent: ReadonlySet<string> = new Set([
	"send.failed",
	"send.needs_reapproval",
	"send.expired",
]);
const ROW = `SELECT CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))=26 THEN id ELSE NULL END AS id,
 CASE WHEN typeof(user_id)='text' AND length(CAST(user_id AS BLOB))=26 THEN user_id ELSE NULL END AS user_id,
 CASE WHEN typeof(account_id)='text' AND length(CAST(account_id AS BLOB))=26 THEN account_id ELSE NULL END AS account_id,
 CASE WHEN typeof(draft_id)='text' AND length(CAST(draft_id AS BLOB))=26 THEN draft_id ELSE NULL END AS draft_id,
 CASE WHEN typeof(state)='text' AND length(CAST(state AS BLOB))<=32 THEN state ELSE NULL END AS state,
 CASE WHEN typeof(schedule_kind)='text' AND length(CAST(schedule_kind AS BLOB))<=4 THEN schedule_kind ELSE NULL END AS schedule_kind,
 CASE WHEN typeof(payload)='text' AND length(CAST(payload AS BLOB)) BETWEEN 1 AND 2097152 THEN payload ELSE NULL END AS payload,
 CASE WHEN typeof(audit_seq)='integer' AND audit_seq BETWEEN 1 AND 9007199254740991 THEN audit_seq ELSE NULL END AS audit_seq,
 CASE WHEN typeof(mac)='text' AND length(CAST(mac AS BLOB))=64 THEN mac ELSE NULL END AS mac FROM main.outbox`;
const recordKeys = [
	"id",
	"userId",
	"accountId",
	"draftId",
	"dataClass",
	"snapshot",
	"contentHash",
	"flags",
	"flagsHash",
	"requiredApprovals",
	"requiredUsers",
	"undoWindowMs",
	"expiresAt",
	"state",
	"stateReason",
	"binding",
	"rev",
	"revisionContentHash",
	"lockId",
	"notBefore",
	"deliverBy",
	"createdAt",
	"updatedAt",
] as const;
/** Names the lock that the item's claim has used up. */
const consumedLock = ({ binding, rev, lockId, id }: NativeProposalRecord) => ({
	...binding,
	expectedRev: rev,
	lockId,
	outboxId: id,
});
function distinctIds(raw: unknown, empty = false): readonly string[] {
	const values = captureDraftData(raw);
	if (!Array.isArray(values) || values.length < (empty ? 0 : 1) || values.length > 16) refused();
	const result = values.map(id).sort();
	if (new Set(result).size !== result.length) refused();
	return Object.freeze(result);
}
function record(raw: unknown): NativeProposalRecord {
	const {
			sealedApprovals,
			inboundWatermark = null,
			...v
		} = fields(raw, recordKeys, ["sealedApprovals", "inboundWatermark"]),
		snapshot = CurrentSendSnapshotV1.parse(v.snapshot),
		bound = captureDraftBinding(v.binding as DraftBinding),
		state = OutboxState.parse(v.state),
		parsedFlags = Flags.parse(v.flags),
		userId = id(v.userId),
		outboxId = id(v.id),
		createdAt = integer(v.createdAt),
		updatedAt = integer(v.updatedAt),
		requiredUsers = distinctIds(v.requiredUsers),
		lockId = id(v.lockId),
		notBefore = v.notBefore === null ? null : integer(v.notBefore),
		deliverBy = v.deliverBy === null ? null : integer(v.deliverBy),
		stateReason = v.stateReason === null ? null : StateReason.parse(v.stateReason),
		sealed =
			sealedApprovals === undefined
				? undefined
				: fields(sealedApprovals, ["targetVersion", "approvalIds"]);
	if (
		snapshot.outbox !== outboxId ||
		snapshot.account !== id(v.accountId) ||
		snapshot.source.draft !== id(v.draftId) ||
		snapshot.source.rev !== integer(v.rev, 1) ||
		bound.accountId !== snapshot.account ||
		bound.draftId !== snapshot.source.draft ||
		bound.conversationId !== snapshot.conversation ||
		bound.channel !== snapshot.kind ||
		!Sha256Hex.safeParse(v.revisionContentHash).success ||
		contentHash(snapshot) !== v.contentHash ||
		flagsHash(parsedFlags) !== v.flagsHash ||
		!requiredUsers.includes(userId) ||
		updatedAt < createdAt ||
		integer(v.expiresAt) <= createdAt ||
		(state === "NEEDS_REAPPROVAL") !== (stateReason !== null) ||
		(live.has(state) && (deliverBy === null || notBefore === null)) ||
		(state === "PENDING_APPROVAL" && (deliverBy !== null || notBefore !== null)) ||
		(state === "PENDING_APPROVAL" && sealed !== undefined) ||
		(bound.conversationId === null && inboundWatermark !== null)
	)
		refused();
	return immutableDraftData({
		...v,
		...(sealed && {
			sealedApprovals: {
				targetVersion: integer(sealed.targetVersion, 1),
				approvalIds: distinctIds(sealed.approvalIds),
			},
		}),
		id: outboxId,
		userId,
		accountId: snapshot.account,
		draftId: bound.draftId,
		dataClass: DataClass.parse(v.dataClass),
		snapshot,
		contentHash: contentHash(snapshot),
		flags: parsedFlags,
		flagsHash: flagsHash(parsedFlags),
		requiredApprovals: integer(v.requiredApprovals, 1, 16),
		requiredUsers,
		undoWindowMs: integer(v.undoWindowMs, 0, 30_000),
		expiresAt: integer(v.expiresAt),
		state,
		stateReason,
		binding: bound,
		rev: snapshot.source.rev,
		revisionContentHash: v.revisionContentHash as string,
		lockId,
		notBefore,
		deliverBy,
		inboundWatermark: inboundWatermark === null ? null : integer(inboundWatermark),
		createdAt,
		updatedAt,
	}) as NativeProposalRecord;
}
function projection(value: NativeProposalRecord, targetVersion: number): SendTargetRecord {
	return immutableDraftData({
		id: value.id,
		userId: value.userId,
		accountId: value.accountId,
		draftId: value.draftId,
		dataClass: value.dataClass,
		snapshot: value.snapshot,
		contentHash: value.contentHash,
		flags: value.flags,
		flagsHash: value.flagsHash,
		requiredApprovals: value.requiredApprovals,
		requiredUsers: value.requiredUsers,
		undoWindowMs: value.undoWindowMs,
		expiresAt: value.expiresAt,
		state: value.state,
		stateReason: value.stateReason,
		targetVersion,
	});
}
const longest = <T extends string>(names: readonly T[]): T =>
	names.reduce((found, name) => (name.length > found.length ? name : found));
/** The bytes of an item's review in the longest state and with the longest reason it can ever get. */
function longestReview(value: NativeProposalRecord): number {
	return Buffer.byteLength(
		canonicalize(
			SendReview.parse({
				id: value.id,
				snapshot: value.snapshot,
				contentHash: value.contentHash,
				flags: value.flags,
				flagsHash: value.flagsHash,
				state: longest(OutboxState.options),
				stateReason: longest(StateReason.options),
				requiredUsers: value.requiredUsers,
				expiresAt: value.expiresAt,
			}),
		),
	);
}
/** What a claim says about the item it moved on. */
function claimFacts(
	value: NativeProposalRecord,
	targetVersion: number,
	accountGeneration: number,
): SendClaimFacts {
	if (value.notBefore === null || value.deliverBy === null) refused();
	return Object.freeze({
		item: projection(value, targetVersion),
		accountGeneration,
		claimedAt: value.updatedAt,
		notBefore: value.notBefore,
		deliverBy: value.deliverBy,
	});
}
/** How the unsent items of an account end, or undefined while it may still send them. */
function withdrawalOf(account: Account): "outbox.cancelled" | "outbox.voided" | undefined {
	if (account.status === "disconnecting" || account.mode !== "full") return "outbox.cancelled";
	return account.status === "credential_lost" ? "outbox.voided" : undefined;
}
/** Counts current users, never devices; the owner and every required user must be present. */
export function tallyApprovals(
	input: {
		readonly userId: string;
		readonly requiredApprovals: number;
		readonly requiredUsers: readonly string[];
	},
	voterUserIds: readonly string[],
): boolean {
	const value = fields(captureDraftData(input), ["userId", "requiredApprovals", "requiredUsers"]),
		captured = captureDraftData(voterUserIds);
	if (!Array.isArray(captured)) refused();
	const owner = id(value.userId),
		required = distinctIds(value.requiredUsers),
		voters = distinctIds([...new Set(captured.map(id))], true);
	if (!required.includes(owner)) refused("POLICY_DENIED");
	return (
		voters.includes(owner) &&
		voters.length >= integer(value.requiredApprovals, 1, 16) &&
		required.every((user) => voters.includes(user))
	);
}
function intersectWindows(
	snapshot: CurrentSendSnapshotV1,
	approvals: readonly StoredSendApproval[],
	undoEnd: number,
) {
	if (approvals.length < 1 || approvals.length > 16) refused();
	let deliverBy = Number.MAX_SAFE_INTEGER;
	for (const accepted of approvals) {
		const window = sendWindow(snapshot, integer(accepted.iat));
		if (
			accepted.iat > accepted.approvedAt ||
			accepted.notBefore !== (window.notBefore ?? null) ||
			accepted.deliverBy !== window.deliverBy
		)
			refused();
		deliverBy = Math.min(deliverBy, window.deliverBy);
	}
	if (
		undoEnd >= deliverBy ||
		(snapshot.schedule.kind === "at" && undoEnd > snapshot.schedule.notBefore)
	)
		refused();
	return {
		notBefore: snapshot.schedule.kind === "now" ? undoEnd : snapshot.schedule.notBefore,
		deliverBy,
	};
}

/** Owns the native target. Stored snapshots and exposed records are data, not approval authority. */
export class NativeOutboxProposals {
	readonly #store: HubStore;
	readonly #audit: AuditChain;
	readonly #revisions: NativeDraftRevisions;
	readonly #freeze: NativeDraftFreeze;
	readonly #registry: DeviceRegistry;
	readonly #authorizer: Authorizer;
	readonly #identity: HubIdentity;
	readonly #clock: Clock;
	readonly #database: WorkDatabase;
	readonly #events: EventLog;
	readonly #accounts: NativeAccounts;
	/** All that the target can do to approvals: end them. It never adds, spends or hands one out. */
	readonly #endApprovals: (
		tx: SqlTransaction,
		outboxId: string,
		at: number,
		reason: StateReason,
	) => void;
	readonly #assertApprovalsIntact: (tx: SqlTransaction, outboxId: string) => void;
	readonly #owner: object;
	readonly #settings: Required<NativeOutboxSettings>;
	readonly #providers: NativeProposalProviders;
	readonly #scopes = new WeakMap<SqlTransaction, WorkScope>();
	readonly #failedScopes = new WeakSet<WorkScope>();
	#currentScope: WorkScope | undefined;
	#key: Buffer | undefined;
	constructor(
		store: HubStore,
		audit: AuditChain,
		masterKey: MasterKey,
		revisions: NativeDraftRevisions,
		devices: DeviceRegistry,
		auth: Authorizer,
		identity: HubIdentity,
		clock: Clock = systemClock,
		settings: NativeOutboxSettings = {},
		providers?: NativeProposalProviders,
	) {
		let key: Buffer | undefined;
		try {
			if ([store, audit, masterKey, revisions, devices, auth, identity, clock].some(types.isProxy))
				refused();
			assertMasterKey.call(store, masterKey);
			registry.assertStore.call(devices, store);
			registry.assertIdentity.call(devices, identity);
			assertAuthorizerStore(auth, store);
			const owner = storeRead.call(store, (db: SqlReader) => {
				auditVerify.call(audit, db);
				return readStamp(db)?.owner;
			});
			if (typeof owner !== "object" || owner === null) refused();
			revision.assertStore.call(revisions, store);
			this.#owner = owner;
			const config = fields(
				captureDraftData(settings),
				[],
				["undoWindowMs", "requiredApprovals", "requiredUsers", "proposalTtlMs"],
			);
			this.#settings = Object.freeze({
				undoWindowMs: integer(
					config.undoWindowMs === undefined ? NATIVE_OUTBOX_DEFAULT_UNDO_MS : config.undoWindowMs,
					0,
					30_000,
				),
				requiredApprovals: integer(
					config.requiredApprovals === undefined ? 1 : config.requiredApprovals,
					1,
					16,
				),
				requiredUsers: distinctIds(
					config.requiredUsers === undefined ? [] : config.requiredUsers,
					true,
				),
				proposalTtlMs: integer(
					config.proposalTtlMs === undefined ? NATIVE_OUTBOX_DEFAULT_TTL_MS : config.proposalTtlMs,
					1,
				),
			});
			if (providers === undefined)
				this.#providers = Object.freeze({ facts: () => undefined, flags: () => undefined });
			else {
				const p = fields(providers, ["facts", "flags"]);
				if (
					[p.facts, p.flags].some(
						(fn) => typeof fn !== "function" || types.isProxy(fn) || types.isAsyncFunction(fn),
					)
				)
					refused();
				this.#providers = Object.freeze({
					facts: p.facts,
					flags: p.flags,
				}) as NativeProposalProviders;
			}
			key = derive.call(masterKey, "outbox");
		} catch {
			key?.fill(0);
			throw new ProposalError();
		}
		this.#key = key;
		this.#store = store;
		this.#audit = audit;
		this.#revisions = revisions;
		this.#freeze = new NativeDraftFreeze(revisions);
		this.#registry = devices;
		this.#authorizer = auth;
		this.#identity = identity;
		this.#clock = clock;
		this.#database = new WorkDatabase(store);
		this.#events = new EventLog(this.#database, () => this.#now());
		this.#accounts = new NativeAccounts(this.#database, this.#events, audit, () => this.#now());
		const approvals = new ApprovalRows(store, audit, masterKey);
		this.#endApprovals = (...ending) => endApprovals.apply(approvals, ending);
		this.#assertApprovalsIntact = (...item) => assertApprovalsIntact.apply(approvals, item);
		owners.set(this, store);
	}
	assertActive(): void {
		this.#active();
	}
	#active(): void {
		if (!this.#key || owners.get(this) !== this.#store) refused();
		registry.assertStore.call(this.#registry, this.#store);
	}
	#now(): number {
		return integer(this.#clock.wallMs());
	}
	#reader(db: SqlReader): SqlTransaction {
		this.#active();
		assertStoreTransaction(this.#store, db as SqlTransaction);
		const scope = this.#scopes.get(db as SqlTransaction);
		if (!scope || scope !== this.#currentScope || this.#failedScopes.has(scope)) refused();
		if (readStamp(db)?.owner !== this.#owner) refused();
		auditVerifyScope.call(this.#audit, db);
		return db as SqlTransaction;
	}
	#mac(value: unknown): string {
		if (!this.#key) refused();
		return createHmac("sha256", this.#key)
			.update("draftyak/outbox-proposal/v1\n")
			.update(canonicalize(value))
			.digest("hex");
	}
	#load(db: SqlReader, outboxId: string): Loaded | undefined {
		return this.#authenticatedLoad(this.#reader(db), outboxId);
	}
	#authenticatedLoad(db: SqlTransaction, outboxId: string): Loaded | undefined {
		const tx = auditLookup.call(this.#audit, db, outboxId);
		const row = tx.get<Row>(`${ROW} WHERE id=?`, [id(outboxId)]);
		if (!row) return undefined;
		const { mac, ...signed } = row;
		if (
			typeof row.payload !== "string" ||
			!Sha256Hex.safeParse(mac).success ||
			!timingSafeEqual(Buffer.from(mac, "hex"), Buffer.from(this.#mac(signed), "hex"))
		)
			refused();
		const raw = JSON.parse(row.payload),
			value = record(raw),
			// Items from before the watermark was stored have no such field. They read as null.
			{ inboundWatermark: _, ...older } = value;
		if (
			canonicalize(Object.hasOwn(raw, "inboundWatermark") ? value : older) !== row.payload ||
			value.id !== row.id ||
			value.userId !== row.user_id ||
			value.accountId !== row.account_id ||
			value.draftId !== row.draft_id ||
			value.state !== row.state ||
			value.snapshot.schedule.kind !== row.schedule_kind ||
			(value.sealedApprovals && value.sealedApprovals.targetVersion >= row.audit_seq)
		)
			refused();
		const latest = tx.get<{ seq: number }>(
			"SELECT seq FROM main.audit_events WHERE refs=? AND action IN ('outbox.proposed','outbox.superseded','outbox.approved','outbox.missed','outbox.restored','outbox.expired','outbox.claimed','outbox.voided','outbox.sent','outbox.failed','outbox.refused','outbox.unknown','outbox.cancelled','outbox.revoked','outbox.not_found') ORDER BY seq DESC LIMIT 1",
			[canonicalize({ outbox: value.id })],
		);
		if (latest?.seq !== row.audit_seq) refused();
		return { record: value, version: integer(row.audit_seq, 1), payload: row.payload };
	}
	#fence(tx: SqlTransaction): void {
		this.#active();
		apply(workAssertTransaction, this.#database, [tx]);
		if (readStamp(tx)?.owner !== this.#owner) refused();
	}
	#restoreReader(tx: SqlTransaction): void {
		this.#fence(tx);
		// Only an expiry on a running hub has a scope here, and that write has read the log already.
		apply(this.#scopes.has(tx) ? auditVerifyScope : auditVerify, this.#audit, [tx]);
	}
	#restoreOne(tx: SqlTransaction, loaded: Loaded, expiredAt?: number, revokedAt?: number): void {
		const revoking = revokedAt !== undefined;
		// A running hub authenticates the whole chain once around all revoked items, not for each.
		const reader = (): void => (revoking ? this.#fence(tx) : this.#restoreReader(tx));
		reader();
		const before = loaded.record;
		const expiring = expiredAt !== undefined;
		// The original hub may have sent it after the backup was made, so its draft stays locked.
		const sending = before.state === "SENDING";
		if (expiredAt !== undefined) {
			if (
				before.state !== "PENDING_APPROVAL" ||
				!Number.isSafeInteger(expiredAt) ||
				expiredAt < before.expiresAt
			)
				refused();
		} else if (
			before.state !== "APPROVED" &&
			before.state !== "SCHEDULED" &&
			!(revoking ? before.state === "RETRY_WAIT" : sending)
		) {
			refused();
		}
		const current = apply(revision.currentInTransaction, this.#revisions, [tx, before.binding]);
		if (
			current.lockId !== before.lockId ||
			current.revision.rev !== before.rev ||
			current.flagsHash !== before.flagsHash ||
			current.revision.contentSha256 !== before.revisionContentHash
		)
			refused();
		const at = Math.max(expiredAt ?? revokedAt ?? this.#now(), before.updatedAt);
		reader();
		// The claim that led to a retry consumed the draft lock. One still under way keeps its draft locked.
		if (before.state === "RETRY_WAIT")
			apply(revision.settleConsumedInTransaction, this.#revisions, [
				tx,
				{
					...before.binding,
					expectedRev: before.rev,
					lockId: before.lockId,
					outboxId: before.id,
					outcome: "returned",
				},
			]);
		else if (!sending)
			apply(freeze.releaseInTransaction, this.#freeze, [tx, before.binding, before.id]);
		const value = record({
			...before,
			state: expiring ? "EXPIRED" : sending ? "UNKNOWN" : "NEEDS_REAPPROVAL",
			stateReason: expiring || sending ? null : revoking ? "approver_revoked" : "restored",
			updatedAt: at,
		});
		apply(auditAppend, this.#audit, [
			tx,
			{
				id: newId(at),
				at,
				action: expiring
					? "outbox.expired"
					: sending
						? "outbox.unknown"
						: revoking
							? "outbox.revoked"
							: "outbox.restored",
				actor: { kind: "hub", id: null },
				refs: { outbox: value.id },
			},
		]);
		const receipt = tx.get<{ seq: number }>(
			"SELECT audit_seq AS seq FROM main.audit_meta WHERE singleton=1",
		);
		const signed = {
			id: value.id,
			user_id: value.userId,
			account_id: value.accountId,
			draft_id: value.draftId,
			state: value.state,
			schedule_kind: value.snapshot.schedule.kind,
			payload: canonicalize(value),
			audit_seq: integer(receipt?.seq, 1),
		};
		const prior = {
			id: before.id,
			user_id: before.userId,
			account_id: before.accountId,
			draft_id: before.draftId,
			state: before.state,
			schedule_kind: before.snapshot.schedule.kind,
			payload: loaded.payload,
			audit_seq: loaded.version,
		};
		reader();
		if (
			tx.run(
				"UPDATE main.outbox SET state=?,payload=?,audit_seq=?,mac=? WHERE id=? AND user_id=? AND account_id=? AND draft_id=? AND state=? AND schedule_kind=? AND payload=? AND audit_seq=? AND mac=?",
				[
					signed.state,
					signed.payload,
					signed.audit_seq,
					this.#mac(signed),
					...Object.values(prior),
					this.#mac(prior),
				],
			).changes !== 1
		)
			refused();
		appendOutboxRestoreChangedInTransaction(this.#events, tx, {
			userId: value.userId,
			accountId: value.accountId,
			dataClass: value.dataClass,
			outboxId: value.id,
		});
		reader();
		const saved = this.#authenticatedLoad(tx, value.id);
		const finalCurrent = apply(revision.currentInTransaction, this.#revisions, [tx, value.binding]);
		if (
			!saved ||
			saved.version !== signed.audit_seq ||
			canonicalize(saved.record) !== signed.payload ||
			finalCurrent.lockId !== (sending ? before.lockId : null) ||
			finalCurrent.revision.rev !== before.rev ||
			finalCurrent.flagsHash !== before.flagsHash ||
			finalCurrent.revision.contentSha256 !== before.revisionContentHash
		)
			refused();
	}
	/** Restriction only; the fixed offline receiver owns this original native transaction. */
	resetForRestoreInTransaction(tx: SqlTransaction): number {
		try {
			this.#restoreReader(tx);
			let after = "";
			let changed = 0;
			for (;;) {
				this.#restoreReader(tx);
				const rows = tx.all<{ id: string | null }>(
					"SELECT CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))=26 THEN id ELSE NULL END AS id FROM main.outbox WHERE id COLLATE BINARY>? ORDER BY id COLLATE BINARY LIMIT 128",
					[after],
				);
				if (rows.length > 128) refused();
				for (const row of rows) {
					const outboxId = id(row.id);
					if (outboxId <= after) refused();
					const loaded = this.#authenticatedLoad(tx, outboxId) ?? refused();
					if (["APPROVED", "SCHEDULED", "SENDING"].includes(loaded.record.state)) {
						this.#restoreOne(tx, loaded);
						changed = integer(changed + 1, 1);
					}
					after = outboxId;
				}
				if (rows.length < 128) break;
			}
			this.#restoreReader(tx);
			return changed;
		} catch (error) {
			this.#abortTransaction(tx);
			this.#abortCurrent();
			throw error instanceof ProposalError ? error : new ProposalError();
		}
	}
	/** Expire only pending proposals whose stored TTL has elapsed at this operation's clock snapshot. */
	expirePendingForRestoreInTransaction(tx: SqlTransaction): number {
		try {
			this.#restoreReader(tx);
			const at = this.#now();
			this.#restoreReader(tx);
			let after = "";
			let changed = 0;
			for (;;) {
				this.#restoreReader(tx);
				const rows = tx.all<{ id: string | null }>(
					"SELECT CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))=26 THEN id ELSE NULL END AS id FROM main.outbox WHERE id COLLATE BINARY>? ORDER BY id COLLATE BINARY LIMIT 128",
					[after],
				);
				if (rows.length > 128) refused();
				for (const row of rows) {
					const outboxId = id(row.id);
					if (outboxId <= after) refused();
					const loaded = this.#authenticatedLoad(tx, outboxId) ?? refused();
					if (loaded.record.state === "PENDING_APPROVAL" && at >= loaded.record.expiresAt) {
						this.#restoreOne(tx, loaded, at);
						changed = integer(changed + 1, 1);
					}
					after = outboxId;
				}
				if (rows.length < 128) break;
			}
			this.#restoreReader(tx);
			return changed;
		} catch (error) {
			this.#abortTransaction(tx);
			this.#abortCurrent();
			throw error instanceof ProposalError ? error : new ProposalError();
		}
	}
	/** Restriction only; the caller's own native write has just revoked the approver. */
	returnRevokedInTransaction(
		tx: SqlTransaction,
		ids: readonly string[],
		revokedAt: number,
	): number {
		try {
			this.#restoreReader(tx);
			const at = integer(revokedAt);
			for (const outboxId of ids)
				this.#restoreOne(tx, this.#authenticatedLoad(tx, outboxId) ?? refused(), undefined, at);
			this.#restoreReader(tx);
			return ids.length;
		} catch (error) {
			this.#abortTransaction(tx);
			this.#abortCurrent();
			throw error instanceof ProposalError ? error : new ProposalError();
		}
	}
	#reading<T>(db: SqlReader, work: () => T): T {
		try {
			return work();
		} catch (error) {
			this.#abortTransaction(db);
			this.#abortCurrent();
			throw error instanceof ProposalError ? error : new ProposalError();
		}
	}
	get(db: SqlReader, outboxId: string): NativeProposalRecord | undefined {
		return this.#reading(db, () => this.#load(db, outboxId)?.record);
	}
	item(db: SqlReader, outboxId: string): SendTargetRecord | undefined {
		return this.#reading(db, () => {
			const loaded = this.#load(db, outboxId);
			if (!loaded) return undefined;
			this.#assertCurrentItem(this.#reader(db), loaded);
			return projection(loaded.record, loaded.version);
		});
	}
	/** An unchanged item's version, and the watermark that the hub's own data gives it now. */
	current(
		db: SqlReader,
		outboxId: string,
	): { readonly version: number; readonly inboundWatermark: number | null } | undefined {
		return this.#reading(db, () => {
			const loaded = this.#load(db, outboxId);
			if (!loaded) return undefined;
			const inboundWatermark = this.#assertCurrentItem(this.#reader(db), loaded);
			return { version: loaded.version, inboundWatermark };
		});
	}
	#frozenRevision(tx: SqlTransaction, item: NativeProposalRecord): NativeRevision {
		const current = revision.currentInTransaction.call(this.#revisions, tx, item.binding),
			authority = registry.state.call(this.#registry, tx);
		if (
			authority.ownerUserId !== item.userId ||
			authority.epoch !== item.snapshot.epoch ||
			item.snapshot.hub !== this.#identity.hid ||
			current.revision.rev !== item.rev ||
			current.flagsHash !== item.flagsHash ||
			current.revision.contentSha256 !== item.revisionContentHash ||
			current.lockId !== item.lockId
		)
			refused();
		return current;
	}
	/** Refuses unless the item is still what was proposed. Returns today's watermark. */
	#assertCurrentItem(tx: SqlTransaction, loaded: Loaded): number | null {
		const item = loaded.record,
			current = this.#frozenRevision(tx, item),
			inboundWatermark = this.#nativeData(
				tx,
				item.userId,
				item.binding,
				current,
				item.snapshot,
				item.dataClass,
				true,
			);
		freeze.proofInTransaction.call(this.#freeze, tx, item.binding, item.id);
		const after = this.#load(tx, item.id),
			authorityAfter = registry.state.call(this.#registry, tx);
		if (
			!after ||
			after.version !== loaded.version ||
			canonicalize(after.record) !== canonicalize(item) ||
			authorityAfter.ownerUserId !== item.userId ||
			authorityAfter.epoch !== item.snapshot.epoch
		)
			refused();
		this.#account(tx, item.userId, item.binding, item.snapshot);
		return inboundWatermark;
	}
	write<T>(work: (tx: SqlTransaction, scope: WorkScope) => T): T {
		this.#active();
		if (typeof work !== "function" || types.isProxy(work) || types.isAsyncFunction(work)) refused();
		return workWrite.call(this.#database, (scope: WorkScope) => this.#within(scope, work)) as T;
	}
	/** Works in a write that another module of this store opened. A refusal undoes all of that write. */
	join<T>(tx: SqlTransaction, work: (tx: SqlTransaction, scope: WorkScope) => T): T {
		this.#active();
		if (typeof work !== "function" || types.isProxy(work) || types.isAsyncFunction(work)) refused();
		if (this.#currentScope) refused();
		try {
			return workJoin.call(this.#database, tx, (scope: WorkScope) =>
				this.#within(scope, work),
			) as T;
		} catch (error) {
			throw error instanceof ProposalError ? error : new ProposalError();
		}
	}
	#within<T>(scope: WorkScope, work: (tx: SqlTransaction, scope: WorkScope) => T): T {
		const tx = workSql.call(this.#database, scope);
		this.#scopes.set(tx, scope);
		this.#currentScope = scope;
		try {
			this.#reader(tx);
			return work(tx, scope);
		} catch (error) {
			workAbort.call(this.#database, scope);
			throw error instanceof ProposalError ? error : new ProposalError();
		} finally {
			this.#scopes.delete(tx);
			this.#currentScope = undefined;
		}
	}
	assertScope(tx: SqlTransaction, scope: WorkScope): void {
		this.#mutate(scope, (actualTx) => {
			if (actualTx !== tx) refused();
		});
	}
	/** Tightening only: a failed native operation may poison its own scope even during shutdown. */
	abortScope(scope: WorkScope): void {
		this.#failedScopes.add(scope);
		workAbort.call(this.#database, scope);
	}
	abortTransaction(db: SqlReader): void {
		this.#abortTransaction(db);
	}
	#abortTransaction(db: SqlReader): void {
		const scope = this.#scopes.get(db as SqlTransaction);
		if (scope) {
			this.#failedScopes.add(scope);
			workAbort.call(this.#database, scope);
		}
	}
	#abortCurrent(): void {
		if (this.#currentScope) {
			this.#failedScopes.add(this.#currentScope);
			workAbort.call(this.#database, this.#currentScope);
		}
	}
	#mutate<T>(scope: WorkScope, work: (tx: SqlTransaction) => T): T {
		try {
			const tx = workSql.call(this.#database, scope);
			this.#reader(tx);
			return work(tx);
		} catch (error) {
			try {
				this.#failedScopes.add(scope);
				workAbort.call(this.#database, scope);
			} catch {
				/* A foreign scope grants no mutation. */
			}
			this.#abortCurrent();
			throw error instanceof ProposalError ? error : new ProposalError();
		}
	}
	#save(
		scope: WorkScope,
		raw: NativeProposalRecord,
		action: "outbox.proposed" | "outbox.approved" | keyof typeof moves,
		insert = false,
		expected?: Loaded,
		by: "hub" | "cli" = "hub",
	): Loaded {
		const tx = workSql.call(this.#database, scope),
			value = record(raw),
			payload = canonicalize(value),
			move: Move | undefined =
				action === "outbox.proposed" || action === "outbox.approved" ? undefined : moves[action];
		if (move) {
			if (
				insert ||
				!expected ||
				!move.from.includes(expected.record.state) ||
				value.state !== move.state ||
				!move.reasons.includes(value.stateReason) ||
				value.updatedAt < expected.record.updatedAt ||
				canonicalize({
					...value,
					state: expected.record.state,
					stateReason: expected.record.stateReason,
					updatedAt: expected.record.updatedAt,
				}) !== canonicalize(expected.record)
			)
				refused();
		} else if (expected !== undefined) refused();
		// Only a new item is measured: a stored one can always be stopped and settled.
		if (Buffer.byteLength(payload) > 2097152 || (insert && longestReview(value) > 1048576))
			refused();
		const audit_seq = revision.auditOutboxInTransaction.call(
				this.#revisions,
				tx,
				action,
				value.id,
				by,
			).seq,
			signed = {
				id: value.id,
				user_id: value.userId,
				account_id: value.accountId,
				draft_id: value.draftId,
				state: value.state,
				schedule_kind: value.snapshot.schedule.kind,
				payload,
				audit_seq,
			},
			mac = this.#mac(signed);
		if (insert)
			tx.run(
				"INSERT INTO main.outbox(id,user_id,account_id,draft_id,state,schedule_kind,payload,audit_seq,mac) VALUES(?,?,?,?,?,?,?,?,?)",
				Object.values({ ...signed, mac }),
			);
		else if (move) {
			if (!expected) refused();
			const before = expected.record;
			const prior = {
				id: before.id,
				user_id: before.userId,
				account_id: before.accountId,
				draft_id: before.draftId,
				state: before.state,
				schedule_kind: before.snapshot.schedule.kind,
				payload: expected.payload,
				audit_seq: expected.version,
			};
			if (
				tx.run(
					"UPDATE main.outbox SET state=?,payload=?,audit_seq=?,mac=? WHERE id=? AND user_id=? AND account_id=? AND draft_id=? AND state=? AND schedule_kind=? AND payload=? AND audit_seq=? AND mac=?",
					[value.state, payload, audit_seq, mac, ...Object.values(prior), this.#mac(prior)],
				).changes !== 1
			)
				refused();
		} else if (
			tx.run(
				"UPDATE main.outbox SET state=?,payload=?,audit_seq=?,mac=? WHERE id=? AND state='PENDING_APPROVAL'",
				[value.state, payload, audit_seq, mac, value.id],
			).changes !== 1
		)
			refused();
		appendEvent.call(this.#events, scope, {
			userId: value.userId,
			accountId: value.accountId,
			dataClass: DataClass.parse(value.dataClass),
			kind: "outbox.changed",
			ids: [value.id],
		});
		return { record: value, version: audit_seq, payload };
	}
	draftLocked(db: SqlReader, draftId: string): boolean {
		return this.#reading(db, () => {
			const tx = this.#reader(db),
				rows = tx.all<{ id: string }>(
					"SELECT id FROM main.outbox WHERE draft_id=? AND state IN ('APPROVED','SCHEDULED','SENDING','RETRY_WAIT','UNKNOWN') LIMIT 2",
					[id(draftId)],
				);
			if (rows.length > 1) refused();
			for (const row of rows)
				if (!live.has(this.#load(tx, row.id)?.record.state ?? "FAILED")) refused();
			return rows.length === 1;
		});
	}
	/**
	 * The scheduler reads this way again and again, so it checks the audit log only from the oldest
	 * item it read to the end, and only if asked to. The claim checks all of it again.
	 */
	view<T>(work: (view: NativeOutboxView) => T, checkLog: boolean): T {
		try {
			this.#active();
			return storeWrite.call(this.#store, (tx: SqlTransaction) => {
				const { ownerUserId, epoch } = registry.state.call(this.#registry, tx);
				let oldest = Number.POSITIVE_INFINITY;
				const result = work(
					Object.freeze({
						db: Object.freeze({ get: tx.get, all: tx.all }),
						account: (accountId: string): AccountRecord | undefined => {
							const found: AccountRecord | undefined = apply(accountGet, this.#accounts, [
								tx,
								ownerUserId,
								accountId,
							]);
							return found?.account.status === "disconnecting" ? undefined : found;
						},
						item: (outboxId: string): Loaded | undefined => {
							const loaded = this.#authenticatedLoad(tx, outboxId);
							if (!loaded) return undefined;
							oldest = Math.min(oldest, loaded.version);
							const { state, userId, snapshot } = loaded.record;
							return (state === "APPROVED" || state === "SCHEDULED") &&
								userId === ownerUserId &&
								snapshot.hub === this.#identity.hid &&
								snapshot.epoch === epoch
								? loaded
								: undefined;
						},
					}),
				);
				if (checkLog && Number.isFinite(oldest)) auditVerifySegment.call(this.#audit, tx, oldest);
				return result;
			}) as T;
		} catch (error) {
			throw error instanceof ProposalError ? error : new ProposalError();
		}
	}
	scheduledCount(db: SqlReader, accountId: string, excludeOutboxId: string): number {
		return this.#reading(db, () => {
			const tx = this.#reader(db),
				rows = tx.all<{ id: string }>(
					"SELECT id FROM main.outbox WHERE account_id=? AND id<>? AND schedule_kind='at' AND state NOT IN ('SENT','FAILED','NEEDS_REAPPROVAL','CANCELLED','REJECTED','SUPERSEDED','EXPIRED') LIMIT 101",
					[id(accountId), id(excludeOutboxId)],
				);
			for (const row of rows) {
				const item = this.#load(tx, row.id)?.record;
				if (!item || terminal.has(item.state) || item.snapshot.schedule.kind !== "at") refused();
			}
			return rows.length;
		});
	}
	/** Ends an item that may no longer go out, with its unused approvals and its draft lock. */
	#end(
		scope: WorkScope,
		loaded: Loaded,
		action: "outbox.superseded" | "outbox.missed" | "outbox.cancelled" | "outbox.voided",
		reason: StateReason,
		now: number,
		by: "hub" | "cli" = "hub",
	): Loaded {
		const tx = workSql.call(this.#database, scope),
			item = loaded.record,
			{ state } = moves[action],
			at = Math.max(now, item.updatedAt);
		this.#endApprovals(tx, item.id, at, reason);
		// The claim has used up the lock of a waiting retry, so the draft returns as after a failed send.
		if (item.state === "RETRY_WAIT")
			revision.settleConsumedInTransaction.call(this.#revisions, tx, {
				...consumedLock(item),
				outcome: "returned",
			});
		else freeze.releaseInTransaction.call(this.#freeze, tx, item.binding, item.id);
		return this.#save(
			scope,
			{
				...item,
				state,
				stateReason: state === "NEEDS_REAPPROVAL" ? reason : null,
				updatedAt: at,
			},
			action,
			false,
			loaded,
			by,
		);
	}
	/**
	 * Stops one open item because of something else that the caller's write commits: with a reason, or
	 * for good without one. A damaged item stays as it is and doesn't hold that write up, since no
	 * approval or claim accepts it either.
	 */
	withdrawItem(
		tx: SqlTransaction,
		scope: WorkScope,
		outboxId: string,
		reason: StateReason | null,
	): NativeOutboxWithdrawal {
		return this.#mutate(scope, (actualTx) => {
			if (actualTx !== tx) refused();
			const open: readonly OutboxState[] = moves["outbox.cancelled"].from;
			let loaded: Loaded;
			try {
				loaded = this.#authenticatedLoad(tx, outboxId) ?? refused();
				if (!open.includes(loaded.record.state)) return "kept";
				this.#assertEndable(tx, loaded.record);
			} catch {
				return "damaged";
			}
			// No void reason says that the account may not send. Its approvals end by the hub's own policy.
			if (reason === null) this.#end(scope, loaded, "outbox.cancelled", "policy", this.#now());
			else this.#end(scope, loaded, "outbox.voided", reason, this.#now());
			return "withdrawn";
		});
	}
	/**
	 * Ends every item that an account still has waiting when it is disconnected, for good. A damaged
	 * item doesn't hold that up, since nothing is sent from the account any more. Only its id and its
	 * state count then, and the log names it as damaged.
	 */
	endForDisconnect(
		tx: SqlTransaction,
		scope: WorkScope,
		accountId: string,
	): NativeOutboxDisconnectCounts {
		return this.#mutate(scope, (actualTx) => {
			if (actualTx !== tx) refused();
			const { ownerUserId } = registry.state.call(this.#registry, tx),
				stored: AccountRecord | undefined = apply(accountGet, this.#accounts, [
					tx,
					ownerUserId ?? refused(),
					id(accountId),
				]),
				account = stored?.account;
			if (account?.status !== "disconnecting" || tx.get(UNKNOWN_STATE, [accountId])) refused();
			const waiting = tx
				.all<{ id: string | null }>(WAITING_ITEMS, [accountId])
				.map((row) => id(row.id));
			if (waiting.length === 0) return Object.freeze({ cancelled: 0, unknown: 0, damaged: 0 });
			// Once a send of it began, only a damaged item can still be waiting.
			const sent = new Set(
					tx
						.all<{ id: string; action: string }>(LAST_SENDS, [JSON.stringify(waiting)])
						.filter(({ action }) => !nothingSent.has(action))
						.map((row) => row.id),
				),
				stays = (outboxId: string): boolean =>
					original.withdrawItem.call(this, tx, scope, outboxId, null) !== "withdrawn",
				// Asked twice, because a read that failed only once looks like damage.
				damaged = waiting
					.filter((outboxId) => !sent.has(outboxId) && stays(outboxId))
					.filter(stays);
			for (const outboxId of damaged) this.#endDamaged(tx, scope, account, outboxId, false);
			// A draft has one item at most that is live or may have been sent, so these follow the others.
			for (const outboxId of sent) this.#endDamaged(tx, scope, account, outboxId, true);
			return Object.freeze({
				cancelled: waiting.length - sent.size,
				unknown: sent.size,
				damaged: damaged.length + sent.size,
			});
		});
	}
	#endDamaged(
		tx: SqlTransaction,
		scope: WorkScope,
		account: Account,
		outboxId: string,
		sent: boolean,
	): void {
		const at = this.#now(),
			log = (action: "outbox.damaged" | "outbox.unknown" | "outbox.cancelled") =>
				revision.auditOutboxInTransaction.call(this.#revisions, tx, action, outboxId);
		let intact = true,
			loaded: Loaded | undefined;
		try {
			this.#assertApprovalsIntact(tx, outboxId);
		} catch {
			// Damaged approvals stay as they are, since nothing accepts them.
			intact = false;
		}
		if (intact) this.#endApprovals(tx, outboxId, at, "policy");
		log("outbox.damaged");
		try {
			loaded = sent ? undefined : this.#authenticatedLoad(tx, outboxId);
		} catch {
			/* The row says nothing that could be kept. */
		}
		if (loaded) {
			// Only the approvals or the draft are damaged. The draft stays locked and goes with its account.
			const { record: item } = loaded,
				updatedAt = Math.max(at, item.updatedAt);
			this.#save(
				scope,
				{ ...item, state: "CANCELLED", stateReason: null, updatedAt },
				"outbox.cancelled",
				false,
				loaded,
			);
			return;
		}
		// This entry also outdates every earlier copy of the row, for good.
		log(sent ? "outbox.unknown" : "outbox.cancelled");
		if (
			tx.run(`UPDATE main.outbox SET state=? WHERE id=? AND account_id=? AND ${WAITING}`, [
				sent ? "UNKNOWN" : "CANCELLED",
				outboxId,
				account.id,
			]).changes !== 1
		)
			refused();
		appendEvent.call(this.#events, scope, {
			userId: account.userId,
			accountId: account.id,
			dataClass: account.channel === "email" ? "gmail.content" : "slack.content",
			kind: "outbox.changed",
			ids: [outboxId],
		});
	}
	/** Reads all that `#end` relies on before anything changes, because a write can't be undone in part. */
	#assertEndable(tx: SqlTransaction, item: NativeProposalRecord): void {
		const { draft, lockId } = revision.currentInTransaction.call(this.#revisions, tx, item.binding);
		if (draft.state !== "open" || lockId !== item.lockId) refused();
		this.#assertApprovalsIntact(tx, item.id);
		if (item.state === "RETRY_WAIT")
			revision.assertConsumedInTransaction.call(this.#revisions, tx, consumedLock(item));
		else freeze.proofInTransaction.call(this.#freeze, tx, item.binding, item.id);
	}
	/** Stops one open item in the caller's write. One that is under way or finished stays as it is. */
	voidItem(tx: SqlTransaction, scope: WorkScope, outboxId: string, reason: StateReason): boolean {
		return this.#mutate(scope, (actualTx) => {
			if (actualTx !== tx) refused();
			const loaded = this.#load(tx, outboxId) ?? refused(),
				open: readonly OutboxState[] = moves["outbox.voided"].from;
			if (!open.includes(loaded.record.state)) return false;
			this.#end(scope, loaded, "outbox.voided", reason, this.#now());
			return true;
		});
	}
	/**
	 * Whether the item's own row, unused approvals or draft are damaged. Nothing can stop such an item
	 * then, but nothing can send it either: a claim and an approval check the same data.
	 */
	isDamaged(tx: SqlTransaction, scope: WorkScope, outboxId: string): boolean {
		return this.#mutate(scope, (actualTx) => {
			if (actualTx !== tx) refused();
			const known = id(outboxId);
			try {
				const { record: item } = this.#authenticatedLoad(tx, known) ?? refused();
				this.#assertApprovalsIntact(tx, item.id);
				// The claim has used up the lock of a waiting retry.
				if (item.state !== "RETRY_WAIT")
					freeze.proofInTransaction.call(this.#freeze, tx, item.binding, item.id);
				else if (
					revision.currentInTransaction.call(this.#revisions, tx, item.binding).lockId !==
					item.lockId
				)
					refused();
				return false;
			} catch {
				return true;
			}
		});
	}
	#supersede(scope: WorkScope, draftId: string): void {
		const tx = workSql.call(this.#database, scope),
			rows = tx.all<{ id: string }>(
				"SELECT id FROM main.outbox WHERE draft_id=? AND state='PENDING_APPROVAL' LIMIT 101",
				[draftId],
			);
		if (rows.length > 100) refused();
		for (const row of rows) {
			const old = this.#load(tx, row.id) ?? refused();
			// No void reason says "replaced". One open proposal for each draft is the hub's own policy.
			this.#end(scope, old, "outbox.superseded", "policy", this.#now());
		}
	}
	#account(
		tx: SqlTransaction,
		ownerUserId: string,
		bound: DraftBinding,
		snapshot: CurrentSendSnapshotV1,
	): AccountRecord {
		const record: AccountRecord | undefined = apply(accountGet, this.#accounts, [
			tx,
			ownerUserId,
			bound.accountId,
		]);
		const account = record?.account;
		if (
			!record ||
			!account ||
			account.id !== bound.accountId ||
			account.userId !== ownerUserId ||
			account.mode !== "full" ||
			account.status !== "active" ||
			account.channel !== bound.channel ||
			snapshot.kind !== bound.channel ||
			snapshot.account !== account.id
		)
			refused("POLICY_DENIED");
		if (
			snapshot.kind === "email" &&
			(account.channel !== "email" || account.address !== snapshot.email.from)
		)
			refused("POLICY_DENIED");
		return record;
	}
	/** Whether an item asks for at least the approvals that the hub's settings ask for today. */
	#meetsRule(item: Pick<NativeProposalRecord, "requiredApprovals" | "requiredUsers">): boolean {
		return (
			item.requiredApprovals >= this.#settings.requiredApprovals &&
			this.#settings.requiredUsers.every((user) => item.requiredUsers.includes(user))
		);
	}
	/** Refuses unless every approval still counts today. Returns whether they are enough. */
	#approved(
		tx: SqlTransaction,
		item: NativeProposalRecord,
		stored: readonly StoredSendApproval[],
		at: number,
	): boolean {
		const voters = new Set<string>();
		if (stored.length < 1 || stored.length > 16) refused();
		for (const accepted of stored) {
			const grant = authorizer.requireDevice.call(
					this.#authorizer,
					tx,
					accepted.deviceId,
					"approve",
				),
				window = sendWindow(item.snapshot, accepted.iat);
			if (
				grant.userId !== accepted.userId ||
				grant.ownerUserId !== item.userId ||
				grant.epoch !== item.snapshot.epoch ||
				voters.has(grant.userId) ||
				accepted.approvedAt > at ||
				accepted.iat > accepted.approvedAt ||
				accepted.deliverBy !== window.deliverBy ||
				accepted.notBefore !== (window.notBefore ?? null)
			)
				refused();
			authorizer.assertCurrentGrant.call(this.#authorizer, tx, grant);
			voters.add(grant.userId);
		}
		return tallyApprovals(
			{
				userId: item.userId,
				requiredApprovals: item.requiredApprovals,
				requiredUsers: item.requiredUsers,
			},
			[...voters],
		);
	}
	/** Refuses unless the native facts still say what the snapshot says. Returns today's watermark. */
	#nativeData(
		tx: SqlTransaction,
		ownerUserId: string,
		bound: DraftBinding,
		current: NativeRevision,
		snapshot: CurrentSendSnapshotV1,
		dataClass: string,
		proposed: boolean,
	): number | null {
		this.#account(tx, ownerUserId, bound, snapshot);
		const rawFacts = this.#providers.facts(tx, bound, current);
		if (rawFacts === undefined) refused("NATIVE_FACTS_UNAVAILABLE");
		const { inboundWatermark, ...facts } = fields(
			captureDraftData(rawFacts),
			["accountId", "conversationId", "dataClass", "footer", "inboundWatermark", "kind"],
			["email", "chat"],
		);
		// Since the proposal, the owner may have written to the thread again. The send stays the same.
		const references = (email: ThreadFacts): readonly string[] =>
			proposed ? answeredReferences(email) : email.references;
		const { email } = facts as Pick<NativeProposalFacts, "email">;
		const actual =
			email === undefined
				? facts
				: { ...facts, email: { ...email, references: references(email) } };
		// Since the proposal, people may have left the channel, but nobody may have joined it.
		const members = (count: number): number =>
			proposed
				? Math.min(count, integer((facts.chat as NativeProposalFacts["chat"])?.memberCount))
				: count;
		const expected =
			snapshot.kind === "email"
				? {
						accountId: bound.accountId,
						conversationId: bound.conversationId,
						dataClass,
						footer: snapshot.body.footer,
						kind: "email",
						email: {
							from: snapshot.email.from,
							...(snapshot.email.threadId === undefined
								? {}
								: { threadId: snapshot.email.threadId }),
							...(snapshot.email.inReplyTo === undefined
								? {}
								: { inReplyTo: snapshot.email.inReplyTo }),
							references: references(snapshot.email),
						},
					}
				: {
						accountId: bound.accountId,
						conversationId: bound.conversationId,
						dataClass,
						footer: snapshot.body.footer,
						kind: "chat",
						chat: { ...snapshot.chat, memberCount: members(snapshot.chat.memberCount) },
					};
		if (canonicalize(actual) !== canonicalize(expected)) refused("POLICY_DENIED");
		this.#account(tx, ownerUserId, bound, snapshot);
		const recomputed = this.#providers.flags(tx, bound, current, snapshot);
		if (recomputed === undefined) refused("NATIVE_FLAGS_UNAVAILABLE");
		if (flagsHash(Flags.parse(captureDraftData(recomputed))) !== current.flagsHash)
			refused("NATIVE_FLAGS_CHANGED");
		this.#account(tx, ownerUserId, bound, snapshot);
		return inboundWatermark === null ? null : integer(inboundWatermark);
	}
	propose(peer: NativeDevicePeer, input: NativeProposalInput): SendTargetRecord {
		return this.write((_tx, scope) => this.proposeInTransaction(scope, peer, input));
	}
	proposeInTransaction(
		scope: WorkScope,
		peer: NativeDevicePeer,
		input: NativeProposalInput,
	): SendTargetRecord {
		return this.#mutate(scope, (tx) => {
			const captured = captureDraftData(input),
				raw = fields(captured, [
					"binding",
					"expectedRev",
					"snapshot",
					"dataClass",
					"requiredApprovals",
					"requiredUsers",
					"undoWindowMs",
					"expiresAt",
				]);
			if (
				String(raw.dataClass).startsWith("sms.") ||
				(raw.snapshot as { kind?: unknown })?.kind === "sms"
			)
				refused("SMS_UNAVAILABLE");
			const grant = authorizer.requirePeerDevice.call(this.#authorizer, tx, peer, "draft"),
				bound = captureDraftBinding(raw.binding as DraftBinding),
				snapshot = CurrentSendSnapshotV1.parse(raw.snapshot),
				current = revision.currentInTransaction.call(this.#revisions, tx, bound),
				at = this.#now(),
				requiredUsers = distinctIds(raw.requiredUsers),
				expectedRev = integer(raw.expectedRev, 1),
				dataClass = DataClass.parse(raw.dataClass),
				undo = integer(raw.undoWindowMs, 0, 30_000);
			if (
				snapshot.hub !== this.#identity.hid ||
				snapshot.epoch !== grant.epoch ||
				current.draft.rev !== expectedRev ||
				!requiredUsers.includes(grant.ownerUserId) ||
				at < current.draft.updatedAt ||
				this.#load(tx, snapshot.outbox) ||
				auditLookup
					.call(this.#audit, tx, snapshot.outbox)
					.get(
						"SELECT 1 FROM main.audit_events WHERE action='outbox.proposed' AND refs=? LIMIT 1",
						[canonicalize({ outbox: snapshot.outbox })],
					)
			)
				refused();
			if (this.draftLocked(tx, bound.draftId)) refused("DRAFT_LOCKED");
			const inboundWatermark = this.#nativeData(
				tx,
				grant.ownerUserId,
				bound,
				current,
				snapshot,
				dataClass,
				false,
			);
			const latestGrant = authorizer.requirePeerDevice.call(this.#authorizer, tx, peer, "draft");
			if (
				latestGrant.userId !== grant.userId ||
				latestGrant.ownerUserId !== grant.ownerUserId ||
				latestGrant.epoch !== grant.epoch
			)
				refused();
			authorizer.assertCurrentGrant.call(this.#authorizer, tx, latestGrant);
			if (
				undo < this.#settings.undoWindowMs ||
				!this.#meetsRule({
					requiredApprovals: integer(raw.requiredApprovals, 1, 16),
					requiredUsers,
				})
			)
				refused("POLICY_DENIED");
			const expiresAt = Math.min(
				integer(raw.expiresAt),
				integer(at + this.#settings.proposalTtlMs),
				snapshot.schedule.kind === "at"
					? snapshot.schedule.notBefore - undo
					: Number.MAX_SAFE_INTEGER,
			);
			if (expiresAt <= at) refused();
			if (snapshot.schedule.kind === "at") {
				if (
					snapshot.schedule.notBefore % 60_000 !== 0 ||
					snapshot.schedule.notBefore < at + Math.max(60_000, undo) ||
					snapshot.schedule.notBefore > at + 30 * 24 * 60 * 60_000
				)
					refused();
				try {
					if (
						renderLocalWallTime(snapshot.schedule.notBefore, snapshot.schedule.zone) !==
						snapshot.schedule.localWallTime
					)
						refused("LOCAL_TIME_MISMATCH");
				} catch (error) {
					if (error instanceof ProposalError) throw error;
					refused("SCHEDULING_UNAVAILABLE");
				}
			}
			this.#supersede(scope, bound.draftId);
			if (
				snapshot.schedule.kind === "at" &&
				this.scheduledCount(tx, bound.accountId, snapshot.outbox) >= 100
			)
				refused("SCHEDULE_LIMIT");
			freeze.freezeInTransaction.call(this.#freeze, tx, bound, expectedRev, snapshot);
			const locked = revision.currentInTransaction.call(this.#revisions, tx, bound);
			if (locked.lockId === null) refused();
			const saved = this.#save(
				scope,
				{
					id: snapshot.outbox,
					userId: grant.ownerUserId,
					accountId: bound.accountId,
					draftId: bound.draftId,
					dataClass,
					snapshot,
					contentHash: contentHash(snapshot),
					flags: current.revision.flags,
					flagsHash: current.flagsHash,
					requiredApprovals: integer(raw.requiredApprovals, 1, 16),
					requiredUsers,
					undoWindowMs: undo,
					expiresAt,
					state: "PENDING_APPROVAL",
					stateReason: null,
					binding: bound,
					rev: locked.revision.rev,
					revisionContentHash: locked.revision.contentSha256,
					lockId: locked.lockId,
					notBefore: null,
					deliverBy: null,
					inboundWatermark,
					createdAt: at,
					updatedAt: at,
				},
				"outbox.proposed",
				true,
			);
			this.#account(tx, grant.ownerUserId, bound, snapshot);
			return projection(saved.record, saved.version);
		});
	}
	/** The postponed agent entry has no mutation or native target issuance. */
	proposeAgent(): never {
		return refused("AGENT_PROPOSAL_UNAVAILABLE");
	}
	appendRevision(peer: NativeDevicePeer, input: DraftAppend): NativeRevision {
		return this.write((_tx, scope) => this.appendRevisionInTransaction(scope, peer, input));
	}
	appendRevisionInTransaction(
		scope: WorkScope,
		peer: NativeDevicePeer,
		input: DraftAppend,
	): NativeRevision {
		return this.#mutate(scope, (tx) => {
			const captured = captureDraftData(input) as DraftAppend,
				grant = authorizer.requirePeerDevice.call(this.#authorizer, tx, peer, "draft"),
				bound = captureDraftBinding({
					draftId: captured.draftId,
					accountId: captured.accountId,
					conversationId: captured.conversationId,
					channel: captured.channel,
				});
			authorizer.assertCurrentGrant.call(this.#authorizer, tx, grant);
			if (this.draftLocked(tx, bound.draftId)) refused("DRAFT_LOCKED");
			this.#supersede(scope, bound.draftId);
			const saved = revision.appendInTransaction.call(this.#revisions, tx, {
				...captured,
				author: { kind: "owner", id: grant.userId },
			});
			appendEvent.call(this.#events, scope, {
				userId: grant.ownerUserId,
				accountId: bound.accountId,
				dataClass: bound.channel === "email" ? "gmail.content" : "slack.content",
				kind: "drafts.changed",
				ids: [bound.draftId],
			});
			return saved;
		});
	}
	apply(scope: WorkScope, proof: VerifiedSendApproval): SendApplyResult {
		return this.#mutate(scope, (tx) => {
			const { approval, stored } = consumeVerifiedSendApproval(proof, tx, scope, this),
				loaded = this.#load(tx, approval.outboxId) ?? refused(),
				item = loaded.record,
				at = this.#now(),
				authority = registry.state.call(this.#registry, tx);
			if (
				loaded.version !== approval.targetVersion ||
				item.state !== "PENDING_APPROVAL" ||
				approval.approvedAt >= item.expiresAt ||
				approval.approvedAt > at ||
				// An approval can't be older than what it approves.
				at < item.updatedAt ||
				approval.hub !== this.#identity.hid ||
				approval.epoch !== authority.epoch ||
				item.snapshot.hub !== approval.hub ||
				item.snapshot.epoch !== approval.epoch ||
				approval.contentHash !== item.contentHash ||
				approval.flagsHash !== item.flagsHash ||
				authority.ownerUserId !== item.userId ||
				!this.#meetsRule(item) ||
				this.draftLocked(tx, item.draftId)
			)
				refused();
			freeze.proofInTransaction.call(this.#freeze, tx, item.binding, item.id);
			const current = revision.currentInTransaction.call(this.#revisions, tx, item.binding);
			if (
				current.lockId !== item.lockId ||
				current.revision.rev !== item.rev ||
				current.flagsHash !== item.flagsHash ||
				current.revision.contentSha256 !== item.revisionContentHash
			)
				refused();
			this.#nativeData(tx, item.userId, item.binding, current, item.snapshot, item.dataClass, true);
			const freshAt = this.#now(),
				after = this.#load(tx, item.id),
				authorityAfter = registry.state.call(this.#registry, tx),
				currentAfter = revision.currentInTransaction.call(this.#revisions, tx, item.binding);
			if (
				freshAt < at ||
				freshAt >= item.expiresAt ||
				!after ||
				after.version !== loaded.version ||
				canonicalize(after.record) !== canonicalize(item) ||
				authorityAfter.ownerUserId !== item.userId ||
				authorityAfter.epoch !== approval.epoch ||
				currentAfter.lockId !== item.lockId ||
				currentAfter.revision.rev !== item.rev ||
				currentAfter.flagsHash !== item.flagsHash ||
				currentAfter.revision.contentSha256 !== item.revisionContentHash
			)
				refused();
			freeze.proofInTransaction.call(this.#freeze, tx, item.binding, item.id);
			const freshUndoEnd = integer(freshAt + item.undoWindowMs),
				enough = this.#approved(tx, item, stored, freshAt);
			if (
				!stored.some(
					(accepted) =>
						accepted.approvalId === approval.approvalId &&
						accepted.userId === approval.userId &&
						accepted.deviceId === approval.deviceId,
				) ||
				stored.some(
					(accepted) =>
						accepted.deliverBy < freshUndoEnd ||
						(accepted.notBefore !== null && accepted.notBefore < freshUndoEnd),
				)
			)
				refused();
			if (!enough) {
				this.#account(tx, item.userId, item.binding, item.snapshot);
				return "pending";
			}
			const window = intersectWindows(item.snapshot, stored, freshUndoEnd);
			if (
				item.snapshot.schedule.kind === "at" &&
				this.scheduledCount(tx, item.accountId, item.id) >= 100
			)
				refused("SCHEDULE_LIMIT");
			this.#save(
				scope,
				{
					...item,
					state: item.snapshot.schedule.kind === "at" ? "SCHEDULED" : "APPROVED",
					...window,
					sealedApprovals: {
						targetVersion: loaded.version,
						approvalIds: stored.map(({ approvalId }) => approvalId),
					},
					updatedAt: freshAt,
				},
				"outbox.approved",
			);
			this.#account(tx, item.userId, item.binding, item.snapshot);
			return item.snapshot.schedule.kind === "at" ? "scheduled" : "approved";
		});
	}
	cancel(peer: NativeDevicePeer, outboxId: string): NativeOutboxCancellation | undefined {
		return this.write((_tx, scope) => this.cancelInTransaction(scope, peer, outboxId));
	}
	/**
	 * A desktop or CLI device withdraws its owner's send, and none of its approvals counts any more.
	 * The draft's active lock decides between this and a claim: only one of them can end it, and the
	 * other one changes nothing.
	 */
	cancelInTransaction(
		scope: WorkScope,
		peer: NativeDevicePeer,
		outboxId: string,
	): NativeOutboxCancellation | undefined {
		return this.#mutate(scope, (tx) => {
			const grant = requireNativeOutboxCancelPermission(
					this.#store,
					this.#registry,
					this.#authorizer,
					this.#reader(tx),
					peer,
				),
				loaded = this.#load(tx, id(outboxId));
			if (!loaded || loaded.record.userId !== grant.ownerUserId) return undefined;
			return this.#withdraw(scope, loaded, "hub");
		});
	}
	/** Trusted hub surface, without a device or a PIN: the same withdrawal through the same lock. */
	cancelFromCli(outboxId: string): NativeOutboxCancellation | undefined {
		return original.write.call(this, (_tx: SqlTransaction, scope: WorkScope) =>
			this.#mutate(scope, (tx) => {
				const loaded = this.#load(tx, id(outboxId)),
					{ ownerUserId } = registry.state.call(this.#registry, tx);
				if (!loaded || loaded.record.userId !== ownerUserId) return undefined;
				return this.#withdraw(scope, loaded, "cli");
			}),
		) as NativeOutboxCancellation | undefined;
	}
	#withdraw(scope: WorkScope, loaded: Loaded, by: "hub" | "cli"): NativeOutboxCancellation {
		const open: readonly OutboxState[] = moves["outbox.cancelled"].from;
		if (!open.includes(loaded.record.state))
			return Object.freeze({ cancelled: false, record: loaded.record });
		// No void reason says "cancelled". Ending an item's approvals with it is the hub's own policy.
		const { record } = this.#end(scope, loaded, "outbox.cancelled", "policy", this.#now(), by);
		return Object.freeze({ cancelled: true, record });
	}
	/** Spends a due item's sealed approvals and its draft lock, and moves it on to SENDING. */
	claim(scope: WorkScope, claim: SendClaim, input: SendClaimInput): SendClaimFacts {
		return this.#mutate(scope, (tx) => {
			const loaded = this.#load(tx, input.outboxId) ?? refused(),
				item = loaded.record,
				{ sealedApprovals, notBefore, deliverBy } = item;
			if (
				loaded.version !== input.version ||
				(item.state !== "APPROVED" && item.state !== "SCHEDULED") ||
				!sealedApprovals ||
				notBefore === null ||
				deliverBy === null
			)
				refused();
			this.#assertCurrentItem(tx, loaded);
			if (!this.#meetsRule(item)) refused();
			const at = this.#now(),
				claimedAt = Math.max(at, item.updatedAt);
			if (at < notBefore || at > deliverBy) refused();
			spendSealedApprovals(
				claim,
				tx,
				scope,
				this,
				{
					...sealedApprovals,
					outboxId: item.id,
					accountId: item.accountId,
					dataClass: item.dataClass,
					contentHash: item.contentHash,
					flagsHash: item.flagsHash,
					epoch: item.snapshot.epoch,
				},
				claimedAt,
			);
			const frozen = freeze.consumeInTransaction.call(
				this.#freeze,
				tx,
				freeze.proofInTransaction.call(this.#freeze, tx, item.binding, item.id),
			);
			if (
				frozen.snapshotHash !== item.contentHash ||
				frozen.revisionContentHash !== item.revisionContentHash ||
				frozen.flagsHash !== item.flagsHash
			)
				refused();
			const saved = this.#save(
				scope,
				{ ...item, state: "SENDING", updatedAt: claimedAt },
				"outbox.claimed",
				false,
				loaded,
			);
			return claimFacts(saved.record, saved.version, input.accountGeneration);
		});
	}
	/**
	 * Checks a claim's item, approvals, account and draft against the stored state again. The draft
	 * lock's own row was checked when it was consumed. Here the draft only has to name it still.
	 */
	assertClaimed(
		scope: WorkScope,
		facts: SendClaimFacts,
		spent: readonly StoredSendApproval[],
	): void {
		this.#mutate(scope, (tx) => {
			const { record: item, version } = this.#load(tx, facts.item.id) ?? refused(),
				{ generation } = this.#account(tx, item.userId, item.binding, item.snapshot);
			if (canonicalize(claimFacts(item, version, generation)) !== canonicalize(facts)) refused();
			this.#frozenRevision(tx, item);
			if (
				!this.#approved(tx, item, spent, facts.claimedAt) ||
				spent.some(
					(accepted) =>
						facts.deliverBy > accepted.deliverBy ||
						facts.notBefore < (accepted.notBefore ?? accepted.approvedAt + item.undoWindowMs),
				)
			)
				refused();
		});
	}
	/** Ends a claimed item the way its own stored attempt ended. The caller only names the item. */
	settle(
		tx: SqlTransaction,
		scope: WorkScope,
		outboxId: string,
		afterRestart: boolean,
	): { readonly item: NativeProposalRecord; readonly changed: boolean } {
		return this.#mutate(scope, (actualTx) => {
			if (actualTx !== tx) refused();
			const loaded = this.#load(tx, outboxId) ?? refused(),
				item = loaded.record,
				attempt = readSendAttemptInTransaction(this.#store, tx, item),
				ending = sendEnding(attempt, item, afterRestart);
			if (!ending) {
				if (item.state !== "SENDING") refused();
				return { item, changed: false };
			}
			const {
				state,
				reasons: [stateReason],
			} = moves[ending.action];
			if (item.state === state && item.stateReason === stateReason) return { item, changed: false };
			if (ending.draft)
				revision.settleConsumedInTransaction.call(this.#revisions, tx, {
					...consumedLock(item),
					outcome: ending.draft,
				});
			else if (
				revision.currentInTransaction.call(this.#revisions, tx, item.binding).lockId !== item.lockId
			)
				refused();
			const saved = this.#save(
				scope,
				{ ...item, state, stateReason, updatedAt: Math.max(this.#now(), item.updatedAt) },
				ending.action,
				false,
				loaded,
			);
			return { item: saved.record, changed: true };
		});
	}
	/**
	 * Restriction only: ends the unsent items of an account that may no longer send, one batch in
	 * each call. The stored account decides how: a disconnecting or read-only one cancels them, a
	 * lost credential asks for a new approval. An item that is being sent stays as it is, and so does
	 * one that a send attempt may have delivered, whatever its own state says.
	 */
	withdrawAccount(
		tx: SqlTransaction,
		scope: WorkScope,
		accountId: string,
		afterId: string | null,
		limit: number,
	): NativeOutboxAccountWithdrawal {
		return this.#mutate(scope, (actualTx) => {
			if (actualTx !== tx) refused();
			const { ownerUserId } = registry.state.call(this.#registry, tx),
				stored: AccountRecord | undefined = apply(accountGet, this.#accounts, [
					tx,
					ownerUserId ?? refused(),
					id(accountId),
				]),
				action = (stored && withdrawalOf(stored.account)) ?? refused("POLICY_DENIED"),
				reason = action === "outbox.voided" ? "credential_lost" : "policy",
				ids = tx
					.all<{ id: string | null }>(WITHDRAWABLE, [
						accountId,
						afterId === null ? "" : id(afterId),
						limit,
					])
					.map((row) => id(row.id)),
				attempted = new Set(
					tx
						.all<{ id: string; action: string }>(LAST_ATTEMPTS, [JSON.stringify(ids)])
						.filter((attempt) => !unsent.has(attempt.action))
						.map((attempt) => attempt.id),
				),
				withdrawn = ids.filter((outboxId) => !attempted.has(outboxId));
			for (const outboxId of withdrawn) {
				const loaded = this.#load(tx, outboxId) ?? refused();
				this.#end(scope, loaded, action, reason, this.#now());
			}
			return Object.freeze({
				withdrawn: Object.freeze(withdrawn),
				afterId: ids.length === limit ? (ids.at(-1) ?? null) : null,
			});
		});
	}
	/** Restriction only: the original receiver supplies clock, authentication and transaction. */
	expireMissed(outboxId: string): boolean {
		return this.#sweep(outboxId, (tx, scope, loaded) => {
			const item = loaded.record;
			if (item.state !== "APPROVED" && item.state !== "SCHEDULED") return false;
			if (item.notBefore === null || item.deliverBy === null) refused();
			const at = this.#now();
			this.#reader(tx);
			if (at <= item.deliverBy) return false;
			this.#end(scope, loaded, "outbox.missed", "missed", at);
			return true;
		});
	}
	/** The same for a proposal that didn't get its approvals in time, on the path of a restore. */
	expirePending(outboxId: string): boolean {
		return this.#sweep(outboxId, (tx, _scope, loaded) => {
			const item = loaded.record;
			if (item.state !== "PENDING_APPROVAL") return false;
			const at = this.#now();
			this.#reader(tx);
			if (at < item.expiresAt) return false;
			this.#endApprovals(tx, item.id, at, "missed");
			this.#restoreOne(tx, loaded, at);
			return true;
		});
	}
	#sweep(
		outboxId: string,
		work: (tx: SqlTransaction, scope: WorkScope, loaded: Loaded) => boolean,
	): boolean {
		try {
			this.#active();
			return original.write.call(this, (tx: SqlTransaction, scope: WorkScope) =>
				this.#mutate(scope, (actualTx) => {
					if (actualTx !== tx) refused();
					const loaded = this.#load(tx, id(outboxId));
					return loaded !== undefined && work(tx, scope, loaded);
				}),
			) as boolean;
		} catch (error) {
			try {
				this.#abortCurrent();
			} catch {
				/* A foreign receiver grants no scope. */
			}
			throw error instanceof ProposalError ? error : new ProposalError();
		}
	}
	destroy(): void {
		this.#abortCurrent();
		this.#key?.fill(0);
		this.#key = undefined;
		owners.delete(this);
	}
}

// Capture this module's own original methods only after its class is initialized. Imported modules
// call these narrow functions later; no cyclic module reads another class during initialization.
const original = Object.freeze({
	assertActive: NativeOutboxProposals.prototype.assertActive,
	write: NativeOutboxProposals.prototype.write,
	join: NativeOutboxProposals.prototype.join,
	item: NativeOutboxProposals.prototype.item,
	apply: NativeOutboxProposals.prototype.apply,
	claim: NativeOutboxProposals.prototype.claim,
	assertClaimed: NativeOutboxProposals.prototype.assertClaimed,
	withdrawItem: NativeOutboxProposals.prototype.withdrawItem,
	endForDisconnect: NativeOutboxProposals.prototype.endForDisconnect,
	voidItem: NativeOutboxProposals.prototype.voidItem,
	isDamaged: NativeOutboxProposals.prototype.isDamaged,
	settle: NativeOutboxProposals.prototype.settle,
	withdrawAccount: NativeOutboxProposals.prototype.withdrawAccount,
	expireMissed: NativeOutboxProposals.prototype.expireMissed,
	expirePending: NativeOutboxProposals.prototype.expirePending,
	cancelFromCli: NativeOutboxProposals.prototype.cancelFromCli,
	resetForRestoreInTransaction: NativeOutboxProposals.prototype.resetForRestoreInTransaction,
	expirePendingForRestoreInTransaction:
		NativeOutboxProposals.prototype.expirePendingForRestoreInTransaction,
	returnRevokedInTransaction: NativeOutboxProposals.prototype.returnRevokedInTransaction,
	draftLocked: NativeOutboxProposals.prototype.draftLocked,
	view: NativeOutboxProposals.prototype.view,
	scheduledCount: NativeOutboxProposals.prototype.scheduledCount,
	assertScope: NativeOutboxProposals.prototype.assertScope,
	abortScope: NativeOutboxProposals.prototype.abortScope,
	abortTransaction: NativeOutboxProposals.prototype.abortTransaction,
	destroy: NativeOutboxProposals.prototype.destroy,
});
export function assertNativeOutboxTarget(
	target: unknown,
	store: HubStore,
): asserts target is NativeOutboxProposals {
	if (!target || typeof target !== "object" || owners.get(target) !== store) refused();
	original.assertActive.call(target as NativeOutboxProposals);
}
function actual(target: unknown): NativeOutboxProposals {
	if (!target || typeof target !== "object") refused();
	const store = owners.get(target);
	if (!store) refused();
	assertNativeOutboxTarget(target, store);
	return target;
}
export function writeNativeOutboxTarget<T>(
	target: unknown,
	work: (tx: SqlTransaction, scope: WorkScope) => T,
): T {
	return original.write.call(actual(target), work) as T;
}
/** For a write that the target can't open itself, because store writes don't nest. */
export function joinNativeOutboxTarget<T>(
	target: unknown,
	tx: SqlTransaction,
	work: (tx: SqlTransaction, scope: WorkScope) => T,
): T {
	return original.join.call(actual(target), tx, work) as T;
}
export function readNativeOutboxTarget(
	target: unknown,
	db: SqlReader,
	outboxId: string,
): SendTargetRecord | undefined {
	try {
		return original.item.call(actual(target), db, outboxId);
	} catch (error) {
		try {
			original.abortTransaction.call(target as NativeOutboxProposals, db);
		} catch {
			/* No foreign scope authority. */
		}
		throw error;
	}
}
export function applyNativeOutboxTarget(
	target: unknown,
	scope: WorkScope,
	proof: VerifiedSendApproval,
): SendApplyResult {
	try {
		return original.apply.call(actual(target), scope, proof);
	} catch (error) {
		try {
			original.abortScope.call(target as NativeOutboxProposals, scope);
		} catch {
			/* No foreign scope authority. */
		}
		throw error;
	}
}
/** Only an open claim of the target's own verifier can spend approvals; the input is data. */
export function claimNativeOutboxTarget(
	target: unknown,
	scope: WorkScope,
	claim: SendClaim,
	input: SendClaimInput,
): SendClaimFacts {
	return original.claim.call(actual(target), scope, claim, input);
}
export function assertNativeOutboxClaimed(
	target: unknown,
	scope: WorkScope,
	facts: SendClaimFacts,
	spent: readonly StoredSendApproval[],
): void {
	original.assertClaimed.call(actual(target), scope, facts, spent);
}
/** For a cause outside the outbox, whose write a damaged item must not stop. */
export function withdrawNativeOutboxTarget(
	target: unknown,
	tx: SqlTransaction,
	scope: WorkScope,
	outboxId: string,
	reason: NativeOutboxVoidReason | null,
): NativeOutboxWithdrawal {
	return original.withdrawItem.call(actual(target), tx, scope, outboxId, reason);
}
/**
 * Ends all that an account still has waiting, in the write that disconnects it. The account's stored
 * status has to say so already. A refusal undoes all of that write.
 */
export function endNativeOutboxForDisconnectInTransaction(
	target: unknown,
	tx: SqlTransaction,
	accountId: string,
): NativeOutboxDisconnectCounts {
	const receiver = actual(target);
	return original.join.call(receiver, tx, (joined: SqlTransaction, scope: WorkScope) =>
		original.endForDisconnect.call(receiver, joined, scope, accountId),
	) as NativeOutboxDisconnectCounts;
}
/** Tightens one item in the caller's write; the target accepts only the void reasons. */
export function voidNativeOutboxTarget(
	target: unknown,
	tx: SqlTransaction,
	scope: WorkScope,
	outboxId: string,
	reason: StateReason,
): boolean {
	return original.voidItem.call(actual(target), tx, scope, outboxId, reason);
}
/** Tells an item that can't be stopped because of its own damaged data from a hub that can't write. */
export function isNativeOutboxItemDamaged(
	target: unknown,
	tx: SqlTransaction,
	scope: WorkScope,
	outboxId: string,
): boolean {
	return original.isDamaged.call(actual(target), tx, scope, outboxId);
}
/** The identifier conveys no outcome: the target reads the attempt itself. */
export function settleNativeOutboxTarget(
	target: unknown,
	tx: SqlTransaction,
	scope: WorkScope,
	outboxId: string,
	afterRestart: boolean,
): { readonly item: NativeProposalRecord; readonly changed: boolean } {
	return original.settle.call(actual(target), tx, scope, outboxId, afterRestart);
}
/** Tightens one native target; the identifier conveys no approval or clock authority. */
export function expireNativeOutboxMissed(target: unknown, outboxId: string): boolean {
	return original.expireMissed.call(actual(target), outboxId);
}
/** The same for a proposal that is still waiting when its time to be approved ends. */
export function expireNativeOutboxPending(target: unknown, outboxId: string): boolean {
	return original.expirePending.call(actual(target), outboxId);
}
/** Withdraws one send for the person at the hub's computer; it names no device and proves none. */
export function cancelNativeOutboxFromCli(
	target: unknown,
	outboxId: string,
): NativeOutboxCancellation | undefined {
	return original.cancelFromCli.call(actual(target), outboxId);
}
/**
 * Restriction only, in a write that another module of this store opened. The account's stored state
 * decides the outcome and whether it is allowed. A refusal undoes all of that write. One damaged item
 * refuses its whole page: then ask for a `single` item in each write, so that it can't protect others.
 */
export function withdrawNativeOutboxAccountInTransaction(
	target: unknown,
	tx: SqlTransaction,
	accountId: string,
	afterId: string | null = null,
	single = false,
): NativeOutboxAccountWithdrawal {
	const receiver = actual(target),
		limit = single ? 1 : WITHDRAW_BATCH;
	return original.join.call(receiver, tx, (joined: SqlTransaction, scope: WorkScope) =>
		original.withdrawAccount.call(receiver, joined, scope, accountId, afterId, limit),
	) as NativeOutboxAccountWithdrawal;
}
/** Fixed restore reduction only; this entry creates no scope, transaction or approval authority. */
export function resetNativeOutboxProposalsForRestoreInTransaction(
	target: unknown,
	tx: SqlTransaction,
): number {
	return apply(original.resetForRestoreInTransaction, actual(target), [tx]);
}
/** Pending TTL reduction only; the fixed receiver supplies the genuine original transaction. */
export function expireNativeOutboxPendingForRestoreInTransaction(
	target: unknown,
	tx: SqlTransaction,
): number {
	return apply(original.expirePendingForRestoreInTransaction, actual(target), [tx]);
}
/** Returns the named items for a new approval after the device that approved them was revoked. */
export function returnRevokedNativeOutboxInTransaction(
	target: unknown,
	tx: SqlTransaction,
	ids: readonly string[],
	revokedAt: number,
): number {
	return apply(original.returnRevokedInTransaction, actual(target), [tx, ids, revokedAt]);
}
export function isNativeOutboxDraftLocked(
	target: unknown,
	db: SqlReader,
	draftId: string,
): boolean {
	try {
		return original.draftLocked.call(actual(target), db, draftId);
	} catch (error) {
		try {
			original.abortTransaction.call(target as NativeOutboxProposals, db);
		} catch {
			/* No foreign scope authority. */
		}
		throw error;
	}
}
export function viewNativeOutboxTarget<T>(
	target: unknown,
	work: (view: NativeOutboxView) => T,
	checkLog: boolean,
): T {
	return original.view.call(actual(target), work, checkLog) as T;
}
export function countNativeOutboxScheduled(
	target: unknown,
	db: SqlReader,
	accountId: string,
	excludeOutboxId: string,
): number {
	try {
		return original.scheduledCount.call(actual(target), db, accountId, excludeOutboxId);
	} catch (error) {
		try {
			original.abortTransaction.call(target as NativeOutboxProposals, db);
		} catch {
			/* No foreign scope authority. */
		}
		throw error;
	}
}
export function assertNativeOutboxScope(
	target: unknown,
	tx: SqlTransaction,
	scope: WorkScope,
): void {
	try {
		original.assertScope.call(actual(target), tx, scope);
	} catch (error) {
		try {
			original.abortScope.call(target as NativeOutboxProposals, scope);
		} catch {
			/* No foreign scope authority. */
		}
		throw error;
	}
}
export function abortNativeOutboxScope(target: unknown, scope: WorkScope): void {
	// The original method's native private-field access and WorkDatabase's owner map reject copies.
	original.abortScope.call(target as NativeOutboxProposals, scope);
}
export function destroyNativeOutboxProposals(receiver: NativeOutboxProposals): void {
	original.destroy.call(receiver);
}
