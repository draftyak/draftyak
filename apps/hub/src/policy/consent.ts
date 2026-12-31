import { fileURLToPath } from "node:url";
import { types } from "node:util";
import type { AuditActor } from "@draftyak/protocol/entities/audit";
import { canonicalize } from "@draftyak/protocol/jcs";
import { Sha256Hex, UtcMs } from "@draftyak/protocol/scalars";
import { type AccountRecord, NativeAccounts } from "../accounts/records.ts";
import { routeRefusal } from "../ai/consent.ts";
import { providerDestination } from "../ai/routing.ts";
import { AuditChain } from "../audit/chain.ts";
import { Authorizer } from "../authz/authorizer.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { appendPoliciesChangedInTransaction, EventLog } from "../events/log.ts";
import type { DeviceGrant } from "../identity/devices.ts";
import { type PinProof, PinService } from "../identity/pin.ts";
import { WorkDatabase, type WorkScope } from "../jobs/database.ts";
import { type Clock, systemClock } from "../kernel/clock.ts";
import { newId } from "../kernel/ids.ts";
import { MasterKey } from "../kernel/master-key.ts";
import { captureEgressPolicy, type EgressPolicy } from "../plugins/broker/network/index.ts";
import { assertStoreTransaction, HubStore, type SqlTransaction } from "../store/store.ts";
import { classifyEndpoint, type EndpointClassification } from "./classification.ts";
import {
	openProviderConsentRecord,
	type ProviderChoice,
	readProviderConsentRecord,
	type ProviderConsentRecord as Saved,
	sealProviderConsentRecord,
} from "./consent-record.ts";
import {
	captureProviderConsentAcknowledgement as acknowledgement,
	captureProviderConsentTarget,
	PROVIDER_CONSENT_VERSION,
	type ProviderConsentAcknowledgement,
	type ProviderConsentTarget,
	type ProviderDestination,
	type ProviderEndpointDestination,
	ProviderPolicyError,
	providerConsentPinScope,
	providerContentClass,
} from "./provider-values.ts";

export type { ProviderConsentAcknowledgement, ProviderConsentTarget } from "./provider-values.ts";
export {
	captureProviderConsentTarget,
	PROVIDER_CONSENT_VERSION,
	ProviderPolicyError,
	providerConsentPinScope,
} from "./provider-values.ts";

export const PROVIDER_CONSENT_MIGRATIONS: string = fileURLToPath(
	new URL("./consent-migrations/", import.meta.url),
);
const MAX_UTC_MS = Number.MAX_SAFE_INTEGER;
const refused = (): ProviderPolicyError => new ProviderPolicyError();
const actorOf = ({ deviceId }: DeviceGrant): AuditActor => ({ kind: "device", id: deviceId });
const requirePeer = Authorizer.prototype.requirePeerDevice;
const requireDevice = Authorizer.prototype.requireDevice;
const currentGrant = Authorizer.prototype.assertCurrentGrant;
const authStore = Authorizer.prototype.assertStore;
const keyMatches = HubStore.prototype.assertMasterKey;
const write = WorkDatabase.prototype.write;
const scopeSql = WorkDatabase.prototype.sql;
const derive = MasterKey.prototype.derive;
const appendAudit = AuditChain.prototype.append;
const verifyAudit = AuditChain.prototype.verify;
const lookupAudit = AuditChain.prototype.lookup;
const verifyScope = AuditChain.prototype.verifyScope;
const accountGet = NativeAccounts.prototype.getInTransaction;
const consumePin = PinService.prototype.consume;
const CELLS =
	"CASE WHEN typeof(payload)='text' AND length(CAST(payload AS BLOB)) BETWEEN 1 AND 16384 THEN payload ELSE NULL END AS payload,CASE WHEN typeof(mac)='text' AND length(CAST(mac AS BLOB))=64 THEN mac ELSE NULL END AS mac";
const ROW = `SELECT ${CELLS} FROM main.native_provider_consents WHERE account_id=? AND instance_id=?`;
const AUTO_DRAFT_ROW = `SELECT ${CELLS} FROM main.native_auto_drafts WHERE account_id=?`;
/** An account may have consents for several providers, but only one of them drafts by itself. */
const CHOICES = Object.freeze({
	"provider-consent": Object.freeze({
		table: "main.native_provider_consents",
		key: "account_id,instance_id",
		set: "provider_consent.set",
		end: "provider_consent.revoke",
		about: "refs=?",
	}),
	"auto-draft": Object.freeze({
		table: "main.native_auto_drafts",
		key: "account_id",
		set: "auto_draft.enable",
		end: "auto_draft.disable",
		about: "json_extract(refs,'$.account')=?",
	}),
});

interface ChoiceEvent {
	readonly seq: number;
	readonly mac: string;
	readonly actor: string;
	readonly action: string;
	readonly at: number;
	readonly instance: string;
}

/** What no longer fits a permission. After `account` or `device` it never counts again. */
export type ProviderConsentLapse = "account" | "device" | "provider" | "other";
export interface ProviderConsentStanding {
	readonly instanceId: string;
	/** When the owner gave the permission. */
	readonly since: number;
	/** Null while it counts. */
	readonly lapsed: ProviderConsentLapse | null;
}
/** The provider as it is now, null if it's gone, or undefined if nobody can tell where it leads. */
export type CurrentProvider = (
	saved: ProviderConsentTarget,
) => ProviderConsentTarget | null | undefined;

/** Whether this provider drafts for the account on this computer, where it needs no consent. */
const draftsHere = (tx: SqlTransaction, account: string, instance: string): boolean =>
	tx.get<{ destination: unknown }>(
		"SELECT CASE WHEN json_valid(payload) THEN json_extract(payload,'$.target.destination') END AS destination FROM main.native_auto_drafts WHERE account_id=? AND instance_id=?",
		[account, instance],
	)?.destination === "local";

/** What taking a choice back ended. */
export interface PolicyTightening {
	readonly consentWithdrawn: boolean;
	readonly autoDraftStopped: boolean;
}

const NEWEST_FOR =
	"SELECT json_extract(refs,'$.account') AS account,action,max(seq) AS seq FROM main.audit_events NOT INDEXED WHERE action IN (?,?) AND json_extract(refs,'$.instance')=? GROUP BY account ORDER BY seq";
const LATER =
	"SELECT 1 FROM main.audit_events NOT INDEXED WHERE action IN (?,?) AND json_extract(refs,'$.account')=? AND seq>? LIMIT 1";
/**
 * The accounts whose newest audit entry about a choice made it for this provider. Each entry that
 * says so is authenticated again: one that is gone is an error, even if nothing shows it. The caller
 * has verified the log.
 */
export function standingAccounts(
	audit: AuditChain,
	sql: SqlTransaction,
	{ key, set, end }: Readonly<Record<"key" | "set" | "end", string>>,
	instanceId: string,
): readonly string[] {
	const about = (id: string) => lookupAudit.call(audit, sql, id, [set, end]);
	return about(instanceId)
		.all<{ account: string; action: string; seq: number }>(NEWEST_FOR, [set, end, instanceId])
		.filter(
			({ account, action, seq }) =>
				action === set &&
				// An account that can have only one may have chosen another provider since.
				(key !== "account_id" || !about(account).get(LATER, [set, end, account, seq])),
		)
		.map(({ account }) => account);
}
/**
 * Ends every choice that a device made, together with its right to administer the hub: none of them
 * counts again when the device gets that right back. Drafting that another device approved ends too
 * when it needs a consent that ends here. The audit log says which choices stand, so one whose row
 * doesn't read or isn't there at the moment ends as well.
 */
export function endDeviceChoicesInTransaction(
	audit: AuditChain,
	events: EventLog,
	tx: SqlTransaction,
	ended: { readonly deviceId: string; readonly by: AuditActor; readonly at: number },
): void {
	const { deviceId, by: actor, at } = ended;
	verifyAudit.call(audit, tx);
	const withdrawn = new Set<string>();
	// Consents come first: the drafting that needs one of them ends after it.
	for (const { table, key, set, end } of Object.values(CHOICES)) {
		const standing = tx.all<{ account: string; instance: string; device: string | null }>(
			`SELECT account_id AS account,instance_id AS instance,actor_id AS device FROM (
			 SELECT json_extract(refs,'$.account') AS account_id,json_extract(refs,'$.instance') AS instance_id,action,actor_id,max(seq) AS seq
			 FROM main.audit_events NOT INDEXED WHERE action IN (?,?) GROUP BY ${key}
			) WHERE action=? ORDER BY seq`,
			[set, end, set],
		);
		for (const { account, instance, device } of standing) {
			const pair = `${account}/${instance}`;
			if (device !== deviceId && (!withdrawn.has(pair) || draftsHere(tx, account, instance)))
				continue;
			withdrawn.add(pair);
			const refs = { account, instance };
			appendAudit.call(audit, tx, { id: newId(at), at, action: end, actor, refs });
			tx.run(`DELETE FROM ${table} WHERE account_id=? AND instance_id=?`, [account, instance]);
			announceAccountPolicies(events, tx, account);
		}
	}
}
/** Tells the owner's devices to read again which providers an account uses and allows. */
export function announceAccountPolicies(
	events: EventLog,
	tx: SqlTransaction,
	accountId: string,
): void {
	const owner = tx.get<{ userId: string }>(
		"SELECT user_id AS userId FROM main.accounts WHERE id=?",
		[accountId],
	);
	if (owner) appendPoliciesChangedInTransaction(events, tx, { ...owner, accountId });
}

/**
 * Where a provider's content goes when its endpoint leads there, by the routing rule. Undefined
 * for one that may have none: the rule refuses it, or it may train on what it gets.
 */
export function contentDestination(
	target: Pick<ProviderConsentTarget, "profileId" | "endpoint" | "training">,
	leads: ProviderEndpointDestination,
): ProviderDestination | undefined {
	if (target.training !== "no-train") return undefined;
	try {
		return providerDestination(target, leads);
	} catch {
		return undefined;
	}
}
/** Whether the hub itself would give this provider the destination that the target names. */
function rightlyClassed(target: ProviderConsentTarget): boolean {
	const { destination } = target;
	const leads = destination === "local" || destination === "local-network" ? destination : "cloud";
	return contentDestination(target, leads) === destination;
}
/** Whether a provider like this could ever draft without being asked each time. */
function draftsAlone(target: ProviderConsentTarget): boolean {
	return (
		(target.destination === "local" || target.destination === "cloud-no-train") &&
		rightlyClassed(target)
	);
}
/** A route off this computer that the rule lets the owner allow with what was confirmed. */
function assertConsentable(
	target: ProviderConsentTarget,
	given: ProviderConsentAcknowledgement,
): void {
	const { destination } = target;
	if (
		destination === "local" ||
		!rightlyClassed(target) ||
		routeRefusal(target, destination, { ...given, destination }) !== null
	)
		throw refused();
}

interface IssuedClassification {
	readonly peer: NativeDevicePeer;
	readonly target: string;
	readonly facts: string;
}

/** Persisted native opt-in. Construction and records confer no rights; every use rechecks peers. */
export class NativeProviderConsent {
	readonly #store: HubStore;
	readonly #database: WorkDatabase;
	readonly #authorizer: Authorizer;
	readonly #audit: AuditChain;
	readonly #events: EventLog;
	readonly #accounts: NativeAccounts;
	readonly #pins: PinService;
	readonly #masterKey: MasterKey;
	readonly #clock: Clock;
	readonly #key: Buffer;
	#issued = new WeakMap<EndpointClassification, IssuedClassification>();
	#destroyed = false;
	constructor(
		store: HubStore,
		database: WorkDatabase,
		authorizer: Authorizer,
		accounts: NativeAccounts,
		audit: AuditChain,
		pins: PinService,
		masterKey: MasterKey,
		clock: Clock = systemClock,
	) {
		try {
			if (
				[store, database, authorizer, accounts, audit, pins, masterKey, clock].some(types.isProxy)
			)
				throw refused();
			keyMatches.call(store, masterKey);
			authStore.call(authorizer, store);
			this.#key = derive.call(masterKey, "approvals");
		} catch {
			throw refused();
		}
		this.#store = store;
		this.#database = database;
		this.#authorizer = authorizer;
		this.#audit = audit;
		this.#events = new EventLog(database, () => clock.wallMs());
		this.#accounts = accounts;
		this.#pins = pins;
		this.#masterKey = masterKey;
		this.#clock = clock;
	}
	#live(): void {
		if (this.#destroyed) throw refused();
		keyMatches.call(this.#store, this.#masterKey);
		authStore.call(this.#authorizer, this.#store);
	}
	#now(): number {
		const at = this.#clock.wallMs();
		if (!UtcMs.safeParse(at).success) throw refused();
		return at;
	}
	#sql(scope: WorkScope): SqlTransaction {
		this.#live();
		const sql = scopeSql.call(this.#database, scope);
		assertStoreTransaction(this.#store, sql);
		return sql;
	}
	#account(
		sql: SqlTransaction,
		ownerId: string,
		target: ProviderConsentTarget,
		inactive = false,
	): AccountRecord {
		const record = accountGet.call(this.#accounts, sql, ownerId, target.accountId);
		const dataClass = providerContentClass(target.provider);
		if (
			!record ||
			(!inactive && record.account.status !== "active") ||
			!(
				(record.account.channel === "email" && dataClass === "gmail.content") ||
				(record.account.channel === "chat" && dataClass === "slack.content")
			)
		)
			throw refused();
		return record;
	}
	/** Announces a change, appends its one audit event and returns where that stands in the chain. */
	#record(
		sql: SqlTransaction,
		actor: AuditActor,
		at: number,
		action: string,
		accountId: string,
		instanceId: string,
	): { readonly seq: number; readonly mac: string } {
		appendAudit.call(this.#audit, sql, {
			id: newId(at),
			at,
			action,
			actor,
			refs: { account: accountId, instance: instanceId },
		});
		announceAccountPolicies(this.#events, sql, accountId);
		const head = sql.get<{ seq: number; mac: string }>(
			"SELECT audit_seq AS seq,audit_head AS mac FROM main.audit_meta WHERE singleton=1",
		);
		if (
			!head ||
			!Number.isSafeInteger(head.seq) ||
			head.seq < 1 ||
			!Sha256Hex.safeParse(head.mac).success
		)
			throw refused();
		return head;
	}
	#keep(
		scope: WorkScope,
		peer: NativeDevicePeer,
		choice: ProviderChoice,
		target: ProviderConsentTarget,
		ack: ProviderConsentAcknowledgement,
		revoked: boolean,
		spend: (sql: SqlTransaction, ownerId: string) => void,
	): void {
		const at = this.#now();
		const sql = this.#sql(scope);
		const grant = requirePeer.call(this.#authorizer, sql, peer, "admin");
		const account = this.#account(sql, grant.ownerUserId, target, revoked);
		verifyAudit.call(this.#audit, sql);
		currentGrant.call(this.#authorizer, sql, grant);
		spend(sql, grant.ownerUserId);
		currentGrant.call(this.#authorizer, sql, grant);
		const { table, key, set, end } = CHOICES[choice];
		const head = this.#record(
			sql,
			actorOf(grant),
			at,
			revoked ? end : set,
			target.accountId,
			target.instanceId,
		);
		const sealed = sealProviderConsentRecord(
			this.#key,
			{
				target,
				acknowledgement: ack,
				version: PROVIDER_CONSENT_VERSION,
				at,
				deviceId: grant.deviceId,
				ownerId: grant.ownerUserId,
				epoch: grant.epoch,
				accountGeneration: account.generation,
				revoked,
				auditSeq: head.seq,
				auditMac: head.mac,
			},
			choice,
		);
		sql.run(
			`INSERT INTO ${table}(account_id,instance_id,payload,mac) VALUES(?,?,?,?) ON CONFLICT(${key}) DO UPDATE SET instance_id=excluded.instance_id,payload=excluded.payload,mac=excluded.mac`,
			[target.accountId, target.instanceId, sealed.payload, sealed.mac],
		);
		// Re-read current durable rights after our writes; the earlier read stamp is not reused.
		requirePeer.call(this.#authorizer, sql, peer, "admin");
		this.#live();
	}
	#save(
		peer: NativeDevicePeer,
		target: ProviderConsentTarget,
		ack: ProviderConsentAcknowledgement,
		proof: PinProof | undefined,
		revoked: boolean,
	): void {
		this.#live();
		write.call(this.#database, (scope: WorkScope) =>
			this.#keep(scope, peer, "provider-consent", target, ack, revoked, (sql, ownerId) => {
				if (revoked) return;
				if (proof === undefined) throw refused();
				consumePin.call(
					this.#pins,
					sql,
					proof,
					ownerId,
					providerConsentPinScope("set", target, ack),
				);
			}),
		);
	}
	set(
		peer: NativeDevicePeer,
		input: ProviderConsentTarget,
		acknowledgementInput: ProviderConsentAcknowledgement,
		proof: PinProof,
	): void {
		try {
			const target = captureProviderConsentTarget(input),
				ack = acknowledgement(acknowledgementInput);
			assertConsentable(target, ack);
			this.#save(peer, target, ack, proof, false);
		} catch {
			throw refused();
		}
	}
	/**
	 * Stores what a signed approval showed, in the transaction that spends that approval. Only the
	 * issuer that has just proved the approval calls this: no other proof is asked for here.
	 */
	approve(
		scope: WorkScope,
		peer: NativeDevicePeer,
		choice: ProviderChoice,
		input: ProviderConsentTarget,
		acknowledgementInput: ProviderConsentAcknowledgement,
	): void {
		try {
			const target = captureProviderConsentTarget(input),
				ack = acknowledgement(acknowledgementInput);
			if (choice === "provider-consent") assertConsentable(target, ack);
			else {
				const owner = requirePeer.call(
					this.#authorizer,
					this.#sql(scope),
					peer,
					"admin",
				).ownerUserId;
				if (!this.maySelfDraft(scope, owner, target)) throw refused();
			}
			this.#keep(scope, peer, choice, target, ack, false, () => undefined);
		} catch {
			throw refused();
		}
	}
	/** Tightening needs no step-up; the tombstone and audit linkage still persist atomically. */
	revoke(peer: NativeDevicePeer, input: ProviderConsentTarget): void {
		try {
			this.#save(
				peer,
				captureProviderConsentTarget(input),
				{ providerNamed: false, trainingOffAcknowledged: false },
				undefined,
				true,
			);
		} catch {
			throw refused();
		}
	}
	#end(
		sql: SqlTransaction,
		peer: NativeDevicePeer,
		choice: ProviderChoice,
		accountId: string,
		instanceId?: string,
	): boolean {
		const at = this.#now();
		const { table, set, end } = CHOICES[choice];
		const grant = requirePeer.call(this.#authorizer, sql, peer, "admin");
		const latest = this.#latest(sql, choice, accountId, instanceId);
		const standing =
			latest?.action === set && (instanceId === undefined || latest.instance === instanceId);
		currentGrant.call(this.#authorizer, sql, grant);
		if (standing) this.#record(sql, actorOf(grant), at, end, accountId, latest.instance);
		// The audit event stays the newest for this choice, so the old row is worthless if it returns.
		sql.run(`DELETE FROM ${table} WHERE account_id=? AND instance_id=coalesce(?,instance_id)`, [
			accountId,
			instanceId ?? null,
		]);
		requirePeer.call(this.#authorizer, sql, peer, "admin");
		this.#live();
		return standing;
	}
	/**
	 * Ends all this provider may do for the account. The audit log says what that is, so a row that
	 * isn't there at the moment doesn't count later either. One that no longer reads goes as well.
	 */
	withdraw(
		scope: WorkScope,
		peer: NativeDevicePeer,
		accountId: string,
		instanceId: string,
	): PolicyTightening {
		const sql = this.#sql(scope);
		return Object.freeze({
			consentWithdrawn: this.#end(sql, peer, "provider-consent", accountId, instanceId),
			autoDraftStopped: this.#end(sql, peer, "auto-draft", accountId, instanceId),
		});
	}
	stopAutoDraft(scope: WorkScope, peer: NativeDevicePeer, accountId: string): PolicyTightening {
		return Object.freeze({
			consentWithdrawn: false,
			autoDraftStopped: this.#end(this.#sql(scope), peer, "auto-draft", accountId),
		});
	}
	/**
	 * Ends all that a provider may do for any account, in the transaction that changes or deletes it.
	 * The caller has checked that `actor` may do that. The audit log says what that is, so a row that
	 * isn't there at the moment doesn't count later either.
	 */
	forget(sql: SqlTransaction, instanceId: string, actor: AuditActor): void {
		this.#live();
		assertStoreTransaction(this.#store, sql);
		const at = this.#now();
		verifyAudit.call(this.#audit, sql);
		for (const choice of Object.values(CHOICES)) {
			const { table, end } = choice;
			for (const account of standingAccounts(this.#audit, sql, choice, instanceId))
				this.#record(sql, actor, at, end, account, instanceId);
			sql.run(`DELETE FROM ${table} WHERE instance_id=?`, [instanceId]);
		}
	}
	/** The newest audit event about a choice. For drafting by itself that is any provider's. */
	#latest(
		sql: SqlTransaction,
		choice: ProviderChoice,
		accountId: string,
		instanceId = "",
	): ChoiceEvent | undefined {
		verifyScope.call(this.#audit, sql);
		const { set, end, about } = CHOICES[choice];
		const named = choice === "auto-draft" ? accountId : instanceId;
		return lookupAudit
			.call(this.#audit, sql, named, [set, end])
			.get<ChoiceEvent>(
				`SELECT seq,mac,actor_id AS actor,action,at,json_extract(refs,'$.instance') AS instance FROM main.audit_events NOT INDEXED WHERE action IN (?,?) AND ${about} ORDER BY seq DESC LIMIT 1`,
				[
					set,
					end,
					choice === "auto-draft"
						? accountId
						: canonicalize({ account: accountId, instance: instanceId }),
				],
			);
	}
	/** Moves with every change of this choice, so an approval can tell that it was overtaken. */
	version(scope: WorkScope, choice: ProviderChoice, accountId: string, instanceId: string): number {
		return this.#latest(this.#sql(scope), choice, accountId, instanceId)?.seq ?? 0;
	}
	/** The chain's newest event for a choice must be the one that this row was stored with. */
	#assertLatest(sql: SqlTransaction, choice: ProviderChoice, saved: Saved): void {
		const latest = this.#latest(sql, choice, saved.target.accountId, saved.target.instanceId);
		if (
			!latest ||
			latest.seq !== saved.auditSeq ||
			latest.mac !== saved.auditMac ||
			latest.actor !== saved.deviceId ||
			latest.action !== CHOICES[choice].set ||
			latest.at !== saved.at
		)
			throw refused();
	}
	/** A choice ends with its account's next change, its device's rights or a new epoch. */
	#assertStanding(
		sql: SqlTransaction,
		ownerId: string,
		saved: Saved,
		account: AccountRecord,
	): void {
		if (saved.accountGeneration !== account.generation) throw refused();
		const original = requireDevice.call(this.#authorizer, sql, saved.deviceId, "admin");
		if (
			original.epoch !== saved.epoch ||
			original.ownerUserId !== saved.ownerId ||
			ownerId !== saved.ownerId
		)
			throw refused();
		currentGrant.call(this.#authorizer, sql, original);
	}
	#consent(
		sql: SqlTransaction,
		ownerId: string,
		target: ProviderConsentTarget,
		account: AccountRecord,
	): Saved {
		const saved = openProviderConsentRecord(
			this.#key,
			sql.get(ROW, [target.accountId, target.instanceId]),
			target,
			this.#now(),
		);
		this.#assertLatest(sql, "provider-consent", saved);
		assertConsentable(target, saved.acknowledgement);
		this.#assertStanding(sql, ownerId, saved, account);
		return saved;
	}
	#lapse(
		sql: SqlTransaction,
		ownerId: string,
		saved: Saved,
		current: CurrentProvider,
	): ProviderConsentLapse | null {
		const { target, accountGeneration } = saved;
		const record = accountGet.call(this.#accounts, sql, ownerId, target.accountId);
		if (record?.account.status !== "active" || record.generation !== accountGeneration)
			return "account";
		try {
			this.#assertStanding(sql, ownerId, saved, this.#account(sql, ownerId, target));
		} catch {
			return "device";
		}
		const now = current(target);
		if (now === undefined) return "other";
		if (now === null || canonicalize(captureProviderConsentTarget(now)) !== canonicalize(target))
			return "provider";
		if (saved.at > this.#now()) return "other";
		assertConsentable(target, saved.acknowledgement);
		return null;
	}
	/**
	 * Every permission the owner gave this account and didn't take back, with what keeps it from
	 * counting now. It only reads, in the caller's transaction. A row that isn't the hub's own, or
	 * an old one put back, holds no permission and isn't listed.
	 */
	standings(
		sql: SqlTransaction,
		ownerId: string,
		accountId: string,
		current: CurrentProvider,
	): readonly ProviderConsentStanding[] {
		this.#live();
		assertStoreTransaction(this.#store, sql);
		const rows = sql.all<{ payload: string; mac: string }>(
			`SELECT ${CELLS} FROM main.native_provider_consents WHERE account_id=? ORDER BY instance_id`,
			[accountId],
		);
		const standings: ProviderConsentStanding[] = [];
		for (const row of rows) {
			let saved: Saved;
			try {
				saved = readProviderConsentRecord(this.#key, row, MAX_UTC_MS, "provider-consent");
				if (saved.target.accountId !== accountId || saved.ownerId !== ownerId) continue;
				this.#assertLatest(sql, "provider-consent", saved);
			} catch {
				continue;
			}
			let lapsed: ProviderConsentLapse | null;
			try {
				lapsed = this.#lapse(sql, ownerId, saved, current);
			} catch {
				lapsed = "other";
			}
			const { instanceId } = saved.target;
			standings.push(Object.freeze({ instanceId, since: saved.at, lapsed }));
		}
		return Object.freeze(standings);
	}
	/** Whether a consent covers exactly this provider now; one that can't be read covers nothing. */
	covers(scope: WorkScope, ownerId: string, input: ProviderConsentTarget): boolean {
		try {
			const target = captureProviderConsentTarget(input),
				sql = this.#sql(scope);
			this.#consent(sql, ownerId, target, this.#account(sql, ownerId, target));
			return true;
		} catch {
			return false;
		}
	}
	/** Whether this provider could draft by itself now; a cloud one needs its consent first. */
	maySelfDraft(scope: WorkScope, ownerId: string, input: ProviderConsentTarget): boolean {
		try {
			const target = captureProviderConsentTarget(input);
			return (
				draftsAlone(target) &&
				(target.destination === "local" || this.covers(scope, ownerId, target))
			);
		} catch {
			return false;
		}
	}
	/**
	 * The one provider that drafts for this account by itself now, as the owner approved it, or
	 * undefined for none. Whoever drafts still compares it with the instance it is about to use.
	 */
	autoDraft(
		scope: WorkScope,
		ownerId: string,
		accountId: string,
	): ProviderConsentTarget | undefined {
		try {
			const sql = this.#sql(scope);
			const row = sql.get(AUTO_DRAFT_ROW, [accountId]);
			if (row === undefined) return undefined;
			const saved = readProviderConsentRecord(this.#key, row, this.#now(), "auto-draft"),
				{ target } = saved;
			if (target.accountId !== accountId || !draftsAlone(target)) throw refused();
			this.#assertLatest(sql, "auto-draft", saved);
			const account = this.#account(sql, ownerId, target);
			this.#assertStanding(sql, ownerId, saved, account);
			// A consent given again later is a new choice: it doesn't bring the old drafting back.
			if (
				target.destination !== "local" &&
				this.#consent(sql, ownerId, target, account).auditSeq > saved.auditSeq
			)
				throw refused();
			return target;
		} catch {
			return undefined;
		}
	}
	#current(
		scope: WorkScope,
		peer: NativeDevicePeer,
		target: ProviderConsentTarget,
		classification: EndpointClassification,
	): string {
		const sql = this.#sql(scope),
			caller = requirePeer.call(this.#authorizer, sql, peer, "draft");
		const account = this.#account(sql, caller.ownerUserId, target);
		const { destination } = target;
		let consent: string | null = null;
		if (contentDestination(target, classification.resolution.destination) !== destination)
			throw refused();
		if (routeRefusal(target, destination, null) !== null)
			consent = canonicalize(this.#consent(sql, caller.ownerUserId, target, account));
		currentGrant.call(this.#authorizer, sql, caller);
		this.#live();
		return canonicalize({
			deviceId: caller.deviceId,
			ownerId: caller.ownerUserId,
			epoch: caller.epoch,
			accountGeneration: account.generation,
			consent,
		});
	}
	/**
	 * Synchronous check in the caller's original live transaction, immediately before disclosure
	 * or commit. Only this instance's exact issued object is accepted; this does not resolve DNS
	 * again or replace the broker's independent endpoint/pin/configuration checks.
	 */
	revalidate(
		scope: WorkScope,
		peer: NativeDevicePeer,
		input: ProviderConsentTarget,
		classification: EndpointClassification,
	): void {
		try {
			this.#live();
			const issued = this.#issued.get(classification);
			if (!issued || issued.peer !== peer) throw refused();
			const target = captureProviderConsentTarget(input);
			if (issued.target !== canonicalize(target)) throw refused();
			if (this.#current(scope, peer, target, classification) !== issued.facts) throw refused();
		} catch {
			throw refused();
		}
	}
	async authorize(
		peer: NativeDevicePeer,
		input: ProviderConsentTarget,
		network: EgressPolicy,
		signal: AbortSignal,
	): Promise<EndpointClassification> {
		try {
			this.#live();
			const target = captureProviderConsentTarget(input),
				policy = captureEgressPolicy(network);
			signal.throwIfAborted();
			// Authorize the native caller before even the classifier's DNS operation.
			write.call(this.#database, (scope: WorkScope) => {
				const sql = this.#sql(scope),
					caller = requirePeer.call(this.#authorizer, sql, peer, "draft");
				this.#account(sql, caller.ownerUserId, target);
				if (routeRefusal(target, "local", null) !== null) throw refused();
				currentGrant.call(this.#authorizer, sql, caller);
			});
			const classification = await classifyEndpoint(target.endpoint, policy, signal);
			signal.throwIfAborted();
			let facts: string | undefined;
			write.call(this.#database, (scope: WorkScope) => {
				facts = this.#current(scope, peer, target, classification);
				signal.throwIfAborted();
			});
			if (facts === undefined) throw refused();
			this.#issued.set(classification, { peer, target: canonicalize(target), facts });
			return classification;
		} catch {
			throw refused();
		}
	}
	destroy(): void {
		this.#destroyed = true;
		this.#issued = new WeakMap();
		this.#key.fill(0);
	}
	toJSON(): string {
		return "[REDACTED]";
	}
}
