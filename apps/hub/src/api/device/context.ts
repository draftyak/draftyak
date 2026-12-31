import { finished } from "node:stream/promises";
import type { TLSSocket } from "node:tls";
import { types } from "node:util";
import {
	type BootstrapRequest,
	type DeviceStatus,
	SendReview,
} from "@draftyak/protocol/device-api";
import type { DeviceCapability } from "@draftyak/protocol/entities/device";
import type { HubMode } from "@draftyak/protocol/hub-runtime";
import { createAiInstanceAdmin } from "../../ai/instances/admin.ts";
import { Authorizer, type RouteGrant } from "../../authz/authorizer.ts";
import { AuthzError } from "../../authz/errors.ts";
import { type NativeDevicePeer, NativeDeviceTls } from "../../authz/native-peer.ts";
import { dispatchGmailRelay, isGmailRelay } from "../../channels/gmail/connection/flow-routes.ts";
import {
	createDeviceConnections,
	type DeviceConnections,
} from "../../identity/device-events/connections.ts";
import {
	type EventRetention,
	startEventRetention,
} from "../../identity/device-events/retention.ts";
import { createDeviceRouteGate, type DeviceRouteGate } from "../../identity/device-routes/gate.ts";
import type { DeviceGrant } from "../../identity/devices.ts";
import { DevicePairingAuthority } from "../../identity/devices-pairing.ts";
import {
	createPendingAdminService,
	type PendingAdminService,
} from "../../identity/pending-admin/service.ts";
import { type ControlChannel, ControlChannelError } from "../../kernel/control.ts";
import { MasterKey } from "../../kernel/master-key.ts";
import {
	type ChannelServices,
	type ChannelServicesOptions,
	createChannelServices,
} from "../../lifecycle/channel-services.ts";
import { openHubControl } from "../../lifecycle/hub-control.ts";
import {
	createNativeRuntimeState,
	type NativeRuntimeState,
} from "../../lifecycle/native-runtime-state.ts";
import {
	createSendPath,
	type SendPath,
	SendPathError,
	type SendPathOptions,
} from "../../lifecycle/send-path.ts";
import {
	assertHubSessionAdmission,
	endNativeAiProvider,
	type HubSession,
	type HubSessionOptions,
	nativeAiInstances,
	nativeDeviceAuthority,
	nativeGmailSignIn,
	nativePairingWindows,
	openHubSession,
	openNativePlugins,
	startNativeApprovals,
} from "../../lifecycle/session.ts";
import {
	createNativeProposalProviders,
	type NativeProposalProviderSet,
} from "../../outbox/proposal-providers.ts";
import type { SchedulerStatus } from "../../outbox/scheduler-loop.ts";
import { RECOVERY_CAPSULE_V1 } from "../../recovery/backup-capsule.ts";
import { enrollFirstRecoveryCode } from "../../recovery/first-enrollment.ts";
import { RecoveryError } from "../../recovery/recovery-code.ts";
import type { NativeHttpOperation, NativeHttpResponse } from "../native-http.ts";
import { createNativeApiRouter, type NativeApiRouter } from "../router.ts";
import { dispatchAdminDeviceRequest, isAdminDeviceRequest } from "./admin-routes.ts";
import { dispatchAuthorityDeviceRequest, isAuthorityDeviceRequest } from "./authority-routes.ts";
import {
	type NativeDraftingContext,
	type OpenNativeDraftingSources,
	openNativeDrafting,
} from "./drafting-context.ts";
import { createNativeEventWebSocket, type NativeEventWebSocket } from "./events-websocket.ts";
import {
	captureNativeOutboxFooterPolicy,
	createNativeOutboxReadContext,
	type NativeOutboxFooterPolicy,
	type NativeOutboxReadContext,
} from "./outbox-context.ts";
import { namesDeviceListener } from "./pairing-gate.ts";
import { openPairingListeners, type PairingListeners } from "./pairing-listeners.ts";
import {
	attachNativeDeviceHttp,
	type NativeDeviceRequest,
	type NativeDeviceRouteResult,
	nativeDeviceStatusRoute,
} from "./routes.ts";

/** Captured native startup DATA; requests cannot select the upstream mode. */
export interface NativeDeviceApiConfig {
	readonly testUpstreams: boolean;
	/** Explicit native startup choice; absent policy never supplies proposal facts. */
	readonly footerPolicy?: NativeOutboxFooterPolicy;
	/** Hosting choice captured by native construction, never selected by a request. */
	readonly runtimeMode?: HubMode;
	/** The release that `draftyak status` names. Without it the hub opens no control channel. */
	readonly version?: string;
}

export interface NativeDeviceEndpoint {
	readonly address: "127.0.0.1";
	readonly port: number;
	readonly hid: string;
}

/** Owns one original session and its real device listener. */
export interface NativeDeviceContext {
	readonly endpoint: NativeDeviceEndpoint;
	requirePeerRoute(
		peer: NativeDevicePeer,
		route: string,
		operation?: { readonly kind?: string; readonly preset?: string },
	): RouteGrant;
	requirePeerDevice(peer: NativeDevicePeer, capability: DeviceCapability): DeviceGrant;
	requirePeerKind(peer: NativeDevicePeer, kind: string): DeviceGrant;
	close(): Promise<void>;
}

export interface NativeDeviceMountedRegistration {
	readonly status: typeof nativeDeviceStatusRoute;
	readonly eventsUpgrade: boolean;
}

export interface NativeDeviceApiContext extends NativeDeviceContext {
	/** Whether the hub has an owner and opened without taking the recovery code of this start. */
	readonly recoveryCodeIgnored: boolean;
	/** Reports the live listener's selected bindings. Peer access uses requirePeerRoute. */
	mountedRegistration(): NativeDeviceMountedRegistration;
	/**
	 * Starts sending approved items, once for this session. close() ends it before the session.
	 * Every item is checked with this hub's own facts, so without a footer policy it refuses.
	 */
	startSending(options: Omit<SendPathOptions, "session" | "masterKey" | "providers">): SendPath;
	/** Starts what the channels do in the background, under the same conditions. */
	startServices(options: Omit<ChannelServicesOptions, "session" | "masterKey">): ChannelServices;
}

export type NativeDeviceContextErrorCode =
	| "CONTEXT_OPTIONS"
	| "CONTEXT_UNAVAILABLE"
	| "OPEN_REFUSED"
	| "OPEN_INCOMPLETE"
	| "RECOVERY_CODE_REFUSED"
	| "CLOSE_INCOMPLETE";

/** Fixed errors carry no service, socket, path or underlying diagnostic. */
export class NativeDeviceContextError extends Error {
	readonly code: NativeDeviceContextErrorCode;
	constructor(code: NativeDeviceContextErrorCode) {
		super(code);
		this.name = "NativeDeviceContextError";
		this.code = code;
	}
}

interface Owner {
	phase: "opening" | "open" | "closing" | "closed";
	session?: HubSession;
	authorizer?: Authorizer;
	gate?: DeviceRouteGate;
	/** After committing a revocation, call `recheck` to end that device's connections at once. */
	connections?: DeviceConnections;
	retention?: EventRetention;
	control?: ControlChannel;
	listener?: NativeDeviceTls;
	pairingListeners?: PairingListeners;
	endpoint?: NativeDeviceEndpoint;
	sidecar?: DevicePairingAuthority;
	outbox?: NativeOutboxReadContext;
	admin?: PendingAdminService;
	runtime?: NativeRuntimeState;
	drafting?: NativeDraftingContext;
	api?: NativeApiRouter;
	events?: NativeEventWebSocket;
	sending?: SendPath;
	services?: ChannelServices;
	/** What approvals and sends are checked with. It outlives both. */
	facts?: NativeProposalProviderSet;
	eventsClosed: boolean;
	listenerClose?: Promise<void>;
	listenerClosed: boolean;
	sessionClosed: boolean;
	readonly pending: Set<Promise<unknown>>;
	closing?: Promise<void>;
}

interface NativeApiStartup {
	readonly masterKey: MasterKey | undefined;
	readonly secret: Uint8Array | undefined;
	readonly recoveryCode: Uint8Array | undefined;
	readonly config: NativeDeviceApiConfig;
	readonly drafting: OpenNativeDraftingSources | undefined;
}

const NOT_STARTED: SchedulerStatus = Object.freeze({
	state: "new",
	schedulingAvailable: false,
	lastTickWall: null,
});
const BOOTSTRAP_SECRET_BYTES = 16;
const failedOpens = new WeakMap<object, Owner>();
const closeListener = NativeDeviceTls.prototype.close;
const closeSidecar = DevicePairingAuthority.prototype.close;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const secretByteLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")?.get;
const fillSecret = Uint8Array.prototype.fill;
const setSecret = Uint8Array.prototype.set;

function unavailable(): never {
	throw new NativeDeviceContextError("CONTEXT_UNAVAILABLE");
}

function admitted(owner: Owner): { session: HubSession; authorizer: Authorizer } {
	if (owner.phase !== "open" || !owner.session || !owner.authorizer) return unavailable();
	try {
		assertHubSessionAdmission(owner.session);
	} catch {
		return unavailable();
	}
	return { session: owner.session, authorizer: owner.authorizer };
}

function closeOwner(owner: Owner): Promise<void> {
	if (owner.closing) return owner.closing;
	if (owner.phase === "closed") return Promise.resolve();
	owner.phase = "closing";
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	owner.closing = promise;
	const run = async (): Promise<void> => {
		// Takes no more requests from here on; the one it may be serving still needs the session.
		const controlClosed = owner.control?.close();
		owner.retention?.close();
		owner.connections?.close();
		// First: an approval that finishes while something else closes would be answered as failed.
		await owner.admin?.close();
		// Before the listener and the session: a request that waits for a provider ends with it.
		await owner.drafting?.close();
		if (owner.events && !owner.eventsClosed) {
			await owner.events.close();
			owner.eventsClosed = true;
		}
		if (owner.sidecar) closeSidecar.call(owner.sidecar);
		await Promise.all([owner.services?.close(), owner.sending?.close()]);
		owner.facts?.close();
		owner.outbox?.close();
		if (owner.runtime) await owner.runtime.close();
		await owner.pairingListeners?.close();
		if (owner.listener && !owner.listenerClosed) {
			// The listener caches its first close. Its rejection cannot be retried as progress.
			owner.listenerClose ??= closeListener.call(owner.listener);
			await owner.listenerClose;
			owner.listenerClosed = true;
		}
		await Promise.allSettled([...owner.pending]);
		await controlClosed;
		if (owner.session && !owner.sessionClosed) {
			await owner.session.close();
			owner.sessionClosed = true;
		}
		owner.phase = "closed";
	};
	void run().then(resolve, () => reject(new NativeDeviceContextError("CLOSE_INCOMPLETE")));
	void promise.catch(() => {
		if (owner.closing === promise) owner.closing = undefined;
	});
	return promise;
}

/** Retries only the actual cleanup retained by an unsuccessful constructing call. */
export function closeFailedNativeDeviceContext(error: unknown): Promise<void> {
	const owner =
		error !== null && typeof error === "object" && !types.isProxy(error)
			? failedOpens.get(error)
			: undefined;
	if (!owner) return Promise.reject(new NativeDeviceContextError("CONTEXT_UNAVAILABLE"));
	return closeOwner(owner).then(() => {
		failedOpens.delete(error as object);
	});
}

function startupConfig(value: NativeDeviceApiConfig): NativeDeviceApiConfig {
	if (
		value === null ||
		typeof value !== "object" ||
		types.isProxy(value) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
		!Object.isFrozen(value)
	)
		throw new NativeDeviceContextError("CONTEXT_OPTIONS");
	const keys = Reflect.ownKeys(value);
	if (
		keys.length < 1 ||
		keys.length > 4 ||
		keys.some(
			(key) =>
				key !== "testUpstreams" &&
				key !== "footerPolicy" &&
				key !== "runtimeMode" &&
				key !== "version",
		)
	)
		throw new NativeDeviceContextError("CONTEXT_OPTIONS");
	const slot = Object.getOwnPropertyDescriptor(value, "testUpstreams");
	if (!slot?.enumerable || !Object.hasOwn(slot, "value") || typeof slot.value !== "boolean")
		throw new NativeDeviceContextError("CONTEXT_OPTIONS");
	const captured: {
		testUpstreams: boolean;
		footerPolicy?: NativeOutboxFooterPolicy;
		runtimeMode?: HubMode;
		version?: string;
	} = { testUpstreams: slot.value };
	const footer = Object.getOwnPropertyDescriptor(value, "footerPolicy");
	if (footer) {
		if (!footer.enumerable || !("value" in footer))
			throw new NativeDeviceContextError("CONTEXT_OPTIONS");
		try {
			captured.footerPolicy = captureNativeOutboxFooterPolicy(footer.value);
		} catch {
			throw new NativeDeviceContextError("CONTEXT_OPTIONS");
		}
	}
	const mode = Object.getOwnPropertyDescriptor(value, "runtimeMode");
	if (mode) {
		if (!mode.enumerable || !Object.hasOwn(mode, "value"))
			throw new NativeDeviceContextError("CONTEXT_OPTIONS");
		const nativeMode: unknown = mode.value;
		if (nativeMode !== "sidecar" && nativeMode !== "service")
			throw new NativeDeviceContextError("CONTEXT_OPTIONS");
		captured.runtimeMode = nativeMode;
	}
	const version = Object.getOwnPropertyDescriptor(value, "version");
	if (version) {
		if (!version.enumerable || typeof version.value !== "string")
			throw new NativeDeviceContextError("CONTEXT_OPTIONS");
		captured.version = version.value;
	}
	return Object.freeze(captured);
}

/** Takes the valid original view before any configuration or asynchronous startup can fail. */
function takeSecret(value: Uint8Array | undefined, length: number): Uint8Array | undefined {
	if (value === undefined) return undefined;
	if (types.isProxy(value) || !types.isUint8Array(value))
		throw new NativeDeviceContextError("CONTEXT_OPTIONS");
	const given = secretByteLength?.call(value);
	if (given !== length) {
		// A detached view reads as empty, holds nothing and can't be filled.
		if (given) fillSecret.call(value, 0);
		throw new NativeDeviceContextError("CONTEXT_OPTIONS");
	}
	let copy: Uint8Array | undefined;
	try {
		copy = new Uint8Array(length);
		setSecret.call(copy, value);
		return copy;
	} catch {
		if (copy) fillSecret.call(copy, 0);
		throw new NativeDeviceContextError("CONTEXT_OPTIONS");
	} finally {
		fillSecret.call(value, 0);
	}
}

function startupMasterKey(options: HubSessionOptions): MasterKey | undefined {
	if (options === null || typeof options !== "object" || types.isProxy(options)) return undefined;
	const key: unknown = Object.getOwnPropertyDescriptor(options, "masterKey")?.value;
	return !types.isProxy(key) && key instanceof MasterKey ? key : undefined;
}

function status(owner: Owner, peer: NativeDevicePeer, config: NativeDeviceApiConfig): DeviceStatus {
	const { session, authorizer } = admitted(owner);
	const result = session.store.read((db) => {
		const route = authorizer.requirePeerRoute(db, peer, "status");
		return authorizer.status(db, route.deviceId, config.testUpstreams);
	});
	admitted(owner);
	return result;
}

async function bootstrap(
	owner: Owner,
	peer: NativeDevicePeer,
	config: NativeDeviceApiConfig,
	request: BootstrapRequest,
): Promise<DeviceStatus> {
	const { session, authorizer } = admitted(owner);
	const route = session.store.read((db) => authorizer.requirePeerRoute(db, peer, "bootstrap"));
	const prepared = await session.devices.prepareBootstrap(route.deviceId, request.pin);
	try {
		admitted(owner);
		const result = session.store.write((tx) => {
			admitted(owner);
			const current = authorizer.requirePeerRoute(tx, peer, "bootstrap");
			if (current.deviceId !== route.deviceId) throw new AuthzError("BOOTSTRAP_REFUSED");
			session.devices.completeBootstrap(tx, prepared, route.deviceId);
			admitted(owner);
			return authorizer.status(tx, route.deviceId, config.testUpstreams);
		});
		if (owner.sidecar) closeSidecar.call(owner.sidecar);
		admitted(owner);
		// The hub started without an owner, and then the plugins can't be opened.
		openNativePlugins(session);
		return result;
	} finally {
		session.devices.discard(prepared);
	}
}

/**
 * Keeps a request's work until it has settled, so that a close waits for it. Its writes have
 * committed by then, and the send loop and the channels' services look at once at what changed.
 */
function track<T>(owner: Owner, pending: Promise<T>): Promise<T> {
	const watches = [owner.sending?.watch(), owner.services?.watch()];
	const settled = (): void => {
		owner.pending.delete(pending);
		for (const changed of watches) changed?.();
	};
	owner.pending.add(pending);
	void pending.then(settled, settled);
	return pending;
}

function dispatch(
	owner: Owner,
	peer: NativeDevicePeer,
	config: NativeDeviceApiConfig,
	request: NativeDeviceRequest,
	sent: () => Promise<unknown>,
): Promise<NativeDeviceRouteResult> {
	admitted(owner);
	if (request.route === "status") return Promise.resolve(status(owner, peer, config));
	// Register the operation before the microtask starts any real asynchronous service work.
	const work = async (): Promise<NativeDeviceRouteResult> => {
		const { session, authorizer } = admitted(owner);
		if (request.route === "bootstrap") return bootstrap(owner, peer, config, request.body);
		if (request.route === "scheduling") {
			const result = (owner.runtime ?? unavailable()).status(peer);
			admitted(owner);
			return result;
		}
		if (isAdminDeviceRequest(request)) {
			const admin = owner.admin ?? unavailable();
			const result = await dispatchAdminDeviceRequest(admin, peer, request, sent);
			admitted(owner);
			return result;
		}
		if (isAuthorityDeviceRequest(request)) {
			const listeners = owner.pairingListeners ?? unavailable();
			if (request.route === "listener-status") {
				// An address can have come or gone since the listeners were last looked at.
				await listeners.settle();
				admitted(owner);
			}
			session.store.read((db) => authorizer.requirePeerRoute(db, peer, request.route));
			const authority = nativeDeviceAuthority(session);
			const result = await dispatchAuthorityDeviceRequest(authority, peer, request, listeners);
			admitted(owner);
			return result;
		}
		if (request.route === "operation-authorization") {
			const result = (owner.admin ?? unavailable()).authorization(peer, request.id);
			admitted(owner);
			return result;
		}
		if (request.route === "scheduling-outbox") {
			const result = (owner.outbox ?? unavailable()).summary(peer);
			admitted(owner);
			return result;
		}
		if (request.route === "sync-pause") {
			session.store.read((db) => authorizer.requirePeerRoute(db, peer, "sync-pause"));
			const state = (owner.runtime ?? unavailable()).pauseSync(peer, request.body.paused);
			if (!state.syncPaused) owner.services?.wake();
			admitted(owner);
			return Object.freeze({ paused: state.syncPaused });
		}
		if (request.route === "send-review") {
			const record = (owner.outbox ?? unavailable()).get(peer, request.id);
			admitted(owner);
			if (record === undefined) return undefined;
			return SendReview.parse({
				id: record.id,
				snapshot: record.snapshot,
				contentHash: record.contentHash,
				flags: record.flags,
				flagsHash: record.flagsHash,
				state: record.state,
				stateReason: record.stateReason,
				requiredUsers: record.requiredUsers,
				expiresAt: record.expiresAt,
			});
		}
		if (isGmailRelay(request)) {
			const result = dispatchGmailRelay(nativeGmailSignIn(session), peer, request);
			admitted(owner);
			return result;
		}
		if (
			(request.route === "pairing-claim" || request.route === "pairing-reveal") &&
			owner.sidecar &&
			!session.devices.currentState().bootstrapDone
		) {
			const authority = owner.sidecar;
			const result = session.store.write((tx) => {
				admitted(owner);
				if (request.route === "pairing-claim") return authority.claim(tx, peer, request.body);
				authority.reveal(tx, peer, request.body);
				return undefined;
			});
			admitted(owner);
			return result;
		}
		if (request.route === "pairing-window")
			session.store.read((db) => authorizer.requirePeerRoute(db, peer, "pairing-window"));
		const pairing = await nativePairingWindows(session);
		admitted(owner);
		let result: NativeDeviceRouteResult;
		if (request.route === "pairing-window") {
			await owner.pairingListeners?.settle();
			admitted(owner);
			result = await pairing.open(peer, request.body);
		} else if (request.route === "pairing-claim") result = pairing.claim(peer, request.body);
		else if (request.route === "pairing-reveal") {
			pairing.reveal(peer, request.body);
			result = undefined;
		} else return unavailable();
		admitted(owner);
		return result;
	};
	return track(owner, Promise.resolve().then(work));
}

/**
 * Answers a product route inside one admitted turn; nothing runs once its deadline has passed. One
 * that has to wait answers in a second turn. The session itself ends that wait when it closes, so
 * closing doesn't wait for it here.
 */
function dispatchApi(
	owner: Owner,
	peer: NativeDevicePeer,
	request: NativeHttpOperation,
	publish: (response: NativeHttpResponse) => void,
	deadline: number,
): Promise<void> {
	admitted(owner);
	const { method, path, body } = request;
	const turn = (): NativeApiRouter => {
		admitted(owner);
		if (performance.now() >= deadline) return unavailable();
		return owner.api ?? unavailable();
	};
	let later: Promise<NativeHttpResponse> | undefined;
	const pending = track(
		owner,
		Promise.resolve().then(async () => {
			const api = turn();
			const run = api.draftRuns.dispatch(peer, method, path, body, turn);
			if (run !== undefined) {
				const answer = await run;
				turn();
				return publish(answer);
			}
			later = api.dispatchLater(peer, method, path, body);
			if (later === undefined) publish(api.dispatch(peer, method, path, body));
		}),
	);
	return pending.then(async () => {
		if (later === undefined) return;
		const answer = await later;
		turn();
		publish(answer);
	});
}

/** Without its control channel the hub still serves the app, so a failure is only logged. */
async function openControl(
	owner: Owner,
	session: HubSession,
	version: string,
	log: HubSessionOptions["log"],
): Promise<void> {
	try {
		owner.control = await openHubControl(session, { version });
	} catch (error) {
		const code = error instanceof ControlChannelError ? error.code : "CONTROL_UNAVAILABLE";
		try {
			log?.(
				Object.freeze({
					module: "hub",
					level: "warn",
					action: "control.open_failed",
					refs: Object.freeze({ code }),
				}),
			);
		} catch {
			// A log that fails doesn't stop the hub either.
		}
	}
}

type NativeDeviceOnPeer = (
	peer: NativeDevicePeer,
	socket: TLSSocket,
	context: NativeDeviceContext,
) => void;

function openContext(
	options: HubSessionOptions,
	onPeer: NativeDeviceOnPeer,
): Promise<NativeDeviceContext>;
function openContext(
	options: HubSessionOptions,
	onPeer: undefined,
	startup: NativeApiStartup,
): Promise<NativeDeviceApiContext>;
async function openContext(
	options: HubSessionOptions,
	onPeer: NativeDeviceOnPeer | undefined,
	startup?: NativeApiStartup,
): Promise<NativeDeviceContext> {
	const owner: Owner = {
		phase: "opening",
		eventsClosed: false,
		listenerClosed: false,
		sessionClosed: false,
		pending: new Set(),
	};
	let recoveryCodeIgnored = false;
	try {
		const session = await openHubSession(options);
		owner.session = session;
		assertHubSessionAdmission(session);
		owner.authorizer = new Authorizer(session.devices);
		if (startup) {
			try {
				if (!startup.masterKey) throw new NativeDeviceContextError("CONTEXT_OPTIONS");
				if (startup.recoveryCode) {
					recoveryCodeIgnored = !(await enrollFirstRecoveryCode(session, startup.recoveryCode));
					fillSecret.call(startup.recoveryCode, 0);
				}
				owner.gate = createDeviceRouteGate(session);
				const events = createNativeEventWebSocket(session);
				owner.events = events;
				owner.connections = createDeviceConnections(session, events.end);
				owner.retention = startEventRetention(session);
				if (startup.config.runtimeMode !== undefined) {
					owner.runtime = createNativeRuntimeState(session, startup.config.runtimeMode);
					// Before any loop starts: a lifecycle takes one only, so a start can't be undone.
					owner.runtime.adoptScheduler({
						scheduler: { status: () => owner.sending?.scheduler.status() ?? NOT_STARTED },
						holds: () => owner.sending?.holds() ?? [],
					});
				}
				nativeDeviceAuthority(session).recovery.resume();
				if (startup.config.version !== undefined)
					await openControl(owner, session, startup.config.version, options.log);
				owner.outbox = createNativeOutboxReadContext(session, startup.masterKey, owner.runtime);
				const mode = startup.config.runtimeMode;
				const { outbox, runtime } = owner;
				const { footerPolicy } = startup.config;
				if (footerPolicy)
					owner.facts = createNativeProposalProviders(
						session,
						startup.masterKey,
						footerPolicy,
						options.clock,
					);
				const approvals = startNativeApprovals(session, {
					proposals: owner.facts?.providers,
					mode,
				});
				const instances = nativeAiInstances(session);
				// What a provider was chosen and allowed for ends with it, with its address and with its
				// answer about training. Without that none of them may change.
				for (const register of [instances.registerRemoval, instances.registerChange])
					register((tx, { id }, actor) =>
						(approvals.get().providers ?? unavailable()).forget(tx, id, actor),
					);
				if (startup.drafting)
					owner.drafting = openNativeDrafting(session, startup.masterKey, startup.drafting);
				owner.api = createNativeApiRouter(
					session,
					runtime && { outbox, runtime, holds: () => runtime.holds() },
					startup.config.footerPolicy,
					mode,
					instances.records,
					createAiInstanceAdmin(session, instances, (id) => {
						endNativeAiProvider(session, id);
						approvals.get().providerKeys?.forget(id);
					}),
					owner.drafting?.service,
				);
				owner.admin = createPendingAdminService(approvals);
				if (startup.secret && !session.devices.currentState().bootstrapDone) {
					owner.sidecar = new DevicePairingAuthority(
						session.devices,
						session.store,
						startup.masterKey,
						startup.secret,
					);
				}
			} finally {
				if (startup.secret) fillSecret.call(startup.secret, 0);
			}
		}
		const api = startup && {
			masterKey: startup.masterKey,
			config: startup.config,
			events: owner.events ?? unavailable(),
			registration: Object.freeze({ status: nativeDeviceStatusRoute, eventsUpgrade: true }),
		};
		const context = Object.freeze({
			get endpoint(): NativeDeviceEndpoint {
				admitted(owner);
				return owner.endpoint ?? unavailable();
			},
			requirePeerRoute(
				peer: NativeDevicePeer,
				route: string,
				operation?: { readonly kind?: string; readonly preset?: string },
			): RouteGrant {
				const { session, authorizer } = admitted(owner);
				const result = session.store.read((db) =>
					authorizer.requirePeerRoute(db, peer, route, operation),
				);
				admitted(owner);
				return result;
			},
			requirePeerDevice(peer: NativeDevicePeer, capability: DeviceCapability): DeviceGrant {
				const { session, authorizer } = admitted(owner);
				const result = session.store.read((db) =>
					authorizer.requirePeerDevice(db, peer, capability),
				);
				admitted(owner);
				return result;
			},
			requirePeerKind(peer: NativeDevicePeer, kind: string): DeviceGrant {
				const { session, authorizer } = admitted(owner);
				const result = session.store.read((db) => authorizer.requirePeerKind(db, peer, kind));
				admitted(owner);
				return result;
			},
			close: () => closeOwner(owner),
			...(api && {
				recoveryCodeIgnored,
				mountedRegistration(): NativeDeviceMountedRegistration {
					admitted(owner);
					return api.registration;
				},
				startSending(options: Parameters<NativeDeviceApiContext["startSending"]>[0]): SendPath {
					const { session } = admitted(owner);
					if (owner.sending) return unavailable();
					if (!owner.facts) throw new SendPathError("SEND_PATH_NO_FOOTER_POLICY");
					owner.sending = createSendPath({
						...options,
						session,
						masterKey: api.masterKey ?? unavailable(),
						providers: owner.facts.providers,
					});
					return owner.sending;
				},
				startServices(
					options: Parameters<NativeDeviceApiContext["startServices"]>[0],
				): ChannelServices {
					const { session } = admitted(owner);
					if (owner.services) return unavailable();
					owner.services = createChannelServices({
						...options,
						session,
						masterKey: api.masterKey ?? unavailable(),
					});
					return owner.services;
				},
			}),
		});
		const accept = (peer: NativeDevicePeer, socket: TLSSocket): void => {
			try {
				admitted(owner);
				if (api) {
					(owner.connections ?? unavailable()).track(peer, socket);
					attachNativeDeviceHttp(
						socket,
						(request) =>
							dispatch(owner, peer, api.config, request, () =>
								finished(socket, { readable: false }),
							),
						(request, upgradeSocket, head) => {
							admitted(owner);
							if (upgradeSocket !== socket || request.socket !== socket) return unavailable();
							api.events.upgrade(peer, request, upgradeSocket, head);
						},
						(method, target) => (owner.gate ?? unavailable())(peer, method, target),
						(operation, publish, deadline) =>
							dispatchApi(owner, peer, operation, publish, deadline),
						(host) => namesDeviceListener(session, peer, host),
					);
					return;
				}
				const returned = onPeer?.(peer, socket, context);
				void Promise.resolve(returned).catch(() => socket.destroy());
			} catch {
				socket.destroy();
			}
		};
		owner.listener = new NativeDeviceTls(session.devices, session.identity, accept);
		const port = await owner.listener.listen();
		assertHubSessionAdmission(session);
		if (startup) {
			owner.pairingListeners = openPairingListeners(session, accept);
			await owner.pairingListeners.settle();
			assertHubSessionAdmission(session);
		}
		owner.endpoint = Object.freeze({ address: "127.0.0.1", port, hid: session.identity.hid });
		owner.phase = "open";
		if (startup && session.devices.currentState().bootstrapDone) openNativePlugins(session);
		return context;
	} catch (error) {
		if (!owner.session) throw error;
		try {
			await closeOwner(owner);
		} catch {
			const retained = new NativeDeviceContextError("OPEN_INCOMPLETE");
			failedOpens.set(retained, owner);
			throw retained;
		}
		throw new NativeDeviceContextError(
			error instanceof RecoveryError ? "RECOVERY_CODE_REFUSED" : "OPEN_REFUSED",
		);
	}
}

/** Opens a new original session; no caller-provided session or listener is adopted. */
export function openNativeDeviceContext(
	options: HubSessionOptions,
	onPeer: NativeDeviceOnPeer,
): Promise<NativeDeviceContext> {
	if (typeof onPeer !== "function" || types.isProxy(onPeer))
		return Promise.reject(new NativeDeviceContextError("CONTEXT_OPTIONS"));
	return openContext(options, onPeer);
}

/**
 * Mounts the bounded native HTTP routes on the original listener's real TLS connections.
 * `recoveryCode` is the first start's code, taken and erased like the secret: the hub binds it
 * before it listens, or doesn't open. Once it has an owner it opens with any code and binds none.
 * Without the sources of its providers the hub drafts nothing.
 */
export async function openNativeDeviceApi(
	options: HubSessionOptions,
	config: NativeDeviceApiConfig,
	bootstrapSecret?: Uint8Array,
	recoveryCode?: Uint8Array,
	drafting?: OpenNativeDraftingSources,
): Promise<NativeDeviceApiContext> {
	let secret: Uint8Array | undefined;
	let code: Uint8Array | undefined;
	try {
		// The bytes of both originals are erased, also of one that is refused.
		try {
			secret = takeSecret(bootstrapSecret, BOOTSTRAP_SECRET_BYTES);
		} finally {
			code = takeSecret(recoveryCode, RECOVERY_CAPSULE_V1.codeBytes);
		}
		const captured = startupConfig(config);
		const startup = {
			masterKey: startupMasterKey(options),
			secret,
			recoveryCode: code,
			config: captured,
			drafting,
		};
		return await openContext(options, undefined, startup);
	} finally {
		if (secret) fillSecret.call(secret, 0);
		if (code) fillSecret.call(code, 0);
	}
}
