import { types } from "node:util";
import type { Account } from "@draftyak/protocol/entities/account";
import { checkHubRuntimeResponse } from "@draftyak/protocol/hub-runtime";
import { boundedText, Ulid } from "@draftyak/protocol/scalars";
import {
	checkScheduledItemSource,
	cutDestination,
	MAX_PENDING_APPROVAL_IDS,
	MAX_SCHEDULED_ITEMS,
	ScheduledItem,
	ScheduledSummary,
	scopeHash,
} from "@draftyak/protocol/scheduled-summary";
import { checkBodyText } from "@draftyak/protocol/snapshot";
import { NativeAccounts } from "../../accounts/records.ts";
import { Authorizer } from "../../authz/authorizer.ts";
import { AuthzError } from "../../authz/errors.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import { NativeReplySourceStore } from "../../drafts/reply-source.ts";
import { immutableDraftData, NativeDraftRevisions } from "../../drafts/revisions.ts";
import type { DraftServiceStores } from "../../drafts/service.ts";
import { EventLog } from "../../events/log.ts";
import type { DeviceGrant } from "../../identity/devices.ts";
import { WorkDatabase, type WorkScope } from "../../jobs/database.ts";
import { JobQueue } from "../../jobs/queue.ts";
import { systemClock } from "../../kernel/clock.ts";
import type { MasterKey } from "../../kernel/master-key.ts";
import {
	type NativeRuntimeState,
	nativeRuntimeStatusInTransaction,
} from "../../lifecycle/native-runtime-state.ts";
import { assertHubSessionAdmission, type HubSession } from "../../lifecycle/session.ts";
import {
	createNativeProposalProviders,
	type NativeProposalProviderSet,
} from "../../outbox/proposal-providers.ts";
import {
	destroyNativeOutboxProposals,
	NativeOutboxProposals,
	type NativeProposalProviders,
	type NativeProposalRecord,
} from "../../outbox/propose.ts";
import type { SendTargetRecord } from "../../outbox/verifier-types.ts";
import { HubStore, type SqlTransaction } from "../../store/store.ts";
import { NativeMetadataStore } from "../../sync/apply.ts";
import { NativeParsedStore } from "../../sync/parsed.ts";
import { NativeRawStore } from "../../sync/raw-store.ts";

export interface NativeOutboxFooterPolicy {
	readonly footer: string;
}

const footerText = boundedText(10_000);

/** Captures explicit native startup DATA, never a request or proposal's footer. */
export function captureNativeOutboxFooterPolicy(
	input: NativeOutboxFooterPolicy,
): NativeOutboxFooterPolicy {
	try {
		if (
			!input ||
			typeof input !== "object" ||
			types.isProxy(input) ||
			![Object.prototype, null].includes(Object.getPrototypeOf(input)) ||
			Reflect.ownKeys(input).length !== 1
		)
			throw new AuthzError("UNAVAILABLE");
		const slot = Object.getOwnPropertyDescriptor(input, "footer");
		if (!slot?.enumerable || !("value" in slot)) throw new AuthzError("UNAVAILABLE");
		const value: unknown = slot.value;
		if (typeof value !== "string" || value.length > 20_000 || !checkBodyText(value))
			throw new AuthzError("UNAVAILABLE");
		return Object.freeze({ footer: footerText.parse(value) });
	} catch {
		throw new AuthzError("UNAVAILABLE");
	}
}

export interface NativeOutboxReadContext {
	/** The authenticated saved record; it is not a current approval target. */
	get(peer: NativeDevicePeer, id: string): NativeProposalRecord | undefined;
	/** Rechecks the domain engine's current target requirements, including native facts. */
	item(peer: NativeDevicePeer, id: string): SendTargetRecord | undefined;
	/** Owner counts and bounded frozen destinations, joined to the original native runtime. */
	summary(peer: NativeDevicePeer): ScheduledSummary;
	/** Retires this child only. The original session still owns its master key. */
	close(): void;
}

const assertMasterKey = HubStore.prototype.assertMasterKey;
const requireRoute = Authorizer.prototype.requirePeerRoute;
const requireDevice = Authorizer.prototype.requirePeerDevice;
const assertGrant = Authorizer.prototype.assertCurrentGrant;
const destroyRevisions = NativeDraftRevisions.prototype.destroy;
const destroyReplies = NativeReplySourceStore.prototype.destroy;
const accountGet = NativeAccounts.prototype.getInTransaction;
const writeDrafts = WorkDatabase.prototype.write;
const draftsSql = WorkDatabase.prototype.sql;

/** Leaves out a retired account's sends: its row stays, with no name left to list them under. */
export const ACCOUNT_KEPT =
	"NOT EXISTS (SELECT 1 FROM main.accounts AS a WHERE a.id=o.account_id AND a.account_json IS NULL)";
const PENDING = `FROM main.outbox AS o
 WHERE o.user_id=? AND o.state='PENDING_APPROVAL' AND ${ACCOUNT_KEPT}`;
const SCHEDULED = `FROM main.outbox AS o
 WHERE o.user_id=? AND o.state='SCHEDULED' AND o.schedule_kind='at' AND ${ACCOUNT_KEPT}`;

/** What drafts are read, checked, flagged and started with. The stores end with their operation. */
export interface OutboxDraftStores extends DraftServiceStores {
	/** What the operation's proposals compare a send with; only with a footer policy. */
	readonly providers: NativeProposalProviders | undefined;
}
interface Operation {
	revisions?: NativeDraftRevisions;
	facts?: NativeProposalProviderSet;
	drafts?: OutboxDraftStores;
	proposals?: NativeOutboxProposals;
}

type OutboxWork<T> = (
	proposals: NativeOutboxProposals,
	tx: SqlTransaction,
	grant: DeviceGrant,
	scope: WorkScope,
	drafts: OutboxDraftStores,
) => T;
/** Whose scope the work gets: the proposals and the draft stores each refuse the other's. */
type Writer = "proposals" | "drafts";
type Operate = <T>(
	peer: NativeDevicePeer,
	capability: "approve" | "read" | "draft",
	work: OutboxWork<T>,
	footerPolicy?: NativeOutboxFooterPolicy,
	writer?: Writer,
) => T;
const operators = new WeakMap<object, Operate>();

/**
 * One admitted operation on a context's own session, for the hub's draft and outbox routes. It can
 * propose a send only with a footer policy, because no fact about a send is known without one.
 */
export function operateNativeOutbox<T>(
	context: NativeOutboxReadContext,
	peer: NativeDevicePeer,
	capability: "read" | "draft",
	work: OutboxWork<T>,
	footerPolicy?: NativeOutboxFooterPolicy,
): T {
	const operate = operators.get(context);
	if (operate === undefined) throw new AuthzError("UNAVAILABLE");
	return operate(peer, capability, work, footerPolicy);
}

/** As operateNativeOutbox, for a change that the draft stores make in their own scope. */
export function operateNativeDrafts<T>(
	context: NativeOutboxReadContext,
	peer: NativeDevicePeer,
	work: (scope: WorkScope, grant: DeviceGrant, drafts: OutboxDraftStores) => T,
): T {
	const operate = operators.get(context);
	if (operate === undefined) throw new AuthzError("UNAVAILABLE");
	return operate(
		peer,
		"draft",
		(_proposals, _tx, grant, scope, drafts) => work(scope, grant, drafts),
		undefined,
		"drafts",
	);
}

export interface OwnedOutboxRecord {
	readonly record: NativeProposalRecord;
	readonly account: Account;
}

/** Reads the owner's saved records, each authenticated by the domain and joined to its account. */
export function ownedOutboxReader(
	session: HubSession,
	proposals: NativeOutboxProposals,
	tx: SqlTransaction,
	grant: DeviceGrant,
): (rawId: string) => OwnedOutboxRecord {
	const { get } = NativeOutboxProposals.prototype;
	const database = new WorkDatabase(session.store);
	const accounts = new NativeAccounts(
		database,
		new EventLog(database, systemClock.wallMs),
		session.audit,
		systemClock.wallMs,
	);
	return (rawId) => {
		const record = get.call(proposals, tx, Ulid.parse(rawId));
		if (record === undefined || record.userId !== grant.ownerUserId)
			throw new AuthzError("UNAVAILABLE");
		const account = accountGet.call(accounts, tx, grant.ownerUserId, record.accountId)?.account;
		if (
			account === undefined ||
			account.id !== record.accountId ||
			account.userId !== grant.ownerUserId ||
			account.channel !== record.snapshot.kind
		)
			throw new AuthzError("UNAVAILABLE");
		return { record, account };
	};
}

/** A frozen scheduled send as lists show it: no body, subject, statement or credential. */
export function scheduledItemOf({ record, account }: OwnedOutboxRecord): ScheduledItem {
	const snapshot = record.snapshot;
	if (snapshot.schedule.kind !== "at") throw new AuthzError("UNAVAILABLE");
	const recipients =
		snapshot.kind === "email"
			? [...snapshot.email.to, ...snapshot.email.cc, ...snapshot.email.bcc]
			: [];
	const first = snapshot.kind === "email" ? recipients[0] : snapshot.chat.channelName;
	if (first === undefined) throw new AuthzError("UNAVAILABLE");
	const shown = cutDestination(first);
	const projected = ScheduledItem.parse({
		outboxId: record.id,
		accountId: record.accountId,
		alias: account.alias,
		destination: shown.destination,
		destinationTruncated: shown.destinationTruncated,
		moreRecipients: snapshot.kind === "email" ? recipients.length - 1 : 0,
		schedule: snapshot.schedule,
		deliverBy: snapshot.schedule.notBefore + snapshot.schedule.latenessSec * 1000,
	} satisfies ScheduledItem);
	if (!checkScheduledItemSource(projected, snapshot)) throw new AuthzError("UNAVAILABLE");
	return projected;
}

function draftStores(
	{ store, audit, devices }: HubSession,
	masterKey: MasterKey,
	revisions: NativeDraftRevisions,
	providers: NativeProposalProviders | undefined,
): OutboxDraftStores {
	const database = new WorkDatabase(store);
	const events = new EventLog(database, systemClock.wallMs);
	const accounts = new NativeAccounts(database, events, audit, systemClock.wallMs);
	const jobs = new JobQueue(database, events, systemClock);
	const metadata = new NativeMetadataStore(database, accounts, devices, jobs, events, systemClock);
	const raw = new NativeRawStore(database, accounts, devices, systemClock);
	const parsed = new NativeParsedStore(database, accounts, devices, jobs, metadata, raw);
	const replies = new NativeReplySourceStore(database, store, revisions, parsed, masterKey);
	return Object.freeze({
		database,
		devices,
		accounts,
		events,
		parsed,
		revisions,
		replies,
		providers,
	});
}

/** Same-session native composition. No SQL scope, device grant or derived key is exported. */
export function createNativeOutboxReadContext(
	session: HubSession,
	masterKey: MasterKey,
	runtime?: NativeRuntimeState,
): NativeOutboxReadContext {
	assertHubSessionAdmission(session);
	assertMasterKey.call(session.store, masterKey);
	// Not taken at load: the session imports this module, at times before propose.ts has run.
	const { write, get, item } = NativeOutboxProposals.prototype;
	const authorizer = new Authorizer(session.devices);
	const retained = new Set<Operation>();
	let closed = false;
	let active = false;

	function admitted(): void {
		if (closed) throw new AuthzError("UNAVAILABLE");
		assertHubSessionAdmission(session);
		assertMasterKey.call(session.store, masterKey);
	}

	function cleanup(operation: Operation): void {
		let failed = false;
		if (operation.proposals !== undefined) {
			try {
				destroyNativeOutboxProposals(operation.proposals);
				operation.proposals = undefined;
			} catch {
				failed = true;
			}
		}
		if (operation.drafts !== undefined) {
			destroyReplies.call(operation.drafts.replies);
			operation.drafts = undefined;
		}
		if (operation.facts !== undefined) {
			try {
				operation.facts.close();
				operation.facts = undefined;
			} catch {
				failed = true;
			}
		}
		if (operation.revisions !== undefined) {
			try {
				destroyRevisions.call(operation.revisions);
				operation.revisions = undefined;
			} catch {
				failed = true;
			}
		}
		if (!failed) retained.delete(operation);
		else throw new AuthzError("UNAVAILABLE");
	}

	function operate<T>(
		peer: NativeDevicePeer,
		capability: "approve" | "read" | "draft",
		work: OutboxWork<T>,
		footerPolicy?: NativeOutboxFooterPolicy,
		writer: Writer = "proposals",
	): T {
		admitted();
		if (active || retained.size !== 0) throw new AuthzError("UNAVAILABLE");
		active = true;
		const operation: Operation = {};
		retained.add(operation);
		try {
			operation.revisions = new NativeDraftRevisions(session.store, session.audit, masterKey);
			if (footerPolicy !== undefined)
				operation.facts = createNativeProposalProviders(session, masterKey, footerPolicy);
			const providers = operation.facts?.providers;
			operation.drafts = draftStores(session, masterKey, operation.revisions, providers);
			const drafts = operation.drafts;
			operation.proposals = new NativeOutboxProposals(
				session.store,
				session.audit,
				masterKey,
				operation.revisions,
				session.devices,
				authorizer,
				session.identity,
				systemClock,
				{},
				providers,
			);
			const proposals = operation.proposals;
			const inWrite = (run: (tx: SqlTransaction, scope: WorkScope) => T): T =>
				(writer === "proposals"
					? write.call(proposals, run)
					: writeDrafts.call(drafts.database, (scope) =>
							run(draftsSql.call(drafts.database, scope), scope),
						)) as T;
			let authorizationError: AuthzError | undefined;
			try {
				// The domain reader requires this receiver's real write scope. Its jobs_meta
				// guards execute UPDATEs, and the store advances its in-memory revision.
				return inWrite((tx, scope) => {
					try {
						admitted();
						if (capability === "approve") requireRoute.call(authorizer, tx, peer, "send-review");
						const grant = requireDevice.call(authorizer, tx, peer, capability);
						const result = work(proposals, tx, grant, scope, drafts);
						// A change moves the read stamp, so its last check needs a grant of its own.
						const last =
							capability === "draft" ? requireDevice.call(authorizer, tx, peer, capability) : grant;
						if (last.ownerUserId !== grant.ownerUserId) throw new AuthzError("UNAVAILABLE");
						assertGrant.call(authorizer, tx, last);
						admitted();
						return result;
					} catch (error) {
						if (error instanceof AuthzError) authorizationError = error;
						throw error;
					}
				});
			} catch (error) {
				// The domain writer rolls back and wraps foreign errors. Preserve the actual
				// authorization refusal only after that original write has unwound.
				throw authorizationError ?? error;
			}
		} finally {
			active = false;
			cleanup(operation);
		}
	}

	function read<T extends NativeProposalRecord | SendTargetRecord>(
		peer: NativeDevicePeer,
		id: string,
		load: (this: NativeOutboxProposals, tx: SqlTransaction, id: string) => T | undefined,
	): T | undefined {
		return operate(peer, "approve", (proposals, tx, grant) => {
			const result = load.call(proposals, tx, id);
			if (result !== undefined && result.userId !== grant.ownerUserId)
				throw new AuthzError("PRINCIPAL_REFUSED");
			return result;
		});
	}

	function summary(peer: NativeDevicePeer): ScheduledSummary {
		admitted();
		return operate(peer, "read", (proposals, tx, grant) => {
			if (runtime === undefined) throw new AuthzError("UNAVAILABLE");
			// This consuming call verifies that runtime and transaction share the original store.
			nativeRuntimeStatusInTransaction(runtime, tx);
			const pending = tx.get<{ n: number }>(`SELECT count(*) AS n ${PENDING}`, [grant.ownerUserId]);
			const scheduled = tx.get<{ n: number }>(`SELECT count(*) AS n ${SCHEDULED}`, [
				grant.ownerUserId,
			]);
			if (
				pending === undefined ||
				scheduled === undefined ||
				!Number.isSafeInteger(pending.n) ||
				pending.n < 0 ||
				!Number.isSafeInteger(scheduled.n) ||
				scheduled.n < 0
			)
				throw new AuthzError("UNAVAILABLE");
			const owned = ownedOutboxReader(session, proposals, tx, grant);
			function ownedRecord(rawId: string, state: "PENDING_APPROVAL" | "SCHEDULED") {
				const found = owned(rawId);
				if (found.record.state !== state) throw new AuthzError("UNAVAILABLE");
				return found;
			}
			// Selection returns ids only. The original domain reader authenticates every listed record.
			const pendingApprovalIds = tx
				.all<{ id: string }>(`SELECT o.id AS id ${PENDING} ORDER BY o.id LIMIT ?`, [
					grant.ownerUserId,
					MAX_PENDING_APPROVAL_IDS,
				])
				.map(({ id }) => ownedRecord(id, "PENDING_APPROVAL").record.id);
			const listed = tx
				.all<{ id: string }>(
					`SELECT o.id AS id ${SCHEDULED} ORDER BY json_extract(o.payload,'$.snapshot.schedule.notBefore'),o.id LIMIT ?`,
					[grant.ownerUserId, MAX_SCHEDULED_ITEMS],
				)
				.map(({ id }) => ownedRecord(id, "SCHEDULED"));
			const items = listed.map(scheduledItemOf);
			const scheduling = nativeRuntimeStatusInTransaction(runtime, tx);
			const result = ScheduledSummary.parse({
				scheduling,
				scopeHash: scopeHash({
					hub: session.identity.hid,
					owner: grant.ownerUserId,
					epoch: grant.epoch,
					scheduling,
					pendingApprovalCount: pending.n,
					pendingApprovalIds,
					scheduledCount: scheduled.n,
					items: listed.map(({ record }) => ({
						outboxId: record.id,
						contentHash: record.contentHash,
						flagsHash: record.flagsHash,
						state: record.state,
					})),
				}),
				pendingApprovalCount: pending.n,
				pendingApprovalIds,
				scheduledCount: scheduled.n,
				items,
			});
			if (!checkHubRuntimeResponse("scheduling-outbox", result))
				throw new AuthzError("UNAVAILABLE");
			return immutableDraftData(result) as ScheduledSummary;
		});
	}

	const context: NativeOutboxReadContext = Object.freeze({
		get(peer: NativeDevicePeer, id: string): NativeProposalRecord | undefined {
			return read(peer, id, get);
		},
		item(peer: NativeDevicePeer, id: string): SendTargetRecord | undefined {
			return read(peer, id, item);
		},
		summary,
		close(): void {
			closed = true;
			if (active) return;
			let failed = false;
			for (const operation of retained) {
				try {
					cleanup(operation);
				} catch {
					failed = true;
				}
			}
			if (failed) throw new AuthzError("UNAVAILABLE");
		},
	});
	operators.set(context, operate);
	return context;
}
