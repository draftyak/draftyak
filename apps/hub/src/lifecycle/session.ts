import {
	type BigIntStats,
	lstatSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	type Stats,
	statSync,
} from "node:fs";
import path from "node:path";
import { inspect, types } from "node:util";
import type { IdentityProvider } from "@draftyak/extensions";
import type { HubMode } from "@draftyak/protocol/hub-runtime";
import type { InstanceLookup } from "../ai/instances/lookup.ts";
import { createPolicyInstances } from "../ai/instances/policy-instances.ts";
import {
	createNativeAiInstancesHandle,
	type NativeAiInstances,
	type NativeAiInstancesHandle,
} from "../ai/instances/service.ts";
import { createInstanceLookup, type InstanceLookupSource } from "../ai/instances/stored-lookup.ts";
import {
	createNativeAiProvidersHandle,
	type NativeAiProvidersHandle,
} from "../ai/providers/native.ts";
import type { AiProviderPool } from "../ai/providers/pool.ts";
import {
	createNativeDraftReadContext,
	type NativeDraftReadContext,
	type NativeDraftReads,
} from "../api/device/draft-context.ts";
import {
	createNativeOutboxReadContext,
	type NativeOutboxReadContext,
} from "../api/device/outbox-context.ts";
import { AuditChain } from "../audit/chain.ts";
import { accountPorts, type ChannelAccounts } from "../channels/account-ports.ts";
import {
	createNativeGmailSignInHandle,
	type NativeGmailSignInHandle,
} from "../channels/gmail/connection/native-sign-in.ts";
import type { GmailSignIn } from "../channels/gmail/connection/sign-in.ts";
import { EventLog } from "../events/log.ts";
import { singleOwnerIdentity } from "../extensions/free/identity.ts";
import {
	type ExtensionHost,
	type ExtensionLogEntry,
	startExtensions,
} from "../extensions/registry.ts";
import { dataMember, inertRecord, isPlainFunction } from "../extensions/values.ts";
import {
	createNativeDeviceAuthorityHandle,
	type NativeDeviceAuthority,
	type NativeDeviceAuthorityHandle,
} from "../identity/device-confirmation/session-authority.ts";
import { DeviceRegistry } from "../identity/devices.ts";
import { HubIdentity } from "../identity/hub-key.ts";
import { assertIdentityKept, HubKeyRotation } from "../identity/hub-key-rotation/rotation.ts";
import {
	createNativeApprovalsHandle,
	type NativeAccountApprovals,
	type NativeApprovalPorts,
	type NativeApprovalsHandle,
} from "../identity/native-account-approvals.ts";
import {
	createNativePairingWindowsHandle,
	type NativePairingWindows,
	type NativePairingWindowsHandle,
	nativePairingSas,
} from "../identity/pairing-windows.ts";
import { PinService } from "../identity/pin.ts";
import { nativeAppReleaseTrust } from "../installer/native-app-trust.ts";
import { WorkDatabase } from "../jobs/database.ts";
import { systemClock, type TimerClock } from "../kernel/clock.ts";
import {
	captureHubComposition,
	entryMigrations,
	type HubComposition,
} from "../kernel/composition.ts";
import { admitDataFolder, type DataFolder } from "../kernel/data-directory.ts";
import { MasterKey } from "../kernel/master-key.ts";
import { migrateHubStore, openHubStore } from "../kernel/namespaces.ts";
import { PluginActivationLifetime } from "../kernel/plugin-runtime-lifetime.ts";
import { cancelOutboxFromCli } from "../outbox/cancel-from-cli.ts";
import type { NativeOutboxCancellation, NativeProposalProviders } from "../outbox/propose.ts";
import type { SchedulerLoop } from "../outbox/scheduler-loop.ts";
import {
	createNativePluginRuntime,
	type NativeChannelHost,
	type NativePluginRuntime,
} from "../plugins/activation/runtime.ts";
import type { PluginActivations } from "../plugins/activation/service.ts";
import type { BundledPluginPin } from "../plugins/installer/index.ts";
import { BUNDLED_PLUGINS, type BundledPlugin } from "../plugins/installer/policy.ts";
import { rootDirectory } from "../plugins/installer/tree.ts";
import { openNativePluginRegistry, type PluginRegistry } from "../plugins/registry/index.ts";
import { pins as snapshotPins } from "../plugins/registry/values.ts";
import {
	createNativeBackupArtifactsHandle,
	type NativeBackupArtifacts,
	type NativeBackupArtifactsHandle,
} from "../recovery/backup-artifact-native.ts";
import { removeAbandonedBackupDeliveries } from "../recovery/backup-delivery-file.ts";
import {
	createNativeBackupImagesHandle,
	type NativeBackupImages,
	type NativeBackupImagesHandle,
	removeAbandonedBackupImages,
} from "../recovery/backup-image.ts";
import {
	createNativeBackupRecoveryHandle,
	type NativeBackupRecovery,
	type NativeBackupRecoveryHandle,
} from "../recovery/backup-recovery.ts";
import { HubStore } from "../store/store.ts";
import {
	createNativeMailServicesHandle,
	type NativeMailServices,
	type NativeMailServicesHandle,
} from "../sync/native-mail-services.ts";
import { startMaintenance } from "./maintenance.ts";
import { drainNativePlugins, type NativePluginSessionParts } from "./native-session-context.ts";
import { StartupRefusal } from "./preflight.ts";
import {
	type ComposedModule,
	composeModule,
	type HubSessionComposition,
} from "./session-composition.ts";
import type { HubLifecycle } from "./state.ts";

export type HubSessionErrorCode =
	| "SESSION_OPTIONS"
	| "SESSION_ACTIVE"
	| "SESSION_UNAVAILABLE"
	| "HUB_STATE_INCOMPLETE"
	| "FIRST_RUN_INTERRUPTED"
	| "UNLOCK_REFUSED"
	| "STORE_UNAVAILABLE"
	| "AUDIT_UNAVAILABLE"
	| "IDENTITY_UNAVAILABLE"
	| "IDENTITY_ROTATION_UNAVAILABLE"
	| "DEVICES_UNAVAILABLE"
	| "IDENTITY_PROVIDER_UNAVAILABLE"
	| "EXTENSIONS_UNAVAILABLE"
	| "PLUGINS_UNAVAILABLE"
	| "COMPOSITION_UNAVAILABLE"
	| "CLOSE_INCOMPLETE";

/** Fixed and content-free: no path, key material or cause is carried. */
export class HubSessionError extends Error {
	readonly code: HubSessionErrorCode;
	constructor(code: HubSessionErrorCode, message: string = code) {
		super(message);
		this.name = "HubSessionError";
		this.code = code;
	}
}

export interface HubSessionOptions {
	/** The canonical data folder: absolute, an existing directory and its own real path. */
	readonly folder: string;
	/** Absolute path of the pinned SQLite binding (`.node`). */
	readonly nativeBinding: string;
	/** Owned by the session from this call on: a failed open erases it, and so does close(). */
	readonly masterKey: MasterKey;
	readonly clock?: TimerClock;
	/** Gets the extensions' entries, and the hub's own under the module name `hub`. */
	readonly log?: (entry: ExtensionLogEntry) => void;
	/** Immutable native startup pins; no request or archive supplies this catalog. */
	readonly bundles?: readonly BundledPluginPin[];
	/** One optional module, made for this session alone. */
	readonly composition?: HubComposition;
	/** Where the module finds AI instances instead of among the session's own. */
	readonly instanceLookup?: InstanceLookup;
	/** The running hub's. With it the session does its daily maintenance while the hub is ready. */
	readonly lifecycle?: Pick<HubLifecycle, "state">;
}

/** The unlocked hub's services. JSON and inspection show none of them. */
export interface HubSession {
	readonly hubId: string;
	readonly hid: string;
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly identity: HubIdentity;
	/** The one PIN service for this store. */
	readonly pins: PinService;
	/** Native-only authority over this session's store, audit chain, identity and PIN service. */
	readonly devices: DeviceRegistry;
	/** The captured configured provider, or the native single-owner default; never grants rights. */
	readonly identityProvider: IdentityProvider;
	readonly extensions: ExtensionHost;
	/** Only on a session opened with a composition. */
	readonly composition?: HubSessionComposition;
	/** The configured native registry, after genuine bootstrap. Accepts no configuration arguments. */
	plugins(): Promise<PluginRegistry>;
	/** Account approvals bound to this original session. Accepts no configuration arguments. */
	accountApprovals(): NativeAccountApprovals;
	/** Authenticated saved drafts from this original session. Accepts no configuration arguments. */
	draftReads(): NativeDraftReads;
	/**
	 * Closes the extensions, locks device authority, the PIN service, the key rotation and identity, destroys
	 * the audit key, closes the store and erases the master key. Idempotent; a store close that fails is
	 * retried next call. A composed module closes before the audit key is destroyed, whether or not its
	 * close succeeds.
	 */
	close(): Promise<void>;
}

interface Settings {
	readonly folder: string;
	readonly nativeBinding: string;
	readonly masterKey: MasterKey;
	readonly clock: TimerClock;
	readonly log: HubSessionOptions["log"];
	readonly plugins: readonly BundledPlugin[];
	readonly bundles: readonly BundledPluginPin[] | undefined;
	readonly composition: HubComposition | undefined;
	readonly instanceLookup: InstanceLookup | undefined;
	readonly lifecycle: HubSessionOptions["lifecycle"];
}
interface Parts {
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly identity: HubIdentity;
	readonly pins: PinService;
	readonly devices: DeviceRegistry;
	readonly identityProvider: IdentityProvider;
	readonly extensions: ExtensionHost;
}

const DATABASE = "draftyak.db";
const SNAPSHOTS = "snapshots";
const NEVER_INITIALIZED =
	"Database was never initialized; remove this unused empty database before creating it again";
const AUDIT_INCOMPLETE =
	"Audit storage is missing or incomplete. Restore a valid backup; remove and recreate the database only if it was never used.";
// Without the database, any of these means a lost database rather than a first run.
const HUB_STATE =
	/^(?:draftyak\.db-(?:wal|shm|journal)|snapshots|mk\.recovery|plugins|plugin-data|\.backup-(?:image|delivery)-.+|ext-.+\.db(?:-wal|-shm|-journal)?)$/;
const AUDIT_TABLE =
	"SELECT 1 AS found FROM main.sqlite_schema WHERE type='table' AND name='audit_meta'";
const IDENTITY_TABLE =
	"SELECT 1 AS found FROM main.sqlite_schema WHERE type='table' AND name='hub_meta'";
const IDENTITY =
	"SELECT 1 AS found FROM main.hub_meta WHERE identity_wrapped IS NOT NULL OR statement_wrapped IS NOT NULL OR identity_cert IS NOT NULL";
/** A signed app release names its plugins itself. A hub without one has none unless it is given some. */
const RELEASE_BUNDLES: readonly BundledPluginPin[] | undefined =
	nativeAppReleaseTrust && Object.freeze([]);
const deriveKey = MasterKey.prototype.derive;
const destroyKey = MasterKey.prototype.destroy;
const closeStore = HubStore.prototype.close;
const assertStoreKey = HubStore.prototype.assertMasterKey;
const currentDevices = DeviceRegistry.prototype.currentState;
const deviceState = DeviceRegistry.prototype.state;
const verifyAudit = AuditChain.prototype.verify;
const destroyAudit = AuditChain.prototype.destroy;
const lockIdentity = HubIdentity.prototype.lock;
const lockPins = PinService.prototype.lock;
const lockRotation = HubKeyRotation.prototype.lock;
const lockDevices = DeviceRegistry.prototype.lock;
const closeRuntimeLifetime = PluginActivationLifetime.prototype.close;
const redacted = (): string => "[REDACTED]";
// One session per data folder in this process, from the start of its open until its store closes.
const live = new Set<string>();
// Stores that a failed open could not close; every later open retries them first.
const unclosed = new Set<{
	readonly store: HubStore | undefined;
	readonly admission: DataFolder;
}>();

interface NativeOwner {
	readonly config: Settings;
	readonly admission: DataFolder;
	readonly folderStat: BigIntStats;
	readonly parts: Parts;
	readonly rotation: HubKeyRotation;
	phase: "open" | "closing" | "closed";
	native?: NativePluginSessionParts;
	rootStat?: BigIntStats;
	runtimeLifetime?: PluginActivationLifetime;
	pluginRuntime?: NativePluginRuntime;
	pluginsPromise?: Promise<PluginRegistry>;
	/** What pluginsPromise resolved to, for a reader that can't wait. */
	registry?: PluginRegistry;
	approvals?: NativeApprovalsHandle;
	approvalsClosed: boolean;
	deviceAuthority?: NativeDeviceAuthorityHandle;
	deviceAuthorityClosed: boolean;
	draftReads?: NativeDraftReadContext;
	draftReadFacade?: NativeDraftReads;
	draftReadsClosed: boolean;
	outbox?: NativeOutboxReadContext;
	outboxClosed: boolean;
	pairingWindows?: NativePairingWindowsHandle;
	pairingWindowsClosed: boolean;
	gmailSignIn?: NativeGmailSignInHandle;
	gmailSignInClosed: boolean;
	recovery?: NativeBackupRecoveryHandle;
	recoveryClosed: boolean;
	artifacts?: NativeBackupArtifactsHandle;
	artifactsClosed: boolean;
	images?: NativeBackupImagesHandle;
	imagesClosed: boolean;
	aiInstances?: NativeAiInstancesHandle;
	aiInstancesClosed: boolean;
	aiProviders?: NativeAiProvidersHandle;
	readonly composed: ComposedModule | undefined;
	composedClosed: boolean;
	mailServices?: NativeMailServicesHandle;
	mailServicesClosed: boolean;
	maintenance?: SchedulerLoop;
	closePromise?: Promise<void>;
	stopped: boolean;
	drained: boolean;
	storeClosed: boolean;
}
// Only the original constructing factory registers a session. There is no exported proof mint.
const nativeOwners = new WeakMap<object, NativeOwner>();

function assertFolder(admission: DataFolder, folder: string, original: BigIntStats): void {
	admission.assertHeld();
	const stat = lstatSync(folder, { bigint: true });
	if (
		!stat.isDirectory() ||
		stat.ino === 0n ||
		stat.ino !== original.ino ||
		stat.dev !== original.dev ||
		realpathSync.native(folder) !== folder
	)
		throw new HubSessionError("PLUGINS_UNAVAILABLE");
}

function sessionOwner(session: unknown, phase: "open" | "held"): NativeOwner {
	const owner =
		session !== null && typeof session === "object" && !types.isProxy(session)
			? nativeOwners.get(session)
			: undefined;
	if (
		!owner ||
		(phase !== "open" && phase !== "held") ||
		owner.phase === "closed" ||
		owner.storeClosed ||
		(phase === "open" && owner.phase !== "open")
	)
		throw new HubSessionError("SESSION_UNAVAILABLE");
	assertFolder(owner.admission, owner.config.folder, owner.folderStat);
	if (phase === "open") assertStoreKey.call(owner.parts.store, owner.config.masterKey);
	return owner;
}

/** Checks the original unlocked session's admission without creating plugin state. */
export function assertHubSessionAdmission(session: unknown): void {
	try {
		sessionOwner(session, "open");
	} catch {
		throw new HubSessionError("SESSION_UNAVAILABLE");
	}
}

/** Original-session cleanup ownership only; this ledger grants no plugin authority. */
export function nativePluginRuntimeLifetime(session: unknown): PluginActivationLifetime {
	if (arguments.length !== 1) throw new HubSessionError("SESSION_UNAVAILABLE");
	const owner = sessionOwner(session, "open");
	owner.runtimeLifetime ??= new PluginActivationLifetime();
	if (owner.runtimeLifetime.closing) throw new HubSessionError("SESSION_UNAVAILABLE");
	return owner.runtimeLifetime;
}

/** Deep ownership check; held admission permits cleanup, never allocation or reopening. */
export function assertNativePluginRuntimeLifetimeOwner(
	session: unknown,
	expected: PluginActivationLifetime,
	phase: "open" | "held" = "open",
): void {
	if (arguments.length < 2 || arguments.length > 3)
		throw new HubSessionError("SESSION_UNAVAILABLE");
	const owner = sessionOwner(session, phase);
	if (
		!owner.runtimeLifetime ||
		owner.runtimeLifetime !== expected ||
		(phase === "open" && owner.runtimeLifetime.closing)
	)
		throw new HubSessionError("SESSION_UNAVAILABLE");
}

/** Internal assertion only: no service parts or proof object leave the original owner. */
export function assertNativeBackupRecoveryOwner(
	session: unknown,
	expectedHandle: NativeBackupRecoveryHandle,
): void {
	const owner = sessionOwner(session, "open");
	if (owner.recovery !== expectedHandle || owner.recoveryClosed)
		throw new HubSessionError("SESSION_UNAVAILABLE");
}

/** Deep consuming seam; the public Session shape and package runtime exports stay fixed. */
export function nativeBackupRecovery(session: unknown): NativeBackupRecovery {
	const owner = sessionOwner(session, "open");
	owner.recovery ??= createNativeBackupRecoveryHandle(
		session,
		owner.parts.store,
		owner.config.masterKey,
		owner.config.folder,
	);
	const facade = owner.recovery.get();
	assertNativeBackupRecoveryOwner(session, owner.recovery);
	return facade;
}

/** Deep consuming seam for the draft and outbox routes; the original Session closes the context. */
export function nativeOutboxContext(session: unknown): NativeOutboxReadContext {
	const owner = sessionOwner(session, "open");
	owner.outbox ??= createNativeOutboxReadContext(session as HubSession, owner.config.masterKey);
	return owner.outbox;
}

function pairingWindowsHandle(session: unknown): NativePairingWindowsHandle {
	const owner = sessionOwner(session, "open");
	owner.pairingWindows ??= createNativePairingWindowsHandle(
		session as HubSession,
		owner.config.masterKey,
	);
	return owner.pairingWindows;
}

/** Deep consuming seam; the original Session retains and drains the private handle. */
export async function nativePairingWindows(
	...arguments_: unknown[]
): Promise<NativePairingWindows> {
	try {
		if (arguments_.length !== 1) throw new HubSessionError("SESSION_UNAVAILABLE");
		const session = arguments_[0];
		const owner = sessionOwner(session, "open");
		const handle = pairingWindowsHandle(session);
		const facade = await handle.get();
		if (
			sessionOwner(session, "open") !== owner ||
			owner.pairingWindows !== handle ||
			owner.pairingWindowsClosed
		)
			throw new HubSessionError("SESSION_UNAVAILABLE");
		return facade;
	} catch {
		throw new HubSessionError("SESSION_UNAVAILABLE");
	}
}

/** What the approvals can't find in their own session. */
export interface NativeApprovalSources {
	/** What a send is compared with. Without it no send gets a challenge or an approval. */
	readonly proposals?: NativeProposalProviders | undefined;
	/** The channels whose accounts can be connected or disconnected. */
	readonly channels?: readonly ChannelAccounts[];
	/** How the hub runs. Without it a composed module's operations are refused. */
	readonly mode?: HubMode | undefined;
}
/**
 * Deep consuming seam for the start of the hub, which gives the approvals their sources. Only once,
 * and before anything else asks for them: they are built with what is there at their first use.
 */
export function startNativeApprovals(
	session: unknown,
	{ proposals, channels = [], mode }: NativeApprovalSources,
): NativeApprovalsHandle {
	const owner = sessionOwner(session, "open");
	if (owner.approvals) throw new HubSessionError("SESSION_UNAVAILABLE");
	owner.approvals = createNativeApprovalsHandle(
		session as HubSession,
		owner.config.masterKey,
		owner.config.clock,
		{ ...approvalPorts(session as HubSession, owner, channels), proposals, mode },
	);
	return owner.approvals;
}
/** Deep consuming seam; the original Session owns and drains its one set of approval services. */
export function nativeApprovals(session: unknown): NativeApprovalsHandle {
	const owner = sessionOwner(session, "open");
	owner.approvals ??= createNativeApprovalsHandle(
		session as HubSession,
		owner.config.masterKey,
		owner.config.clock,
		approvalPorts(session as HubSession, owner),
	);
	return owner.approvals;
}
/** All that the approvals get from the hub's other parts. */
function approvalPorts(
	session: HubSession,
	owner: NativeOwner,
	channels: readonly ChannelAccounts[] = [],
): NativeApprovalPorts {
	return {
		pairConfirmSas: nativePairingSas(session),
		providerInstances: createPolicyInstances({
			get: (db, ownerUserId, id) => nativeAiInstances(session).records.get(db, ownerUserId, id),
		}),
		...accountPorts(channels),
		// A provider that fails to end here is ended with the session, and may do nothing until then.
		providerWithdrawn: (accountId, instanceId) =>
			void owner.aiProviders?.pool.withdrawn(accountId, instanceId).catch(() => {}),
		...(owner.config.bundles && { plugins: () => nativePluginActivations(session) }),
		aiInstances: () => nativeAiInstances(session),
	};
}

function pluginRuntime(session: unknown): NativePluginRuntime {
	const owner = sessionOwner(session, "open");
	owner.pluginRuntime ??= createNativePluginRuntime(
		session,
		owner.config.masterKey,
		() => nativeApprovals(session).get().proposals,
		owner.config.log,
		{ "ai-provider": () => owner.aiProviders?.plugins },
	);
	return owner.pluginRuntime;
}
/** Deep consuming seam; the original Session's one plugin switch. Some refusals last until the next start. */
export async function nativePluginActivations(session: unknown): Promise<PluginActivations> {
	try {
		return await pluginRuntime(session).activations();
	} catch {
		throw new HubSessionError("PLUGINS_UNAVAILABLE");
	}
}
/**
 * Opens the plugins if nothing did yet, or tries again some time after that failed. It reads all of
 * the app's files, so what is being answered goes first.
 */
export function openNativePlugins(session: unknown): void {
	setImmediate(() => void nativePluginActivations(session).catch(() => undefined));
}
/** Deep consuming seam for the channels that connect accounts and start plugin processes for them. */
export function nativeChannelHost(session: unknown): NativeChannelHost {
	try {
		return pluginRuntime(session).channels();
	} catch {
		throw new HubSessionError("PLUGINS_UNAVAILABLE");
	}
}

/** Deep consuming seam; decisions about devices stay outside the public Session shape. */
export function nativeDeviceAuthority(session: unknown): NativeDeviceAuthority {
	const owner = sessionOwner(session, "open");
	owner.deviceAuthority ??= createNativeDeviceAuthorityHandle({
		admitted: () => {
			sessionOwner(session, "open");
			return session as HubSession;
		},
		masterKey: owner.config.masterKey,
		clock: owner.config.clock,
		codeOf: nativePairingSas(session as HubSession),
		capsule: () => nativeBackupRecovery(session).readCapsule(),
		windows: () => pairingWindowsHandle(session),
	});
	const facade = owner.deviceAuthority.get();
	if (sessionOwner(session, "open") !== owner || owner.deviceAuthorityClosed)
		throw new HubSessionError("SESSION_UNAVAILABLE");
	return facade;
}

/** Deep consuming seam; the original Session keeps the one Gmail sign-in and closes it. */
export function nativeGmailSignIn(session: unknown): GmailSignIn {
	const owner = sessionOwner(session, "open");
	owner.gmailSignIn ??= createNativeGmailSignInHandle(
		owner.parts,
		owner.config.masterKey,
		owner.config.clock,
	);
	return owner.gmailSignIn.get();
}

/** What the control channel of the hub's own computer takes from the original open session. */
export interface NativeHubControlParts {
	/** The owner-only folder that holds the single-hub lock. */
	readonly runPath: string;
	readonly clock: TimerClock;
	/** Withdraws one send without a device or a PIN; undefined for a message the hub doesn't know. */
	cancelOutbox(outboxId: string): NativeOutboxCancellation | undefined;
}
/** Deep consuming seam; it hands out no key, store or other service part. */
export function nativeHubControl(session: unknown): NativeHubControlParts {
	const { admission, config } = sessionOwner(session, "open");
	return Object.freeze({
		runPath: admission.runPath,
		clock: config.clock,
		cancelOutbox: (outboxId: string): NativeOutboxCancellation | undefined => {
			const { parts } = sessionOwner(session, "open");
			return cancelOutboxFromCli(parts, config.masterKey, config.clock, outboxId);
		},
	});
}

/** Deep consuming seam; the session opened it on a complete chain, and locks it when it closes. */
export function nativeHubKeyRotation(session: unknown): HubKeyRotation {
	return sessionOwner(session, "open").rotation;
}

/** Private association proof only; the cache comparison precedes key or Store work. */
export function assertNativeBackupArtifactsOwner(
	session: unknown,
	expected: NativeBackupArtifactsHandle,
): void {
	const owner =
		session !== null && typeof session === "object" && !types.isProxy(session)
			? nativeOwners.get(session)
			: undefined;
	if (!owner?.artifacts || owner.artifacts !== expected || owner.artifactsClosed)
		throw new HubSessionError("SESSION_UNAVAILABLE");
	sessionOwner(session, "open");
}

/** Deep consuming seam only; no package-root export or public Session field. */
export function nativeBackupArtifacts(session: unknown): NativeBackupArtifacts {
	const owner = sessionOwner(session, "open");
	owner.artifacts ??= createNativeBackupArtifactsHandle(session, owner.config.masterKey);
	const facade = owner.artifacts.get();
	assertNativeBackupArtifactsOwner(session, owner.artifacts);
	return facade;
}

/** Internal only; the original factory's exact cached handle owns all image resources. */
export function assertNativeBackupImagesOwner(
	session: unknown,
	expected: NativeBackupImagesHandle,
	phase: "open" | "held" = "open",
): void {
	const owner = sessionOwner(session, phase);
	if (!owner.images || owner.images !== expected || owner.imagesClosed)
		throw new HubSessionError("SESSION_UNAVAILABLE");
}
/** Deep native consumer seam; no public Session field or root runtime export. */
export function nativeBackupImages(session: unknown): NativeBackupImages {
	const owner = sessionOwner(session, "open");
	owner.images ??= createNativeBackupImagesHandle(
		session,
		owner.parts.store,
		owner.config.masterKey,
		owner.parts.audit,
		owner.config.folder,
		owner.config.nativeBinding,
		owner.config.composition?.entry,
	);
	const facade = owner.images.get();
	assertNativeBackupImagesOwner(session, owner.images);
	return facade;
}
/** Deep consuming seam only; no package-root export or public Session field. */
export function nativeMailServices(session: unknown): NativeMailServices {
	try {
		const owner = sessionOwner(session, "open");
		const { store, devices, audit } = owner.parts;
		owner.mailServices ??= createNativeMailServicesHandle(
			session,
			store,
			devices,
			audit,
			owner.config.clock,
		);
		const services = owner.mailServices.get();
		sessionOwner(session, "open");
		return services;
	} catch {
		throw new HubSessionError("SESSION_UNAVAILABLE");
	}
}
/** Deep consuming seam; the original Session owns the provider instances' store and closes it. */
export function nativeAiInstances(session: unknown): NativeAiInstances {
	const owner = sessionOwner(session, "open");
	const { composed, config } = owner;
	owner.aiInstances ??= createNativeAiInstancesHandle({
		admitted: () => sessionOwner(session, "open").parts,
		masterKey: config.masterKey,
		clock: config.clock,
		module: composed && {
			profiles: composed.services.registry,
			credentialKinds: composed.credentialKinds,
			lifecycle: composed.services.lifecycle,
		},
		plugins: config.plugins,
	});
	const facade = owner.aiInstances.get();
	if (sessionOwner(session, "open") !== owner || owner.aiInstancesClosed)
		throw new HubSessionError("SESSION_UNAVAILABLE");
	return facade;
}
/** What a module's lookup reads. It throws before the session is open and once it closes. */
function lookupSource(session: HubSession | undefined): InstanceLookupSource {
	if (!session) throw new HubSessionError("SESSION_UNAVAILABLE");
	const owner = sessionOwner(session, "open");
	const { store, devices } = owner.parts;
	return {
		store,
		instances: nativeAiInstances(session).records,
		owner: (db) => deviceState.call(devices, db).ownerUserId,
		plugins() {
			if (owner.registry) return owner.registry;
			// A new hub gets its owner after the open, and its plugins can't open without one. After a
			// failure each question tries once more.
			session.plugins().catch(() => {});
			throw new HubSessionError("PLUGINS_UNAVAILABLE");
		},
	};
}
/** Internal only: the held data folder, for the files that backup and recovery keep there. */
export function nativeBackupFolder(session: unknown): string {
	return sessionOwner(session, "open").config.folder;
}
/** Deep consuming seam; the original Session owns the live providers and ends them. */
export function nativeAiProviders(session: unknown): AiProviderPool {
	const owner = sessionOwner(session, "open");
	const { composed, config } = owner;
	const { providers: choices } = nativeApprovals(session).get();
	if (!choices) throw new HubSessionError("SESSION_UNAVAILABLE");
	owner.aiProviders ??= createNativeAiProvidersHandle({
		session: session as HubSession,
		database: nativeMailServices(session).database,
		masterKey: config.masterKey,
		clock: config.clock,
		instances: nativeAiInstances(session),
		choices,
		activations: () => nativePluginActivations(session),
		credentialKinds: composed?.credentialKinds,
		composed: composed?.services,
	});
	return owner.aiProviders.pool;
}
/** Deep consuming seam for a change of an instance, which ends what its live providers still do. */
export function endNativeAiProvider(session: unknown, instanceId: string): void {
	sessionOwner(session, "open").aiProviders?.pool.changed(instanceId);
}
/** Internal consuming seam only; not exported from the package root. */
export function nativePluginSession(
	session: unknown,
	phase: "open" | "held",
): NativePluginSessionParts {
	try {
		const owner = sessionOwner(session, phase);
		if (!owner.native) {
			if (phase !== "open" || !owner.config.bundles)
				throw new HubSessionError("PLUGINS_UNAVAILABLE");
			const state = currentDevices.call(owner.parts.devices);
			if (!state.bootstrapDone || state.ownerUserId === null)
				throw new HubSessionError("PLUGINS_UNAVAILABLE");
			const directory = path.join(owner.config.folder, "plugins");
			try {
				mkdirSync(directory, { mode: 0o700 });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			owner.rootStat = rootDirectory(directory);
			const database = new WorkDatabase(owner.parts.store);
			owner.native = Object.freeze({
				hub: owner.parts.identity.hid,
				store: owner.parts.store,
				database,
				devices: owner.parts.devices,
				audit: owner.parts.audit,
				events: new EventLog(database, () => owner.config.clock.wallMs()),
				directory,
				nativeBinding: owner.config.nativeBinding,
				plugins: owner.config.plugins,
				bundles: owner.config.bundles,
				clock: owner.config.clock,
			});
		}
		rootDirectory(owner.native.directory, owner.rootStat);
		return owner.native;
	} catch {
		throw new HubSessionError("PLUGINS_UNAVAILABLE");
	}
}

function erase(key: unknown): void {
	try {
		if (!types.isProxy(key) && key instanceof MasterKey) destroyKey.call(key);
	} catch {
		/* Only a real MasterKey holds bytes to erase. */
	}
}

function tryClose(store: HubStore): boolean {
	try {
		closeStore.call(store);
		return true;
	} catch {
		return false;
	}
}

/** A refused module can leave its migration running: tries the close for five more seconds. */
async function closeLater(store: HubStore, clock: TimerClock): Promise<boolean> {
	try {
		for (let wait = 0; wait < 50; wait++) {
			await clock.after(100);
			if (tryClose(store)) return true;
		}
	} catch {
		/* Without a timer the next open retries. */
	}
	return false;
}

/** The PIN service calls wallMs; the extension deadlines call monotonicMs and after. */
const usableClock = (clock: object): boolean =>
	["wallMs", "monotonicMs", "after"].every((name) =>
		isPlainFunction(dataMember(clock, name, "config")),
	);

/** The key handed over with the options, found without running any accessor. */
function offeredKey(options: unknown): unknown {
	if (options === null || typeof options !== "object" || types.isProxy(options)) return undefined;
	return Object.getOwnPropertyDescriptor(options, "masterKey")?.value;
}

function settings(options: unknown): Settings {
	const {
		folder,
		nativeBinding,
		masterKey,
		clock = systemClock,
		log,
		bundles,
		composition,
		instanceLookup,
		lifecycle,
	} = inertRecord(
		options,
		["folder", "nativeBinding", "masterKey"],
		["clock", "log", "bundles", "composition", "instanceLookup", "lifecycle"],
		"config",
	);
	if (
		types.isProxy(masterKey) ||
		!(masterKey instanceof MasterKey) ||
		typeof folder !== "string" ||
		!path.isAbsolute(folder) ||
		!lstatSync(folder).isDirectory() ||
		realpathSync.native(folder) !== folder ||
		typeof nativeBinding !== "string" ||
		!path.isAbsolute(nativeBinding) ||
		path.extname(nativeBinding) !== ".node" ||
		!statSync(nativeBinding).isFile() ||
		typeof clock !== "object" ||
		clock === null ||
		types.isProxy(clock) ||
		!usableClock(clock) ||
		(log !== undefined && (typeof log !== "function" || types.isProxy(log))) ||
		(instanceLookup !== undefined && !isPlainFunction(instanceLookup)) ||
		(lifecycle !== undefined &&
			(typeof lifecycle !== "object" || lifecycle === null || types.isProxy(lifecycle)))
	)
		throw new HubSessionError("SESSION_OPTIONS");
	const captured = composition === undefined ? undefined : captureHubComposition(composition);
	const plugins = Object.freeze([...BUNDLED_PLUGINS, ...(captured?.plugins ?? [])]);
	return {
		folder,
		nativeBinding,
		masterKey,
		clock: clock as TimerClock,
		log: log as Settings["log"],
		plugins,
		bundles: bundles === undefined ? RELEASE_BUNDLES : snapshotPins(bundles, plugins),
		composition: captured,
		instanceLookup: instanceLookup as Settings["instanceLookup"],
		lifecycle: lifecycle as Settings["lifecycle"],
	};
}

/** True for an existing database; a missing one is a first run only without other hub state. */
function existingDatabase(folder: string, filename: string): boolean {
	let stat: Stats;
	try {
		stat = lstatSync(filename);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		if (readdirSync(folder).some((name) => HUB_STATE.test(name.toLowerCase())))
			throw new HubSessionError("HUB_STATE_INCOMPLETE");
		return false;
	}
	if (stat.isFile() && stat.size === 0)
		throw new HubSessionError("FIRST_RUN_INTERRUPTED", NEVER_INITIALIZED);
	return true;
}

const notADatabase = (error: unknown): boolean =>
	error instanceof Error && (error as NodeJS.ErrnoException).code === "SQLITE_NOTADB";

/** A first run stores its identity right after its last migration, before anything else. */
const hasIdentity = (store: HubStore): boolean =>
	store.read((db) => db.get(IDENTITY_TABLE) && db.get(IDENTITY)) !== undefined;

/** The key rotation opens on a whole audit log only, so what it refuses may be the log's damage. */
function auditDamaged(store: HubStore, audit: AuditChain): boolean {
	try {
		store.read((db) => verifyAudit.call(audit, db));
		return false;
	} catch {
		return true;
	}
}

/** Logs a failure without any content. A sink that fails never stops the hub. */
function warn(log: Settings["log"], action: string): void {
	try {
		log?.(Object.freeze({ module: "hub", level: "warn", action, refs: Object.freeze({}) }));
	} catch {
		/* There is nowhere else to say it. */
	}
}

/** Removes old pre-upgrade copies. A failure is only logged, without content: the hub still opens. */
function expireSnapshots(store: HubStore, log: Settings["log"]): void {
	try {
		store.expireSnapshots();
	} catch {
		warn(log, "snapshots.expiry_failed");
	}
}

/** The handoff order before the store closes: extensions, devices, PINs, key rotation, identity, audit key. */
function stop(parts: Partial<Parts>, rotation: HubKeyRotation | undefined): boolean {
	let clean = true;
	try {
		parts.extensions?.close();
	} catch {
		clean = false;
	}
	if (parts.devices) lockDevices.call(parts.devices);
	if (parts.pins) lockPins.call(parts.pins);
	if (rotation) lockRotation.call(rotation);
	if (parts.identity) lockIdentity.call(parts.identity);
	if (parts.audit) destroyAudit.call(parts.audit);
	return clean;
}

function session(
	config: Settings,
	admission: DataFolder,
	folderStat: BigIntStats,
	parts: Parts,
	rotation: HubKeyRotation,
	composed: ComposedModule | undefined,
): HubSession {
	const { folder, masterKey } = config;
	const owner: NativeOwner = {
		config,
		admission,
		folderStat,
		parts,
		rotation,
		phase: "open",
		stopped: false,
		drained: false,
		approvalsClosed: false,
		deviceAuthorityClosed: false,
		draftReadsClosed: false,
		outboxClosed: false,
		pairingWindowsClosed: false,
		gmailSignInClosed: false,
		recoveryClosed: false,
		artifactsClosed: false,
		imagesClosed: false,
		aiInstancesClosed: false,
		composed,
		composedClosed: false,
		mailServicesClosed: false,
		storeClosed: false,
	};
	const close = (): Promise<void> => {
		if (owner.closePromise) return owner.closePromise;
		if (owner.phase === "closed") {
			owner.closePromise = Promise.resolve();
			return owner.closePromise;
		}
		owner.pluginRuntime?.save();
		owner.phase = "closing";
		const { promise: closing, resolve, reject } = Promise.withResolvers<void>();
		owner.closePromise = closing;
		const draining: Promise<void>[] = [];
		if (owner.maintenance) draining.push(owner.maintenance.stop());
		// First, so that no draft is still going out while the rest ends.
		if (owner.aiProviders) draining.push(owner.aiProviders.close());
		if (owner.runtimeLifetime) {
			try {
				draining.push(closeRuntimeLifetime.call(owner.runtimeLifetime));
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		const approvals = owner.approvals;
		const deviceAuthority = owner.deviceAuthority;
		const drafts = owner.draftReads;
		const outbox = owner.outbox;
		const recovery = owner.recovery;
		const pairingWindows = owner.pairingWindows;
		const gmailSignIn = owner.gmailSignIn;
		const images = owner.images;
		const artifacts = owner.artifacts;
		const mail = owner.mailServices;
		const aiInstances = owner.aiInstances;
		if (drafts && !owner.draftReadsClosed) {
			try {
				drafts.beginClose();
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		if (outbox && !owner.outboxClosed) {
			try {
				outbox.close();
			} catch {
				// Refused from here on; the drain below repeats the cleanup.
			}
		}
		if (artifacts && !owner.artifactsClosed) {
			try {
				artifacts.beginClose();
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		if (images && !owner.imagesClosed) {
			try {
				images.beginClose();
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		if (aiInstances && !owner.aiInstancesClosed) {
			try {
				aiInstances.beginClose();
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		if (deviceAuthority && !owner.deviceAuthorityClosed) {
			try {
				deviceAuthority.beginClose();
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		if (mail && !owner.mailServicesClosed) {
			try {
				mail.beginClose();
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		if (pairingWindows && !owner.pairingWindowsClosed) {
			try {
				pairingWindows.beginClose();
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		if (gmailSignIn && !owner.gmailSignInClosed) {
			try {
				gmailSignIn.beginClose();
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		if (recovery && !owner.recoveryClosed) {
			try {
				recovery.beginClose();
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		if (approvals && !owner.approvalsClosed) {
			try {
				approvals.beginClose();
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		if (owner.native && !owner.drained) {
			try {
				draining.push(
					drainNativePlugins(result).then(() => {
						owner.drained = true;
					}),
				);
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		if (drafts && !owner.draftReadsClosed) {
			try {
				draining.push(
					drafts.close().then(() => {
						owner.draftReadsClosed = true;
					}),
				);
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		if (outbox && !owner.outboxClosed) {
			// A request that is still running has unwound before this microtask.
			draining.push(
				Promise.resolve().then(() => {
					outbox.close();
					owner.outboxClosed = true;
				}),
			);
		}
		if (approvals && !owner.approvalsClosed) {
			try {
				draining.push(
					approvals.close().then(() => {
						owner.approvalsClosed = true;
					}),
				);
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		if (deviceAuthority && !owner.deviceAuthorityClosed) {
			try {
				draining.push(
					deviceAuthority.close().then(() => {
						owner.deviceAuthorityClosed = true;
					}),
				);
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		if (recovery && !owner.recoveryClosed) {
			try {
				draining.push(
					recovery.close().then(() => {
						owner.recoveryClosed = true;
					}),
				);
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		if (pairingWindows && !owner.pairingWindowsClosed) {
			try {
				draining.push(
					pairingWindows.close().then(() => {
						owner.pairingWindowsClosed = true;
					}),
				);
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		if (gmailSignIn && !owner.gmailSignInClosed) {
			try {
				draining.push(
					gmailSignIn.close().then(() => {
						owner.gmailSignInClosed = true;
					}),
				);
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		if (artifacts && !owner.artifactsClosed) {
			try {
				draining.push(
					artifacts.close().then(() => {
						owner.artifactsClosed = true;
					}),
				);
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		if (images && !owner.imagesClosed) {
			try {
				draining.push(
					images.close().then(() => {
						owner.imagesClosed = true;
					}),
				);
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		if (mail && !owner.mailServicesClosed) {
			try {
				draining.push(
					mail.close().then(() => {
						owner.mailServicesClosed = true;
					}),
				);
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		if (aiInstances && !owner.aiInstancesClosed) {
			try {
				draining.push(
					aiInstances.close().then(() => {
						owner.aiInstancesClosed = true;
					}),
				);
			} catch {
				draining.push(Promise.reject(new HubSessionError("CLOSE_INCOMPLETE")));
			}
		}
		let clean = true;
		if (!owner.stopped) {
			owner.stopped = true;
			try {
				// A composed module still writes audited changes while it closes.
				clean = stop(composed ? { ...parts, audit: undefined } : parts, rotation);
			} catch {
				clean = false;
			}
		}
		if (composed && !owner.composedClosed) {
			draining.push(
				composed.close().then(() => {
					destroyAudit.call(parts.audit);
					owner.composedClosed = true;
				}),
			);
		}
		const finish = (): void => {
			if (!owner.storeClosed) {
				if (!tryClose(parts.store)) throw new HubSessionError("CLOSE_INCOMPLETE");
				owner.storeClosed = true;
			}
			admission.release();
			owner.phase = "closed";
			live.delete(folder);
			if (!clean) throw new HubSessionError("CLOSE_INCOMPLETE");
		};
		const settle = (drained: boolean): void => {
			try {
				if (!drained) throw new HubSessionError("CLOSE_INCOMPLETE");
				finish();
				resolve();
			} catch {
				reject(new HubSessionError("CLOSE_INCOMPLETE"));
			} finally {
				erase(masterKey);
			}
		};
		if (draining.length > 0) {
			void Promise.allSettled(draining).then((outcomes) => {
				settle(outcomes.every((outcome) => outcome.status === "fulfilled"));
			});
		} else {
			// Keep the genuine busy-store refusal synchronous, even though completion is awaitable.
			settle(true);
		}
		void closing.catch(() => {
			if (owner.closePromise === closing) owner.closePromise = undefined;
		});
		return closing;
	};
	let failureLogged = false;
	/** Logged once for a session, and not while it closes. */
	const failedToOpen = (): HubSessionError => {
		if (!failureLogged && owner.phase === "open") {
			failureLogged = true;
			warn(config.log, "plugins.open_failed");
		}
		return new HubSessionError("PLUGINS_UNAVAILABLE");
	};
	const plugins = (...arguments_: unknown[]): Promise<PluginRegistry> => {
		if (arguments_.length !== 0 || owner.phase !== "open")
			return Promise.reject(new HubSessionError("PLUGINS_UNAVAILABLE"));
		try {
			const state = currentDevices.call(parts.devices);
			// Nothing has failed in a hub that has no plugins or no owner yet.
			if (!config.bundles || !state.bootstrapDone || state.ownerUserId === null)
				return Promise.reject(new HubSessionError("PLUGINS_UNAVAILABLE"));
			nativePluginSession(result, "open");
		} catch {
			return Promise.reject(failedToOpen());
		}
		if (!owner.pluginsPromise) {
			let opening: Promise<PluginRegistry>;
			try {
				opening = openNativePluginRegistry(result);
			} catch {
				return Promise.reject(failedToOpen());
			}
			const pending = opening.then(
				(registry) => {
					owner.registry = registry;
					return registry;
				},
				() => {
					throw failedToOpen();
				},
			);
			owner.pluginsPromise = pending;
			void pending.catch(() => {
				if (owner.pluginsPromise === pending) owner.pluginsPromise = undefined;
			});
		}
		return owner.pluginsPromise;
	};
	const accountApprovals = (...arguments_: unknown[]): NativeAccountApprovals => {
		try {
			if (arguments_.length !== 0) throw new HubSessionError("SESSION_UNAVAILABLE");
			return nativeApprovals(result).get().accounts;
		} catch {
			throw new HubSessionError("SESSION_UNAVAILABLE");
		}
	};
	const draftReads = (...arguments_: unknown[]): NativeDraftReads => {
		try {
			if (arguments_.length !== 0) throw new HubSessionError("SESSION_UNAVAILABLE");
			sessionOwner(result, "open");
			owner.draftReads ??= createNativeDraftReadContext(result, masterKey);
			const child = owner.draftReads;
			if (!owner.draftReadFacade) {
				const facade: NativeDraftReads = {
					get(peer, id) {
						sessionOwner(result, "open");
						const value = child.get(peer, id);
						sessionOwner(result, "open");
						return value;
					},
					history(peer, id, afterRev, limit) {
						sessionOwner(result, "open");
						const value = child.history(peer, id, afterRev, limit);
						sessionOwner(result, "open");
						return value;
					},
				};
				owner.draftReadFacade = Object.freeze(facade);
			}
			sessionOwner(result, "open");
			return owner.draftReadFacade;
		} catch {
			throw new HubSessionError("SESSION_UNAVAILABLE");
		}
	};
	const { identity } = parts;
	const result = {
		hubId: identity.hubId,
		hid: identity.hid,
		...parts,
		...(composed ? { composition: composed.services } : {}),
		plugins,
		accountApprovals,
		draftReads,
		close,
	};
	nativeOwners.set(result, owner);
	Object.defineProperty(result, "toJSON", { value: redacted });
	Object.defineProperty(result, inspect.custom, { value: redacted });
	const { clock, log, lifecycle } = config,
		{ store, audit } = parts;
	if (lifecycle) owner.maintenance = startMaintenance({ lifecycle, clock, store, audit, log });
	return Object.freeze(result);
}

/**
 * Opens the hub in its data folder and owns the master key from the call on. A missing database is
 * created only in a folder without other hub state, and an existing one is never created again. A
 * missing or unreadable schema file refuses before a database is created or opened. An interrupted
 * first run or a wrong key refuses before any migration, deletes nothing and creates no identity.
 * Reopening a hub first removes copies older than seven days from `snapshots/`. An upgrade, also one
 * of a composition's own schema, then copies the existing database there once, before its first
 * change; a failed copy refuses. A damaged audit log refuses, and so does an identity that doesn't
 * end its own rotations: nothing can finish or undo those. One that is gone after a rotation is never
 * replaced by a new one. A composition is composed last, under the folder's lock; if it fails or takes
 * longer than ten seconds, so does the open.
 */
export async function openHubSession(options: HubSessionOptions): Promise<HubSession> {
	const offered = offeredKey(options);
	let config: Settings;
	try {
		config = settings(options);
	} catch {
		erase(offered);
		throw new HubSessionError("SESSION_OPTIONS");
	}
	const { folder, nativeBinding, masterKey, clock, log, composition } = config;
	for (const pending of unclosed)
		if (!pending.store || tryClose(pending.store)) {
			try {
				pending.admission.release();
				unclosed.delete(pending);
			} catch {
				/* Retain the original admission for retry. */
			}
		}
	if (live.has(folder) || unclosed.size > 0) {
		erase(masterKey);
		throw new HubSessionError(live.has(folder) ? "SESSION_ACTIVE" : "STORE_UNAVAILABLE");
	}
	live.add(folder);
	let code: HubSessionErrorCode = "STORE_UNAVAILABLE";
	let store: HubStore | undefined,
		audit: AuditChain | undefined,
		identity: HubIdentity | undefined,
		pins: PinService | undefined,
		rotation: HubKeyRotation | undefined,
		devices: DeviceRegistry | undefined,
		extensions: ExtensionHost | undefined,
		composed: ComposedModule | undefined,
		admission: DataFolder | undefined,
		opened: HubSession | undefined;
	try {
		// Authenticate the offered native key before admission creates any filesystem state.
		const checkedKey = deriveKey.call(masterKey, "db");
		checkedKey.fill(0);
		try {
			admission = admitDataFolder(folder, { nativeBinding });
		} catch (error) {
			throw new HubSessionError(
				error instanceof StartupRefusal && error.code === "DATA_DIR_LOCKED"
					? "SESSION_ACTIVE"
					: "STORE_UNAVAILABLE",
			);
		}
		const folderStat = lstatSync(folder, { bigint: true });
		assertFolder(admission, folder, folderStat);
		const filename = path.join(folder, DATABASE);
		const existing = existingDatabase(folder, filename);
		try {
			store = openHubStore(
				{ filename, nativeBinding, masterKey, create: !existing },
				entryMigrations(composition?.entry),
			);
		} catch (error) {
			throw new HubSessionError(notADatabase(error) ? "UNLOCK_REFUSED" : "STORE_UNAVAILABLE");
		}
		// Checked before migrating: the refused migration would still write its bookkeeping tables.
		if (existing && !store.read((db) => db.get(AUDIT_TABLE)))
			throw new HubSessionError("FIRST_RUN_INTERRUPTED", AUDIT_INCOMPLETE);
		const snapshots = { directory: path.join(folder, SNAPSHOTS), create: true, clock };
		// An interrupted first run has no identity yet, and nothing worth a copy.
		const established = existing && hasIdentity(store);
		if (established) {
			store.enableSnapshots(snapshots);
			// Before migrating: an upgrade may need their room, and a refused one must not keep them.
			expireSnapshots(store, log);
		}
		// The same goes for what a crash left of a backup: the folder is held and nothing has started.
		removeAbandonedBackupImages(folder);
		removeAbandonedBackupDeliveries(folder);
		await store.upgrade(async (upgrading) => {
			await migrateHubStore(upgrading);
			if (!composition) return;
			// Here and not in compose(), so that one copy covers the module's own files too.
			code = "COMPOSITION_UNAVAILABLE";
			await upgrading.migrate(composition.entry.namespace);
			code = "STORE_UNAVAILABLE";
		});
		assertFolder(admission, folder, folderStat);
		// Every session can then remove its copies, and keeps one before any later migration.
		if (!established) store.enableSnapshots(snapshots);
		const auditKey = deriveKey.call(masterKey, "audit");
		try {
			audit = new AuditChain(auditKey, clock);
		} finally {
			auditKey.fill(0);
		}
		code = "IDENTITY_UNAVAILABLE";
		assertIdentityKept(store);
		identity = await HubIdentity.loadOrCreate(store, masterKey);
		pins = new PinService(store, audit, clock);
		code = "IDENTITY_ROTATION_UNAVAILABLE";
		try {
			rotation = new HubKeyRotation(store, masterKey, audit, { clock });
		} catch {
			throw new HubSessionError(auditDamaged(store, audit) ? "AUDIT_UNAVAILABLE" : code);
		}
		code = "DEVICES_UNAVAILABLE";
		devices = new DeviceRegistry(store, audit, pins, { identity, clock });
		code = "EXTENSIONS_UNAVAILABLE";
		extensions = await startExtensions({
			dataDirectory: folder,
			nativeBinding,
			masterKey,
			clock,
			log,
		});
		code = "IDENTITY_PROVIDER_UNAVAILABLE";
		const identityProvider = extensions.providers("identity")[0] ?? singleOwnerIdentity(devices);
		if (composition) {
			code = "COMPOSITION_UNAVAILABLE";
			// The extensions can have taken a while to start.
			assertFolder(admission, folder, folderStat);
			composed = await composeModule(composition, {
				store,
				audit,
				devices,
				pins,
				masterKey,
				clock,
				lookup:
					config.instanceLookup ??
					createInstanceLookup(composition.credentialKinds, () => lookupSource(opened)),
			});
		}
		assertFolder(admission, folder, folderStat);
		opened = session(
			config,
			admission,
			folderStat,
			{ store, audit, identity, pins, devices, identityProvider, extensions },
			rotation,
			composed,
		);
		// The module's lookup can't wait for the plugins, so they start to open now. A failure is
		// logged, and the next question tries again.
		if (composed && !config.instanceLookup) opened.plugins().catch(() => {});
		return opened;
	} catch (error) {
		stop({ extensions, devices, pins, identity }, rotation);
		if (composed) await composed.close();
		stop({ audit }, undefined);
		let closed = !store || tryClose(store);
		erase(masterKey);
		if (store && !closed && composition) closed = await closeLater(store, clock);
		if (!closed && admission) unclosed.add({ store, admission });
		else if (admission) {
			try {
				admission.release();
			} catch {
				unclosed.add({ store, admission });
			}
		}
		live.delete(folder);
		throw error instanceof HubSessionError ? error : new HubSessionError(code);
	}
}
