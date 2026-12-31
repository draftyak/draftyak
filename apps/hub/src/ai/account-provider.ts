import { createHmac, timingSafeEqual } from "node:crypto";
import { types } from "node:util";
import type { AuditActor } from "@draftyak/protocol/entities/audit";
import { jcsSha256 } from "@draftyak/protocol/hash";
import { canonicalize } from "@draftyak/protocol/jcs";
import { Sha256Hex, Ulid } from "@draftyak/protocol/scalars";
import { NativeAccounts } from "../accounts/records.ts";
import { AuditChain } from "../audit/chain.ts";
import { Authorizer, assertAuthorizerStore } from "../authz/authorizer.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { EventLog } from "../events/log.ts";
import { NativeAdminError, refuseAdminOperation as refuse } from "../identity/admin-errors.ts";
import type { DeviceGrant } from "../identity/devices.ts";
import type { PinService } from "../identity/pin.ts";
import { WorkDatabase, type WorkScope } from "../jobs/database.ts";
import { fields, integer } from "../jobs/values.ts";
import { type TimerClock, withDeadline } from "../kernel/clock.ts";
import { newId } from "../kernel/ids.ts";
import { MasterKey } from "../kernel/master-key.ts";
import { classifyEndpoint } from "../policy/classification.ts";
import {
	announceAccountPolicies,
	contentDestination,
	NativeProviderConsent,
	type ProviderConsentStanding,
	standingAccounts,
} from "../policy/consent.ts";
import {
	captureProviderInstance,
	type ProviderInstance,
	type ProviderInstances,
} from "../policy/instances.ts";
import {
	captureProviderConsentTarget,
	type ProviderConsentTarget,
	type ProviderEndpointDestination,
} from "../policy/provider-values.ts";
import {
	assertStoreTransaction,
	HubStore,
	type SqlReader,
	type SqlTransaction,
} from "../store/store.ts";
import { routeRefusal } from "./consent.ts";

/** How long all name lookups for one answer may take. A choice needs two within one request. */
const LOOKUP_MS = 4_000;

/**
 * Why an account has no provider: nothing was chosen, the account isn't active, the chosen
 * instance is gone or no longer what was chosen, nothing allows it the content, or the hub can't
 * read its own record.
 */
export type AccountProviderRefusal =
	| "not-chosen"
	| "account"
	| "provider"
	| "not-allowed"
	| "unavailable";
interface Refused {
	readonly refusal: AccountProviderRefusal;
}
/** A choice that counts: the provider as the owner saw it, and the revision it has now. */
interface CountingChoice {
	readonly refusal: null;
	readonly target: ProviderConsentTarget;
	readonly configurationRevision: number;
	/** The choice's own, which the owner's devices see as the `revision` of the account's routing. */
	readonly revision: number;
}
/** The one provider to use, or the one reason for none. */
export type ChosenProvider = CountingChoice | Refused;

/** Null takes the choice back. */
export interface AccountProviderChoice {
	readonly accountId: string;
	readonly instanceId: string | null;
	/** The revision the owner's device last saw for this account. */
	readonly revision: number;
}
/** What the owner's devices see of an account's choice and permissions: ids, states and reasons. */
export interface AccountRouting {
	readonly accountId: string;
	/** Moves with every choice for the account, so of two devices that saw the same one only one wins. */
	readonly revision: number;
	readonly providerId: string | null;
	/** Why there is no provider, or null. */
	readonly refusal: AccountProviderRefusal | null;
	/** Whether that provider may also draft without being asked. */
	readonly automatic: boolean;
	readonly permissions: readonly {
		readonly providerId: string;
		readonly since: number;
		readonly lapsed: ProviderConsentStanding["lapsed"];
	}[];
}
/**
 * What became of a choice. One that came too late, or whose provider may not have the content,
 * changes nothing. `routing` is what holds now.
 */
export interface AccountProviderResult {
	readonly outcome: "chosen" | "stale" | "refused";
	readonly routing: AccountRouting;
}

export interface NativeAccountProvidersOptions {
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly pins: PinService;
	readonly masterKey: MasterKey;
	readonly authorizer: Authorizer;
	readonly clock: TimerClock;
	readonly instances: ProviderInstances;
}

/** A row as only the hub writes it. */
interface Row {
	readonly account_id: string;
	readonly owner_user_id: string;
	readonly instance_id: string;
	/** Where the instance led when it was chosen. */
	readonly destination: string;
	/** The provider as the owner saw it. */
	readonly target_sha256: string;
	readonly audit_seq: number;
	readonly audit_mac: string;
}
type StoredRow = Row & { readonly mac: unknown };
interface AuditEntry {
	readonly seq: number;
	readonly mac: string;
}
/** What the audit log says last about an account's choice. */
interface LastChoice extends AuditEntry {
	readonly action: string;
	readonly instance: string;
}
type Leads = ReadonlyMap<string, ProviderEndpointDestination>;

const CHOSEN = "ai_account_provider.chosen";
const CLEARED = "ai_account_provider.cleared";
const CHOICE = Object.freeze({ key: "account_id", set: CHOSEN, end: CLEARED });
const HUB: AuditActor = Object.freeze({ kind: "hub", id: null });
// An oversized or mistyped value reads as null, which its MAC then refuses.
const text = (column: string, bytes: number): string =>
	`CASE WHEN typeof(${column})='text' AND length(CAST(${column} AS BLOB))<=${bytes} THEN ${column} END AS ${column}`;
const ROW = `SELECT ${[
	text("account_id", 26),
	text("owner_user_id", 26),
	text("instance_id", 26),
	text("destination", 32),
	text("target_sha256", 64),
	"audit_seq",
	text("audit_mac", 64),
	text("mac", 64),
].join(",")} FROM main.ai_account_providers WHERE account_id=?`;
const NEWEST = `SELECT seq,mac,action,json_extract(refs,'$.instance') AS instance FROM main.audit_events NOT INDEXED WHERE action IN('${CHOSEN}','${CLEARED}') AND json_extract(refs,'$.account')=? ORDER BY seq DESC LIMIT 1`;

const storeRead = HubStore.prototype.read,
	storeWrite = HubStore.prototype.write,
	assertKey = HubStore.prototype.assertMasterKey;
const workWrite = WorkDatabase.prototype.write,
	workSql = WorkDatabase.prototype.sql;
const derive = MasterKey.prototype.derive;
const appendAudit = AuditChain.prototype.append,
	lookupAudit = AuditChain.prototype.lookup,
	verifyScope = AuditChain.prototype.verifyScope;
const requirePeer = Authorizer.prototype.requirePeerDevice;
const accountGet = NativeAccounts.prototype.getInTransaction;

const none = (refusal: AccountProviderRefusal): Refused => Object.freeze({ refusal });
const same = (one: ProviderConsentTarget, other: ProviderConsentTarget): boolean =>
	canonicalize(one) === canonicalize(other);

/** Which one provider each account uses. Nothing here moves an account to another provider. */
export class NativeAccountProviders {
	readonly #store: HubStore;
	readonly #audit: AuditChain;
	readonly #masterKey: MasterKey;
	readonly #authorizer: Authorizer;
	readonly #clock: TimerClock;
	readonly #instances: ProviderInstances;
	readonly #database: WorkDatabase;
	readonly #events: EventLog;
	readonly #accounts: NativeAccounts;
	readonly #consent: NativeProviderConsent;
	readonly #closing = new AbortController();
	#locked = false;
	constructor(options: NativeAccountProvidersOptions) {
		const { store, audit, pins, masterKey, authorizer, clock, instances } = options;
		try {
			if (Object.values(options).some(types.isProxy)) refuse();
			assertKey.call(store, masterKey);
			assertAuthorizerStore(authorizer, store);
			const wall = (): number => integer(clock.wallMs());
			this.#database = new WorkDatabase(store);
			this.#events = new EventLog(this.#database, wall);
			this.#accounts = new NativeAccounts(this.#database, this.#events, audit, wall);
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
		this.#masterKey = masterKey;
		this.#authorizer = authorizer;
		this.#clock = clock;
		this.#instances = instances;
	}
	#live(): void {
		if (this.#locked) refuse();
		assertKey.call(this.#store, this.#masterKey);
		assertAuthorizerStore(this.#authorizer, this.#store);
	}
	#sign(row: Row): string {
		const key = derive.call(this.#masterKey, "approvals");
		try {
			return createHmac("sha256", key)
				.update("draftyak/account-provider/v1\n")
				.update(canonicalize(row))
				.digest("hex");
		} finally {
			key.fill(0);
		}
	}
	#newest(db: SqlReader, accountId: string): LastChoice | undefined {
		verifyScope.call(this.#audit, db);
		return lookupAudit
			.call(this.#audit, db, accountId, [CHOSEN, CLEARED])
			.get<LastChoice>(NEWEST, [accountId]);
	}
	/** The choice as the hub signed it, unless it changed since or an older one was put back. */
	#stored(db: SqlReader, ownerUserId: string, accountId: string): Row | undefined {
		const found = db.get<StoredRow>(ROW, [accountId]);
		if (found === undefined) return undefined;
		const { mac, ...row } = found;
		const newest = this.#newest(db, accountId);
		if (
			!Sha256Hex.safeParse(mac).success ||
			!timingSafeEqual(Buffer.from(mac as string, "hex"), Buffer.from(this.#sign(row), "hex")) ||
			row.owner_user_id !== ownerUserId ||
			newest?.seq !== row.audit_seq ||
			newest.mac !== row.audit_mac
		)
			refuse();
		return row;
	}
	#instance(db: SqlReader, ownerUserId: string, instanceId: string): ProviderInstance | undefined {
		const found = this.#instances.read(db, ownerUserId, instanceId);
		return found && captureProviderInstance(found, instanceId);
	}
	/** An account that is in use, as the parts of a target that are its own. */
	#account(tx: SqlTransaction, ownerUserId: string, accountId: string) {
		const account = accountGet.call(this.#accounts, tx, ownerUserId, accountId)?.account;
		return account?.status === "active" && account.deletionDeadline === null
			? ({ accountId, provider: account.channel === "email" ? "gmail" : "slack" } as const)
			: undefined;
	}
	/**
	 * The provider this account uses now, or the one reason for none. It reads in the caller's
	 * transaction and asks the network nothing. Whoever sends content must have the consent service
	 * authorize exactly this target: that looks the address up, and refuses one that has moved.
	 */
	chosen(tx: SqlTransaction, ownerUserId: string, accountId: string): ChosenProvider {
		return this.#choice(tx, ownerUserId, accountId, () => false);
	}
	/**
	 * The first reason why the choice doesn't count, or the provider that it names. `elsewhere` tells
	 * whether that provider's address is known to lead to another place now. This comes before the
	 * permission: whatever the owner allowed since, only a new choice helps.
	 */
	#choice(
		tx: SqlTransaction,
		ownerUserId: string,
		accountId: string,
		elsewhere: (target: ProviderConsentTarget) => boolean,
	): CountingChoice | Refused {
		this.#live();
		assertStoreTransaction(this.#store, tx);
		try {
			const account = this.#account(tx, ownerUserId, accountId);
			if (!account) return none("account");
			const row = this.#stored(tx, ownerUserId, accountId);
			if (!row) return none("not-chosen");
			const instance = this.#instance(tx, ownerUserId, row.instance_id);
			const target = instance && targetOf(account, instance, row.destination);
			if (!target || jcsSha256(target) !== row.target_sha256 || elsewhere(target))
				return none("provider");
			if (!this.#allowed(tx, ownerUserId, target)) return none("not-allowed");
			return Object.freeze({
				refusal: null,
				target,
				configurationRevision: instance.revision,
				revision: row.audit_seq,
			});
		} catch {
			return none("unavailable");
		}
	}
	/** Whether the content may go there: without asking on this computer, or with a permission. */
	#allowed(tx: SqlTransaction, ownerUserId: string, target: ProviderConsentTarget): boolean {
		if (routeRefusal(target, target.destination, null) === null) return true;
		return this.#consent
			.standings(tx, ownerUserId, target.accountId, ({ instanceId }) =>
				instanceId === target.instanceId ? target : null,
			)
			.some(({ instanceId, lapsed }) => instanceId === target.instanceId && lapsed === null);
	}
	/** Where each address leads now. One without an answer in time is left out. */
	async #lookup(endpoints: readonly string[]): Promise<Leads> {
		const leads = new Map<string, ProviderEndpointDestination>();
		const network = this.#instances.network();
		await withDeadline(
			this.#clock,
			LOOKUP_MS,
			(signal) =>
				Promise.allSettled(
					[...new Set(endpoints)].map(async (endpoint) => {
						const found = await classifyEndpoint(endpoint, network, signal);
						if (!signal.aborted) leads.set(endpoint, found.resolution.destination);
					}),
				),
			this.#closing.signal,
		);
		this.#live();
		return new Map(leads);
	}
	/**
	 * Gives an account its one provider, or none. The content must already be allowed to go there,
	 * and the account must still be as the owner's device last saw it.
	 */
	async choose(
		peer: NativeDevicePeer,
		input: AccountProviderChoice,
	): Promise<AccountProviderResult> {
		this.#live();
		const wanted = captureChoice(input);
		const { accountId, instanceId } = wanted;
		const instance = storeRead.call(this.#store, (db: SqlReader) => {
			const { ownerUserId } = requirePeer.call(this.#authorizer, db, peer, "admin");
			return guarded(() =>
				instanceId === null ? undefined : this.#instance(db, ownerUserId, instanceId),
			);
		}) as ProviderInstance | undefined;
		const leads = await this.#lookup(instance ? [instance.endpoint] : []);
		const outcome = storeWrite.call(this.#store, (tx: SqlTransaction) => {
			const grant = requirePeer.call(this.#authorizer, tx, peer, "admin");
			const done = guarded(() => this.#choose(tx, grant, wanted, leads));
			// Asked again after the writes; the first answer was for the state before them.
			requirePeer.call(this.#authorizer, tx, peer, "admin");
			this.#live();
			return done;
		}) as AccountProviderResult["outcome"];
		return Object.freeze({ outcome, routing: await this.routing(peer, accountId) });
	}
	#choose(
		tx: SqlTransaction,
		grant: DeviceGrant,
		{ accountId, instanceId, revision }: AccountProviderChoice,
		leads: Leads,
	): AccountProviderResult["outcome"] {
		const { ownerUserId } = grant;
		const actor: AuditActor = { kind: "device", id: grant.deviceId };
		if (!accountGet.call(this.#accounts, tx, ownerUserId, accountId)) refuse("NOT_FOUND");
		const newest = this.#newest(tx, accountId);
		if ((newest?.seq ?? 0) !== revision) return "stale";
		// An account that isn't active can lose its provider, but not get one.
		if (instanceId === null) {
			// Even if its row is gone at the moment, or names something else.
			if (newest?.action === CHOSEN) this.#record(tx, actor, CLEARED, accountId, newest.instance);
			tx.run("DELETE FROM main.ai_account_providers WHERE account_id=?", [accountId]);
			return "chosen";
		}
		const account = this.#account(tx, ownerUserId, accountId) ?? refuse("NOT_FOUND");
		const instance = this.#instance(tx, ownerUserId, instanceId) ?? refuse("NOT_FOUND");
		const target = located(account, instance, leads);
		if (target === null || !this.#allowed(tx, ownerUserId, target)) return "refused";
		const entry = this.#record(tx, actor, CHOSEN, accountId, instanceId);
		const row: Row = Object.freeze({
			account_id: accountId,
			owner_user_id: ownerUserId,
			instance_id: instanceId,
			destination: target.destination,
			target_sha256: jcsSha256(target),
			audit_seq: entry.seq,
			audit_mac: entry.mac,
		});
		tx.run(
			"INSERT INTO main.ai_account_providers(account_id,owner_user_id,instance_id,destination,target_sha256,audit_seq,audit_mac,mac) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET owner_user_id=excluded.owner_user_id,instance_id=excluded.instance_id,destination=excluded.destination,target_sha256=excluded.target_sha256,audit_seq=excluded.audit_seq,audit_mac=excluded.audit_mac,mac=excluded.mac",
			[
				row.account_id,
				row.owner_user_id,
				row.instance_id,
				row.destination,
				row.target_sha256,
				row.audit_seq,
				row.audit_mac,
				this.#sign(row),
			],
		);
		// What was stored must already count exactly as it was chosen.
		if (this.chosen(tx, ownerUserId, accountId).refusal !== null) refuse();
		return "chosen";
	}
	/**
	 * Takes back what a provider was chosen and allowed for, for every account, in the transaction that
	 * changes or deletes it. The caller has checked that `actor` may do that.
	 */
	forget(tx: SqlTransaction, instanceId: string, actor: AuditActor = HUB): void {
		this.#live();
		assertStoreTransaction(this.#store, tx);
		this.#consent.forget(tx, instanceId, actor);
		verifyScope.call(this.#audit, tx);
		for (const account of standingAccounts(this.#audit, tx, CHOICE, instanceId))
			this.#record(tx, actor, CLEARED, account, instanceId);
		tx.run("DELETE FROM main.ai_account_providers WHERE instance_id=?", [instanceId]);
	}
	/** Audits and announces a change by ids only and returns its entry, which the row then names. */
	#record(
		tx: SqlTransaction,
		actor: AuditActor,
		action: typeof CHOSEN | typeof CLEARED,
		account: string,
		instance: string,
	): AuditEntry {
		const at = integer(this.#clock.wallMs());
		appendAudit.call(this.#audit, tx, {
			id: newId(at),
			at,
			action,
			actor,
			refs: { account, instance },
		});
		announceAccountPolicies(this.#events, tx, account);
		return (
			tx.get<AuditEntry>(
				"SELECT audit_seq AS seq,audit_head AS mac FROM main.audit_meta WHERE singleton=1",
			) ?? refuse()
		);
	}
	/** What the screens show for one account, with each address looked up now. */
	async routing(peer: NativeDevicePeer, accountId: string): Promise<AccountRouting> {
		this.#live();
		if (!Ulid.safeParse(accountId).success) refuse("INVALID_REQUEST");
		const endpoints = this.#reading(peer, (tx, _scope, ownerUserId) => {
			if (!this.#account(tx, ownerUserId, accountId)) return [];
			// Only the choice and a permission that could count need their address.
			const held: string[] = [];
			this.#consent.standings(tx, ownerUserId, accountId, ({ instanceId }) => {
				const instance = this.#instance(tx, ownerUserId, instanceId);
				if (instance) held.push(instance.endpoint);
				return null;
			});
			this.#choice(tx, ownerUserId, accountId, ({ endpoint }) => {
				held.push(endpoint);
				return false;
			});
			return held;
		});
		const leads = await this.#lookup(endpoints);
		return this.#reading(peer, (tx, scope, ownerUserId): AccountRouting => {
			const known = accountGet.call(this.#accounts, tx, ownerUserId, accountId);
			if (!known) refuse("NOT_FOUND");
			const account = this.#account(tx, ownerUserId, accountId);
			const now = (instanceId: string): ProviderConsentTarget | null | undefined => {
				const instance = this.#instance(tx, ownerUserId, instanceId);
				if (!instance || !account) return null;
				return leads.has(instance.endpoint) ? located(account, instance, leads) : undefined;
			};
			const permissions = this.#consent.standings(tx, ownerUserId, accountId, (saved) =>
				now(saved.instanceId),
			);
			const choice = this.#choice(tx, ownerUserId, accountId, (seen) => {
				const target = now(seen.instanceId);
				// An address without an answer leaves the choice as it is.
				return target !== undefined && (target === null || !same(target, seen));
			});
			const chosen = choice.refusal === null ? choice.target : undefined;
			const drafts = chosen && this.#consent.autoDraft(scope, ownerUserId, accountId);
			return Object.freeze({
				accountId,
				revision: this.#newest(tx, accountId)?.seq ?? 0,
				providerId: chosen?.instanceId ?? null,
				refusal: choice.refusal,
				automatic: chosen !== undefined && drafts !== undefined && same(drafts, chosen),
				permissions: Object.freeze(
					permissions.map(({ instanceId, since, lapsed }) =>
						Object.freeze({ providerId: instanceId, since, lapsed }),
					),
				),
			});
		});
	}
	/** One transaction for a device of the owner's that may read. Nothing in it changes anything. */
	#reading<T>(
		peer: NativeDevicePeer,
		work: (tx: SqlTransaction, scope: WorkScope, ownerUserId: string) => T,
	): T {
		this.#live();
		return workWrite.call(this.#database, (scope: WorkScope) => {
			const tx = workSql.call(this.#database, scope);
			const { ownerUserId } = requirePeer.call(this.#authorizer, tx, peer, "read");
			return guarded(() => work(tx, scope, ownerUserId));
		}) as T;
	}
	lock(): void {
		this.#locked = true;
		this.#closing.abort();
		this.#consent.destroy();
	}
	toJSON(): string {
		return "[REDACTED]";
	}
}

/** Only a fixed refusal leaves: another error can name an address or a setting. */
function guarded<T>(work: () => T): T {
	try {
		return work();
	} catch (error) {
		throw error instanceof NativeAdminError ? error : new NativeAdminError();
	}
}
function captureChoice(input: unknown): AccountProviderChoice {
	try {
		const { accountId, instanceId, revision } = fields(input, [
			"accountId",
			"instanceId",
			"revision",
		]);
		return Object.freeze({
			accountId: Ulid.parse(accountId),
			instanceId: instanceId === null ? null : Ulid.parse(instanceId),
			revision: integer(revision),
		});
	} catch {
		return refuse("INVALID_REQUEST");
	}
}
type AccountPart = Pick<ProviderConsentTarget, "accountId" | "provider">;
/** The provider as the owner is shown it, for a place it leads to. */
const targetOf = (
	account: AccountPart,
	{ id, name, profile, endpoint, training }: ProviderInstance,
	destination: string,
): ProviderConsentTarget =>
	captureProviderConsentTarget({
		...account,
		instanceId: id,
		profileId: profile,
		providerName: name,
		endpoint,
		destination,
		training,
	});
/** The same for the place its address leads to now. Null if no content may go to it there. */
function located(
	account: AccountPart,
	instance: ProviderInstance,
	leads: Leads,
): ProviderConsentTarget | null {
	const { profile, endpoint, training } = instance;
	const destination = contentDestination(
		{ profileId: profile, endpoint, training },
		leads.get(endpoint) ?? refuse(),
	);
	return destination === undefined ? null : targetOf(account, instance, destination);
}
