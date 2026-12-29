import { types } from "node:util";
import type { DataClass } from "@draftyak/protocol/data-class";
import {
	AdminAutoDraftEnableSubject,
	AdminRoutingLoosenSubject,
	OperationRequest,
	OperationReview,
} from "@draftyak/protocol/device-api";
import { jcsSha256 } from "@draftyak/protocol/hash";
import { Ulid } from "@draftyak/protocol/scalars";
import { STATEMENT_TTL_MS } from "@draftyak/protocol/statements";
import { NativeAccounts } from "../accounts/records.ts";
import { AuditChain } from "../audit/chain.ts";
import { Authorizer, assertAuthorizerStore } from "../authz/authorizer.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { EventLog } from "../events/log.ts";
import { NativeAdminError, refuseAdminOperation as refuse } from "../identity/admin-errors.ts";
import { adminAccountSubject } from "../identity/admin-operations.ts";
import { consumeAdminChallengeContext } from "../identity/challenges.ts";
import type { AdminAcceptContext } from "../identity/challenges-admin.ts";
import { type ClockSample, dataCopy, sample } from "../identity/challenges-support.ts";
import { type DeviceGrant, DeviceRegistry } from "../identity/devices.ts";
import type { HubIdentity } from "../identity/hub-key.ts";
import type { PinService } from "../identity/pin.ts";
import { WorkDatabase, type WorkScope } from "../jobs/database.ts";
import { type TimerClock, withDeadline } from "../kernel/clock.ts";
import { newId } from "../kernel/ids.ts";
import type { MasterKey } from "../kernel/master-key.ts";
import {
	assertStoreTransaction,
	HubStore,
	type SqlReader,
	type SqlTransaction,
} from "../store/store.ts";
import { classifyEndpoint } from "./classification.ts";
import { contentDestination, NativeProviderConsent, type PolicyTightening } from "./consent.ts";
import type { ProviderChoice } from "./consent-record.ts";
import {
	captureProviderInstance,
	type ProviderInstance,
	type ProviderInstances,
} from "./instances.ts";
import {
	captureProviderConsentTarget,
	PROVIDER_CONSENT_VERSION,
	type ProviderConsentAcknowledgement,
	type ProviderConsentTarget,
	type ProviderEndpointDestination,
} from "./provider-values.ts";

export const POLICY_OPERATION_TTL_MS: number = STATEMENT_TTL_MS;
const MAX_OPERATIONS = 256;
/** How long a name lookup may take, and how long its answer serves the request that asked. */
const LOOKUP_MS = 5_000;
const LOCATED_MS = 5_000;

export type PolicyKind = "policy.routing-loosen" | "policy.auto-draft-enable";
/** What each kind stores once the owner has signed it. */
const CHOICES: Readonly<Record<PolicyKind, ProviderChoice>> = Object.freeze({
	"policy.routing-loosen": "provider-consent",
	"policy.auto-draft-enable": "auto-draft",
});
export const POLICY_KINDS: readonly PolicyKind[] = Object.freeze(
	Object.keys(CHOICES) as PolicyKind[],
);
export const isPolicyKind = (kind: string): kind is PolicyKind => Object.hasOwn(CHOICES, kind);
export interface PolicyPrepared {
	readonly fields: { readonly op: string; readonly kind: PolicyKind; readonly digest: string };
	readonly dataClass: DataClass;
	readonly operationVersion: number;
}

export interface NativePolicyOperationsOptions {
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly pins: PinService;
	readonly masterKey: MasterKey;
	readonly devices: DeviceRegistry;
	readonly authorizer: Authorizer;
	readonly identity: HubIdentity;
	readonly clock: TimerClock;
	/** Absent, nothing can be loosened; what was allowed before can still be taken back. */
	readonly instances?: ProviderInstances;
	/** Hears of each provider that was taken back for an account, once that is stored. */
	readonly withdrawn?: (accountId: string, instanceId: string) => void;
}
/** What the owner is asked to sign, built from stored data only. */
interface Facts {
	readonly subject: AdminRoutingLoosenSubject | AdminAutoDraftEnableSubject;
	readonly digest: string;
	readonly target: ProviderConsentTarget;
	readonly acknowledgement: ProviderConsentAcknowledgement;
	readonly leads: ProviderEndpointDestination;
	readonly generation: number;
	readonly revision: number;
	/** The newest audit event of the choices that this one is or rests on. */
	readonly version: number;
}
interface Asked {
	readonly kind: PolicyKind;
	readonly owner: string;
	readonly account: string;
	readonly instance: string;
}
interface Operation extends Asked {
	readonly id: string;
	readonly epoch: number;
	readonly device: string;
	readonly shown: Facts;
	readonly wall: number;
	readonly mono: number;
	readonly expires: number;
}
interface Located {
	readonly endpoint: string;
	readonly leads: ProviderEndpointDestination;
	readonly mono: number;
}

const owners = new WeakMap<object, HubStore>();
const storeRead = HubStore.prototype.read,
	assertKey = HubStore.prototype.assertMasterKey;
const workWrite = WorkDatabase.prototype.write,
	workSql = WorkDatabase.prototype.sql,
	workAbort = WorkDatabase.prototype.abort;
const auditVerify = AuditChain.prototype.verify;
const registryStore = DeviceRegistry.prototype.assertStore,
	registryIdentity = DeviceRegistry.prototype.assertIdentity,
	registryState = DeviceRegistry.prototype.state;
const requirePeer = Authorizer.prototype.requirePeerDevice,
	requireKind = Authorizer.prototype.requirePeerKind,
	assertGrant = Authorizer.prototype.assertCurrentGrant;
const accountGet = NativeAccounts.prototype.getInTransaction;

/**
 * The live issuer for letting one AI provider have one account's content, and for letting it draft
 * without being asked. Operations end with the process; the requester's own record is durable.
 */
export class NativePolicyOperations {
	readonly #store: HubStore;
	readonly #audit: AuditChain;
	readonly #devices: DeviceRegistry;
	readonly #authorizer: Authorizer;
	readonly #identity: HubIdentity;
	readonly #clock: TimerClock;
	readonly #instances: ProviderInstances | undefined;
	readonly #withdrawn: NativePolicyOperationsOptions["withdrawn"];
	readonly #database: WorkDatabase;
	readonly #accounts: NativeAccounts;
	readonly #consent: NativeProviderConsent;
	readonly #live = new Map<string, Operation>();
	readonly #located = new Map<string, Located>();
	#current: WorkScope | undefined;
	constructor(options: NativePolicyOperationsOptions) {
		const { store, audit, pins, masterKey, devices, authorizer, identity, clock } = options;
		try {
			if (Object.values(options).some(types.isProxy)) refuse();
			assertKey.call(store, masterKey);
			registryStore.call(devices, store);
			registryIdentity.call(devices, identity);
			assertAuthorizerStore(authorizer, store);
			sample(clock);
			storeRead.call(store, (db: SqlReader) => {
				auditVerify.call(audit, db);
				db.get("SELECT account_id FROM main.native_auto_drafts LIMIT 1");
			});
			const wall = (): number => sample(clock).wall;
			this.#database = new WorkDatabase(store);
			this.#accounts = new NativeAccounts(
				this.#database,
				new EventLog(this.#database, wall),
				audit,
				wall,
			);
			this.#consent = new NativeProviderConsent(
				store,
				this.#database,
				authorizer,
				this.#accounts,
				audit,
				pins,
				masterKey,
				clock,
			);
		} catch {
			throw new NativeAdminError();
		}
		this.#store = store;
		this.#audit = audit;
		this.#devices = devices;
		this.#authorizer = authorizer;
		this.#identity = identity;
		this.#clock = clock;
		this.#instances = options.instances;
		this.#withdrawn = options.withdrawn;
		owners.set(this, store);
	}
	/** Whether a store of provider instances is connected, without which both kinds refuse. */
	get connected(): boolean {
		return this.#instances !== undefined;
	}
	assertActive(): void {
		if (owners.get(this) !== this.#store) refuse();
		registryStore.call(this.#devices, this.#store);
	}
	/** Routing DATA only; prepare still proves the live operation and current authority. */
	ownsOperation(operationId: string): boolean {
		this.assertActive();
		return this.#live.has(operationId);
	}
	#time(live: Operation, now: ClockSample): void {
		if (
			now.wall < live.wall ||
			now.wall > live.expires ||
			now.mono < live.mono ||
			now.mono - live.mono > POLICY_OPERATION_TTL_MS
		)
			refuse("STALE");
	}
	write<T>(work: (tx: SqlTransaction, scope: WorkScope) => T): T {
		this.assertActive();
		return this.#guarded(
			() =>
				workWrite.call(this.#database, (scope: WorkScope) => {
					this.#current = scope;
					try {
						const tx = workSql.call(this.#database, scope);
						auditVerify.call(this.#audit, tx);
						return work(tx, scope);
					} finally {
						this.#current = undefined;
					}
				}) as T,
		);
	}
	#guarded<T>(work: () => T): T {
		try {
			return work();
		} catch (error) {
			throw error instanceof NativeAdminError ? error : new NativeAdminError();
		}
	}
	abortScope(scope: WorkScope): void {
		workAbort.call(this.#database, scope);
	}
	assertScope(tx: SqlTransaction, scope: WorkScope): void {
		this.assertActive();
		assertStoreTransaction(this.#store, tx);
		if (scope !== this.#current || workSql.call(this.#database, scope) !== tx) refuse();
	}
	/** A refusal inside the coordinator's transaction also keeps that transaction from committing. */
	#inScope<T>(tx: SqlTransaction, scope: WorkScope, work: () => T): T {
		return this.#guarded(() => {
			try {
				this.assertScope(tx, scope);
				return work();
			} catch (error) {
				if (this.#current) this.abortScope(this.#current);
				throw error;
			}
		});
	}
	#instance(db: SqlReader, owner: string, instanceId: string): ProviderInstance | undefined {
		const found = (this.#instances ?? refuse()).read(db, owner, instanceId);
		return found === undefined ? undefined : captureProviderInstance(found, instanceId);
	}
	/**
	 * Finds out where a provider's endpoint leads now. Opening, challenging and accepting each need
	 * a fresh answer, and a name lookup can't wait inside a transaction. An unknown instance has
	 * nothing to look up: the step that follows refuses it.
	 */
	async locate(peer: NativeDevicePeer, instanceId: string): Promise<void> {
		this.assertActive();
		const instance = storeRead.call(this.#store, (db: SqlReader) => {
			const grant = requireKind.call(this.#authorizer, db, peer, "policy.routing-loosen");
			return this.#guarded(() => this.#instance(db, grant.ownerUserId, instanceId));
		}) as ProviderInstance | undefined;
		if (!instance) return;
		const { endpoint } = instance;
		const found = await withDeadline(this.#clock, LOOKUP_MS, (signal) =>
			classifyEndpoint(endpoint, (this.#instances ?? refuse()).network(), signal),
		);
		this.assertActive();
		const { mono } = sample(this.#clock);
		for (const [id, held] of this.#located)
			if (mono - held.mono > LOCATED_MS) this.#located.delete(id);
		if (!found.ok) refuse();
		const leads = found.value.resolution.destination;
		this.#located.set(instanceId, Object.freeze({ endpoint, leads, mono }));
	}
	#leads(instance: ProviderInstance, now: ClockSample): ProviderEndpointDestination {
		const found = this.#located.get(instance.id);
		if (!found || now.mono < found.mono || now.mono - found.mono > LOCATED_MS) refuse();
		if (found.endpoint !== instance.endpoint) refuse("STALE");
		return found.leads;
	}
	/**
	 * Builds the record from what is stored now. What the owner can't allow makes no record, so it
	 * is refused as stale. While `reviewed` is only read again, its endpoint isn't looked up: a
	 * challenge and an acceptance do that.
	 */
	#facts(
		tx: SqlTransaction,
		scope: WorkScope,
		asked: Asked,
		now: ClockSample,
		opening: boolean,
		reviewed?: Facts,
	): Facts {
		const missing = opening ? "NOT_FOUND" : "STALE";
		const { account, generation } =
			accountGet.call(this.#accounts, tx, asked.owner, asked.account) ?? refuse(missing);
		const instance = this.#instance(tx, asked.owner, asked.instance) ?? refuse(missing);
		if (account.status !== "active" || account.deletionDeadline !== null) refuse("STALE");
		const leads = reviewed?.leads ?? this.#leads(instance, now);
		const { profile, endpoint, training } = instance;
		const destination =
			contentDestination({ profileId: profile, endpoint, training }, leads) ?? refuse("STALE");
		const target = captureProviderConsentTarget({
			accountId: account.id,
			instanceId: instance.id,
			profileId: profile,
			provider: account.channel === "email" ? "gmail" : "slack",
			providerName: instance.name,
			endpoint,
			destination,
			training,
		});
		const newest = (choice: ProviderChoice): number =>
			this.#consent.version(scope, choice, account.id, instance.id);
		const provider = {
			...adminAccountSubject(account),
			instance: instance.id,
			providerName: instance.name,
			profile,
			endpoint,
			destination,
			disclosureVersion: PROVIDER_CONSENT_VERSION,
		};
		let subject: Facts["subject"];
		let version = newest("provider-consent");
		if (asked.kind === "policy.routing-loosen") {
			// A provider on this computer needs no consent.
			if (destination === "local" || this.#consent.covers(scope, asked.owner, target))
				refuse("STALE");
			const chat = account.channel === "chat";
			subject = AdminRoutingLoosenSubject.parse({
				...provider,
				training,
				acknowledgements: [
					...(chat || destination === "cloud-consumer-plan" ? ["training-off"] : []),
					...(chat ? ["provider-named"] : []),
				],
			});
		} else {
			const on = this.#consent.autoDraft(scope, asked.owner, account.id);
			if (on && jcsSha256(on) === jcsSha256(target)) refuse("STALE");
			if (!this.#consent.maySelfDraft(scope, asked.owner, target)) refuse("STALE");
			subject = AdminAutoDraftEnableSubject.parse(provider);
			version = Math.max(version, newest("auto-draft"));
		}
		return Object.freeze({
			subject,
			digest: jcsSha256(subject),
			target,
			acknowledgement: confirmed(subject),
			leads,
			generation,
			revision: instance.revision,
			version,
		});
	}
	#grant(tx: SqlTransaction, peer: NativeDevicePeer, owner: string, epoch: number): DeviceGrant {
		const grant = requirePeer.call(this.#authorizer, tx, peer, "admin");
		if (grant.userId !== owner || grant.ownerUserId !== owner || grant.epoch !== epoch)
			refuse("STALE");
		assertGrant.call(this.#authorizer, tx, grant);
		return grant;
	}
	#review(live: Operation, now: ClockSample): OperationReview {
		return OperationReview.parse({
			id: live.id,
			kind: live.kind,
			digest: live.shown.digest,
			subject: live.shown.subject,
			expiresAt: live.expires,
			remainingMs: Math.max(
				0,
				Math.floor(
					Math.min(live.expires - now.wall, POLICY_OPERATION_TTL_MS - (now.mono - live.mono)),
				),
			),
		});
	}
	open(peer: NativeDevicePeer, raw: OperationRequest): OperationReview {
		const request = OperationRequest.safeParse(dataCopy(raw)).data;
		if (!request || !isPolicyKind(request.kind)) return refuse("INVALID_REQUEST");
		const { kind } = request;
		const [account = "", instance = ""] = request.ids;
		const opened = this.write((tx, scope) => {
			const state = registryState.call(this.#devices, tx);
			if (!state.bootstrapDone || state.ownerUserId === null) refuse();
			const now = sample(this.#clock),
				asked: Asked = { kind, owner: state.ownerUserId, account, instance },
				shown = this.#facts(tx, scope, asked, now, true),
				grant = this.#grant(tx, peer, asked.owner, state.epoch);
			for (const [key, held] of this.#live)
				if (now.wall > held.expires || now.mono - held.mono > POLICY_OPERATION_TTL_MS)
					this.#live.delete(key);
			if (this.#live.size >= MAX_OPERATIONS) refuse();
			const live: Operation = Object.freeze({
				...asked,
				id: newId(now.wall),
				epoch: state.epoch,
				device: grant.deviceId,
				shown,
				wall: now.wall,
				mono: now.mono,
				expires: now.wall + POLICY_OPERATION_TTL_MS,
			});
			return { live, now };
		});
		this.assertActive();
		this.#live.set(opened.live.id, opened.live);
		return this.#review(opened.live, opened.now);
	}
	/** The operation only while everything the owner was shown, and the caller's right, still hold. */
	#pending(
		tx: SqlTransaction,
		scope: WorkScope,
		peer: NativeDevicePeer,
		operationId: string,
		reviewing = false,
	): { live: Operation; facts: Facts; grant: DeviceGrant; now: ClockSample } {
		const live = this.#live.get(operationId) ?? refuse("STALE"),
			now = sample(this.#clock);
		this.#time(live, now);
		const { shown } = live;
		const facts = this.#facts(tx, scope, live, now, false, reviewing ? shown : undefined);
		if (
			facts.digest !== shown.digest ||
			facts.generation !== shown.generation ||
			facts.revision !== shown.revision ||
			facts.version !== shown.version
		)
			refuse("STALE");
		const grant = this.#grant(tx, peer, live.owner, live.epoch);
		if (grant.deviceId !== live.device) refuse("STALE");
		return { live, facts, grant, now };
	}
	review(peer: NativeDevicePeer, operationId: string): OperationReview {
		return this.write((tx, scope) => {
			const { live, now } = this.#pending(tx, scope, peer, operationId, true);
			return this.#review(live, now);
		});
	}
	prepare(
		tx: SqlTransaction,
		scope: WorkScope,
		peer: NativeDevicePeer,
		operationId: string,
	): PolicyPrepared {
		return this.#inScope(tx, scope, () => {
			const { live } = this.#pending(tx, scope, peer, operationId);
			return Object.freeze({
				fields: Object.freeze({ op: live.id, kind: live.kind, digest: live.shown.digest }),
				dataClass: live.shown.subject.channel === "email" ? "gmail.metadata" : "slack.metadata",
				operationVersion: live.shown.generation,
			});
		});
	}
	/** Looks the endpoint up once more after the PIN, right before the accepting transaction. */
	async gate(peer: NativeDevicePeer, operationId: string): Promise<void> {
		const live = this.#live.get(operationId);
		if (live) await this.locate(peer, live.instance);
	}
	apply(tx: SqlTransaction, scope: WorkScope, context: AdminAcceptContext): void {
		this.#inScope(tx, scope, () => {
			const accepted = consumeAdminChallengeContext(context, this, tx, scope),
				{ statement } = accepted,
				{ live, facts, grant, now } = this.#pending(tx, scope, accepted.peer, statement.op);
			if (
				statement.kind !== live.kind ||
				statement.digest !== facts.digest ||
				statement.hub !== this.#identity.hid ||
				statement.epoch !== live.epoch ||
				accepted.epoch !== live.epoch ||
				accepted.owner !== live.owner ||
				statement.device !== grant.deviceId ||
				accepted.deviceId !== grant.deviceId ||
				accepted.approvalKey !== grant.approvalKey ||
				accepted.operationVersion !== facts.generation ||
				now.wall < accepted.now.wall ||
				now.mono < accepted.now.mono
			)
				refuse("STALE");
			const { target } = facts,
				choice = CHOICES[live.kind];
			this.#consent.approve(scope, accepted.peer, choice, target, facts.acknowledgement);
			// What was stored must already work exactly as it was shown.
			const on =
				choice === "provider-consent"
					? this.#consent.covers(scope, live.owner, target)
					: jcsSha256(this.#consent.autoDraft(scope, live.owner, live.account) ?? null) ===
						jcsSha256(target);
			if (!on) refuse();
			this.#time(live, sample(this.#clock));
		});
	}
	/** Taking a provider back for an account: no approval, no PIN, and its drafting ends as well. */
	withdraw(peer: NativeDevicePeer, accountId: string, instanceId: string): PolicyTightening {
		const ended = this.#tighten(
			[accountId, instanceId],
			(scope) => this.#consent.withdraw(scope, peer, accountId, instanceId),
			({ account, instance }) => account === accountId && instance === instanceId,
		);
		this.#withdrawn?.(accountId, instanceId);
		return ended;
	}
	stopAutoDraft(peer: NativeDevicePeer, accountId: string): PolicyTightening {
		return this.#tighten(
			[accountId],
			(scope) => this.#consent.stopAutoDraft(scope, peer, accountId),
			({ account, kind }) => account === accountId && kind === "policy.auto-draft-enable",
		);
	}
	/**
	 * Also ends every approval that still waits for what is taken back, even one that is being
	 * accepted right now: with nothing stored yet, no stored change would tell it.
	 */
	#tighten(
		ids: readonly string[],
		work: (scope: WorkScope) => PolicyTightening,
		ends: (waiting: Operation) => boolean,
	): PolicyTightening {
		this.assertActive();
		if (ids.some((id) => !Ulid.safeParse(id).success)) refuse("INVALID_REQUEST");
		const ended = workWrite.call(this.#database, work) as PolicyTightening;
		for (const [id, waiting] of this.#live) if (ends(waiting)) this.#live.delete(id);
		return ended;
	}
	lock(): void {
		owners.delete(this);
		this.#consent.destroy();
		this.#live.clear();
		this.#located.clear();
	}
}

/** Taken from the record the owner signed: nothing is assumed to have been confirmed. */
function confirmed(subject: Facts["subject"]): ProviderConsentAcknowledgement {
	if (!("acknowledgements" in subject))
		return Object.freeze({ providerNamed: false, trainingOffAcknowledged: false });
	const { acknowledgements, channel, destination, training } = subject;
	return Object.freeze({
		providerNamed: acknowledgements.includes("provider-named"),
		// Mail outside a plan has no acknowledgement of its own: the signed posture is the one.
		trainingOffAcknowledged:
			channel === "chat" || destination === "cloud-consumer-plan"
				? acknowledgements.includes("training-off")
				: training === "no-train",
	});
}

// Taken once, so a method replaced later is never the one that checks an approval.
const original = Object.freeze({
	active: NativePolicyOperations.prototype.assertActive,
	owns: NativePolicyOperations.prototype.ownsOperation,
	write: NativePolicyOperations.prototype.write,
	assertScope: NativePolicyOperations.prototype.assertScope,
	abortScope: NativePolicyOperations.prototype.abortScope,
	locate: NativePolicyOperations.prototype.locate,
	open: NativePolicyOperations.prototype.open,
	review: NativePolicyOperations.prototype.review,
	prepare: NativePolicyOperations.prototype.prepare,
	gate: NativePolicyOperations.prototype.gate,
	apply: NativePolicyOperations.prototype.apply,
	withdraw: NativePolicyOperations.prototype.withdraw,
	stopAutoDraft: NativePolicyOperations.prototype.stopAutoDraft,
	lock: NativePolicyOperations.prototype.lock,
});
export function assertNativePolicyOperations(issuer: unknown, store: HubStore): void {
	if (!issuer || typeof issuer !== "object" || owners.get(issuer) !== store) refuse();
	original.active.call(issuer as NativePolicyOperations);
}
function actual(issuer: unknown): NativePolicyOperations {
	if (!issuer || typeof issuer !== "object") refuse();
	const store = owners.get(issuer);
	if (!store) refuse();
	assertNativePolicyOperations(issuer, store);
	return issuer as NativePolicyOperations;
}
export function locateNativePolicyProvider(
	issuer: NativePolicyOperations,
	peer: NativeDevicePeer,
	instanceId: string,
): Promise<void> {
	return original.locate.call(actual(issuer), peer, instanceId);
}
export function openNativePolicyOperation(
	issuer: NativePolicyOperations,
	peer: NativeDevicePeer,
	request: OperationRequest,
): OperationReview {
	return original.open.call(actual(issuer), peer, request);
}
export function reviewNativePolicyOperation(
	issuer: NativePolicyOperations,
	peer: NativeDevicePeer,
	operationId: string,
): OperationReview {
	return original.review.call(actual(issuer), peer, operationId);
}
export function withdrawNativeProvider(
	issuer: NativePolicyOperations,
	peer: NativeDevicePeer,
	accountId: string,
	instanceId: string,
): PolicyTightening {
	return original.withdraw.call(actual(issuer), peer, accountId, instanceId);
}
export function stopNativeAutoDraft(
	issuer: NativePolicyOperations,
	peer: NativeDevicePeer,
	accountId: string,
): PolicyTightening {
	return original.stopAutoDraft.call(actual(issuer), peer, accountId);
}
export function lockNativePolicyOperations(issuer: NativePolicyOperations): void {
	original.lock.call(issuer);
}
export function ownsNativePolicyOperation(issuer: unknown, operationId: string): boolean {
	return original.owns.call(actual(issuer), operationId);
}
export function writeNativePolicyOperations<T>(
	issuer: unknown,
	work: (tx: SqlTransaction, scope: WorkScope) => T,
): T {
	return original.write.call(actual(issuer), work) as T;
}
export function assertNativePolicyScope(
	issuer: unknown,
	tx: SqlTransaction,
	scope: WorkScope,
): void {
	original.assertScope.call(actual(issuer), tx, scope);
}
export function abortNativePolicyScope(issuer: unknown, scope: WorkScope): void {
	original.abortScope.call(issuer as NativePolicyOperations, scope);
}
export function prepareNativePolicyOperation(
	issuer: unknown,
	tx: SqlTransaction,
	scope: WorkScope,
	peer: NativeDevicePeer,
	operationId: string,
): PolicyPrepared {
	return original.prepare.call(actual(issuer), tx, scope, peer, operationId);
}
export function gateNativePolicyOperation(
	issuer: unknown,
	peer: NativeDevicePeer,
	operationId: string,
): Promise<void> {
	return original.gate.call(actual(issuer), peer, operationId);
}
export function applyNativePolicyOperation(
	issuer: unknown,
	tx: SqlTransaction,
	scope: WorkScope,
	context: AdminAcceptContext,
): void {
	original.apply.call(actual(issuer), tx, scope, context);
}
