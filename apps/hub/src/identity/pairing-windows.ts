import { createHash, randomBytes } from "node:crypto";
import { types } from "node:util";
import type { PairingWindow, PairingWindowRequest } from "@draftyak/protocol/device-api";
import { canonicalize } from "@draftyak/protocol/jcs";
import {
	encodePairingPayload,
	type PairingClaim,
	type PairingPayload,
	type PairingRefusalCode,
	type PairingResult,
	pairingSas,
	readPairingClaim,
	readPairingReveal,
	verifyPairingClaim,
	verifyPairingReveal,
} from "@draftyak/protocol/pairing";
import { fromBase64Url } from "@draftyak/protocol/scalars";
import type { Authorizer } from "../authz/authorizer.ts";
import { AuthzError } from "../authz/errors.ts";
import {
	type NativeDevicePeer,
	type NativePeerEndpoint,
	nativeListenerEndpoints,
	nativePeerEkm,
	nativePeerEndpoint,
	nativePeerSpki,
} from "../authz/native-peer.ts";
import type { EventLog } from "../events/log.ts";
import { newId } from "../kernel/ids.ts";
import type { MasterKey } from "../kernel/master-key.ts";
import type { HubSession } from "../lifecycle/session.ts";
import {
	assertStoreTransaction,
	type HubStore,
	type SqlReader,
	type SqlTransaction,
} from "../store/store.ts";
import { hostPort, listenersFor } from "./device-pairing/addresses.ts";
import { deviceListeners } from "./device-pairing/listener-record.ts";
import type { CandidateEvidence, CandidateRecord, DeviceGrant, DeviceRegistry } from "./devices.ts";
import {
	claimNamesWindow,
	DevicePairingRefusal,
	type VerifiedCandidate,
} from "./devices-pairing.ts";
import { PinError, type PinProof, type PinService } from "./pin.ts";

/** Existing wire DATA only; the retained owner never returns a candidate proof or SAS. */
export interface NativePairingWindows {
	open(peer: NativeDevicePeer, request: PairingWindowRequest): Promise<PairingWindow>;
	claim(peer: NativeDevicePeer, body: Uint8Array): PairingResult;
	reveal(peer: NativeDevicePeer, body: Uint8Array): CandidateRecord;
}

/**
 * Runs in the transaction that opens a recovery's window: uses up that one window or refuses, and
 * returns whether the recovery may still have it.
 */
export type RecoveryWindowGrant = (tx: SqlTransaction) => (db: SqlReader) => boolean;

/** Internal original-Session lifetime seam; not a package-root construction API. */
export interface NativePairingWindowsHandle {
	get(): Promise<NativePairingWindows>;
	/**
	 * For the hub's recovery only; the windows that devices reach have no such call. With `onHub`, a
	 * code that works only on the hub's own computer will do when no added listener is open.
	 */
	openForRecovery(grant: RecoveryWindowGrant, onHub: boolean): Promise<PairingWindow>;
	beginClose(): void;
	close(): Promise<void>;
}

const WINDOW_MS = 300_000;
const MAX_FAILED_CLAIMS = 3;
// How long the owner can compare a recorded device's code before it needs a new pairing.
const RECEIPT_MS = 300_000;
const MAX_RECEIPTS = 256;
const wall = Date.now;
const mono = performance.now.bind(performance);
const fillBytes = Uint8Array.prototype.fill;
const owners = new WeakMap<object, PairingWindows>();
const proofs = new WeakMap<object, CandidateProof>();
const refusals = new WeakSet<object>();
const unavailable = (): never => {
	throw new AuthzError("UNAVAILABLE");
};
const pairRefused = (code: PairingRefusalCode): never => {
	const error = new DevicePairingRefusal(code);
	refusals.add(error);
	throw error;
};

const isRefusal = (error: unknown): boolean =>
	typeof error === "object" && error !== null && !types.isProxy(error) && refusals.has(error);
/** An opener learns its own PIN or authority refusal, rebuilt without its origin. */
function openRefusal(error: unknown): AuthzError | PinError {
	if (!types.isProxy(error)) {
		if (error instanceof PinError) return new PinError(error.code);
		if (error instanceof AuthzError) return new AuthzError(error.code);
	}
	return new AuthzError("UNAVAILABLE");
}

interface Runtime {
	assertAdmission: typeof import("../lifecycle/session.ts").assertHubSessionAdmission;
	assertKey: HubStore["assertMasterKey"];
	assertTransaction: typeof import("../store/store.ts").assertStoreTransaction;
	read: HubStore["read"];
	write: HubStore["write"];
	makeAuthorizer(registry: DeviceRegistry): Authorizer;
	requirePeer: Authorizer["requirePeerDevice"];
	assertGrant: Authorizer["assertCurrentGrant"];
	state: DeviceRegistry["state"];
	facts: DeviceRegistry["facts"];
	waiting: DeviceRegistry["waiting"];
	taken: DeviceRegistry["taken"];
	assertStore: DeviceRegistry["assertStore"];
	assertIdentity: DeviceRegistry["assertIdentity"];
	record: DeviceRegistry["recordCandidate"];
	verifyPin: PinService["verify"];
	consumePin: PinService["consume"];
	discardPin: PinService["discard"];
	spki: typeof import("../authz/native-peer.ts").nativePeerSpki;
	ekm: typeof import("../authz/native-peer.ts").nativePeerEkm;
	endpoint: typeof import("../authz/native-peer.ts").nativePeerEndpoint;
	listening: typeof import("../authz/native-peer.ts").nativeListenerEndpoints;
	newId: typeof import("../kernel/ids.ts").newId;
	makeEvents(store: HubStore): EventLog;
	announce: typeof import("../events/log.ts").appendDevicesChangedInTransaction;
}

// These Hub modules are loaded only when an original Session consumes the handle. The
// candidate-consumer import edge performs no imported-class prototype read during evaluation.
async function loadRuntime(): Promise<Runtime> {
	const hub = await import("../index.ts");
	const { appendDevicesChangedInTransaction } = await import("../events/log.ts");
	return {
		assertAdmission: hub.assertHubSessionAdmission,
		assertKey: hub.HubStore.prototype.assertMasterKey,
		assertTransaction: assertStoreTransaction,
		read: hub.HubStore.prototype.read,
		write: hub.HubStore.prototype.write,
		makeAuthorizer: (registry) => new hub.Authorizer(registry),
		requirePeer: hub.Authorizer.prototype.requirePeerDevice,
		assertGrant: hub.Authorizer.prototype.assertCurrentGrant,
		state: hub.DeviceRegistry.prototype.state,
		facts: hub.DeviceRegistry.prototype.facts,
		waiting: hub.DeviceRegistry.prototype.waiting,
		taken: hub.DeviceRegistry.prototype.taken,
		assertStore: hub.DeviceRegistry.prototype.assertStore,
		assertIdentity: hub.DeviceRegistry.prototype.assertIdentity,
		record: hub.DeviceRegistry.prototype.recordCandidate,
		verifyPin: hub.PinService.prototype.verify,
		consumePin: hub.PinService.prototype.consume,
		discardPin: hub.PinService.prototype.discard,
		spki: nativePeerSpki,
		ekm: nativePeerEkm,
		endpoint: nativePeerEndpoint,
		listening: nativeListenerEndpoints,
		newId,
		makeEvents: (store) => new hub.EventLog(new hub.WorkDatabase(store), wall),
		announce: appendDevicesChangedInTransaction,
	};
}

interface Bindings {
	readonly runtime: Runtime;
	readonly session: HubSession;
	readonly authorizer: Authorizer;
	readonly store: HubSession["store"];
	readonly devices: HubSession["devices"];
	readonly pins: HubSession["pins"];
	readonly identity: HubSession["identity"];
	readonly events: EventLog;
}
interface PrincipalSnapshot {
	readonly user: string;
	readonly owner: string;
	readonly device: string;
	readonly epoch: number;
	readonly approvalKey: string;
}
interface OpenAttempt {
	nonce?: Buffer;
}
interface Pending {
	readonly peer: NativeDevicePeer;
	readonly claim: PairingClaim;
	readonly answer: PairingResult;
	readonly nh: Buffer;
}
interface Reach {
	readonly addr: string[];
	readonly listeners: ReadonlySet<string>;
}
interface WindowHolder {
	readonly owner: string;
	readonly epoch: number;
	readonly hid: string;
	/** Refuses once the approver, or the recovery, may no longer have its window. */
	assertHolds(db: SqlReader): void;
}
interface WindowFrame {
	readonly holder: WindowHolder;
	/** The listeners that this window's code leads a device to. */
	readonly listeners: ReadonlySet<string>;
	readonly started: number;
	readonly created: number;
	readonly expires: number;
	pid?: Buffer;
	secret?: Buffer;
	id?: string;
	pending?: Pending;
	expiry?: ReturnType<typeof setTimeout>;
	claimed: boolean;
	closed: boolean;
	attempts: number;
}
interface Receipt {
	readonly candidate: string;
	readonly epoch: number;
	readonly owner: string;
	readonly sas: string;
	readonly at: { readonly wall: number; readonly mono: number };
}
interface CandidateProof {
	readonly owner: PairingWindows;
	readonly registry: DeviceRegistry;
	readonly tx: SqlTransaction;
	readonly window: WindowFrame;
	readonly peer: NativeDevicePeer;
	readonly evidence: CandidateEvidence;
}

function wipe(bytes: Uint8Array | undefined): void {
	if (bytes) Reflect.apply(fillBytes, bytes, [0]);
}
function snapshotRequest(raw: unknown): { role: "device"; pin: string } {
	if (raw === null || typeof raw !== "object" || types.isProxy(raw)) return unavailable();
	if (![Object.prototype, null].includes(Object.getPrototypeOf(raw))) return unavailable();
	const keys = Reflect.ownKeys(raw);
	if (keys.length !== 2 || !keys.includes("role") || !keys.includes("pin")) return unavailable();
	const role = Object.getOwnPropertyDescriptor(raw, "role"),
		pin = Object.getOwnPropertyDescriptor(raw, "pin");
	if (
		!role?.enumerable ||
		!("value" in role) ||
		role.value !== "device" ||
		!pin?.enumerable ||
		!("value" in pin) ||
		typeof pin.value !== "string" ||
		!/^[0-9]{6,64}$/.test(pin.value)
	)
		return unavailable();
	return { role: "device", pin: pin.value };
}
function principal(grant: DeviceGrant): PrincipalSnapshot {
	return Object.freeze({
		user: grant.userId,
		owner: grant.ownerUserId,
		device: grant.deviceId,
		epoch: grant.epoch,
		approvalKey: grant.approvalKey,
	});
}
function samePrincipal(a: PrincipalSnapshot, b: DeviceGrant): boolean {
	return (
		a.user === b.userId &&
		a.owner === b.ownerUserId &&
		a.device === b.deviceId &&
		a.epoch === b.epoch &&
		a.approvalKey === b.approvalKey
	);
}
function sameEndpoint(a: NativePeerEndpoint, b: NativePeerEndpoint): boolean {
	return a.address === b.address && a.port === b.port && a.hid === b.hid;
}
/** The addresses that lead to one of these open listeners, and the listeners they lead to. */
function reach(addresses: readonly string[], open: readonly string[]): Reach {
	const addr = addresses.filter((address) => listenersFor(address, open).length > 0);
	if (addr.length === 0) throw new AuthzError("WINDOW_UNAVAILABLE");
	return { addr, listeners: new Set(addr.flatMap((address) => listenersFor(address, open))) };
}
function pairingCodeOf(payload: PairingPayload): string {
	try {
		return encodePairingPayload(payload);
	} catch {
		throw new AuthzError("WINDOW_UNAVAILABLE");
	}
}
function time(): { wall: number; mono: number } {
	const current = { wall: wall(), mono: mono() };
	if (
		!Number.isSafeInteger(current.wall) ||
		current.wall < 0 ||
		!Number.isFinite(current.mono) ||
		current.mono < 0 ||
		!Number.isSafeInteger(current.wall + WINDOW_MS)
	)
		return unavailable();
	return current;
}

class PairingWindows {
	readonly #session: HubSession;
	readonly #key: MasterKey;
	#phase: "new" | "initializing" | "open" | "closing" | "closed" = "new";
	#bindings: Bindings | undefined;
	#initialization: Promise<NativePairingWindows> | undefined;
	#closing: Promise<void> | undefined;
	readonly #pending = new Set<Promise<unknown>>();
	readonly #attempts = new Set<OpenAttempt>();
	readonly #frames = new Set<WindowFrame>();
	readonly #pinProofs = new Set<PinProof>();
	readonly #issued = new Set<object>();
	readonly #receipts = new Map<string, Receipt>();
	#window: WindowFrame | undefined;
	#openingWindow = false;
	readonly handle: NativePairingWindowsHandle;
	constructor(session: HubSession, key: MasterKey) {
		this.#session = session;
		this.#key = key;
		this.handle = Object.freeze({
			get: () => this.get(),
			openForRecovery: async (grant: RecoveryWindowGrant, onHub: boolean) => {
				await this.get();
				return this.#track(async () => this.#openForRecovery(grant, onHub));
			},
			beginClose: () => this.beginClose(),
			close: () => this.close(),
		});
	}
	reuse(key: MasterKey): NativePairingWindowsHandle {
		if (key !== this.#key || this.#phase === "closing" || this.#phase === "closed")
			return unavailable();
		return this.handle;
	}
	#admitted(runtime: Runtime): void {
		runtime.assertAdmission(this.#session);
		runtime.assertKey.call(this.#session.store, this.#key);
		const held = this.#bindings;
		if (
			held &&
			(held.store !== this.#session.store ||
				held.devices !== this.#session.devices ||
				held.pins !== this.#session.pins ||
				held.identity !== this.#session.identity)
		)
			unavailable();
	}
	#live(): Bindings {
		if (this.#phase !== "open" || !this.#bindings) return unavailable();
		this.#admitted(this.#bindings.runtime);
		if (owners.get(this.#session) !== this) return unavailable();
		return this.#bindings;
	}
	get(): Promise<NativePairingWindows> {
		if (this.#phase === "closing" || this.#phase === "closed")
			return Promise.reject(new AuthzError("UNAVAILABLE"));
		if (!this.#initialization) {
			this.#phase = "initializing";
			this.#initialization = Promise.resolve().then(async () => {
				const runtime = await loadRuntime();
				if (this.#phase !== "initializing") return unavailable();
				this.#admitted(runtime);
				const previous = owners.get(this.#session);
				if (previous && previous !== this) return unavailable();
				owners.set(this.#session, this);
				const current = this.#session;
				runtime.assertStore.call(current.devices, current.store);
				runtime.assertIdentity.call(current.devices, current.identity);
				const authorizer = runtime.makeAuthorizer(current.devices);
				this.#bindings = {
					runtime,
					session: current,
					authorizer,
					store: current.store,
					devices: current.devices,
					pins: current.pins,
					identity: current.identity,
					events: runtime.makeEvents(current.store),
				};
				if (this.#phase !== "initializing") return unavailable();
				this.#admitted(runtime);
				this.#phase = "open";
				const owner = this;
				const facade: NativePairingWindows = Object.freeze({
					open(peer: NativeDevicePeer, request: PairingWindowRequest): Promise<PairingWindow> {
						if (arguments.length !== 2) return Promise.reject(new AuthzError("UNAVAILABLE"));
						return owner.#track(() => owner.#open(peer, request));
					},
					claim(peer: NativeDevicePeer, body: Uint8Array): PairingResult {
						if (arguments.length !== 2) return pairRefused("PAIR_CLAIM_INVALID");
						return owner.#claim(peer, body);
					},
					reveal(peer: NativeDevicePeer, body: Uint8Array): CandidateRecord {
						if (arguments.length !== 2) return pairRefused("PAIR_REVEAL_INVALID");
						return owner.#reveal(peer, body);
					},
				});
				this.#live();
				return facade;
			});
			void this.#initialization.catch(() => this.beginClose());
		}
		return this.#initialization.then((facade) => {
			this.#live();
			return facade;
		});
	}
	#track<T>(body: () => Promise<T>): Promise<T> {
		try {
			this.#live();
		} catch {
			return Promise.reject(new AuthzError("UNAVAILABLE"));
		}
		const task = Promise.resolve().then(async () => {
			this.#live();
			return body();
		});
		this.#pending.add(task);
		void task.then(
			() => this.#pending.delete(task),
			() => this.#pending.delete(task),
		);
		return task;
	}
	#read<T>(body: (db: SqlReader) => T): T {
		const b = this.#live();
		return Reflect.apply(b.runtime.read, b.store, [body]) as T;
	}
	#write<T>(body: (tx: SqlTransaction) => T): T {
		const b = this.#live();
		return Reflect.apply(b.runtime.write, b.store, [body]) as T;
	}
	#approve(db: SqlReader, peer: NativeDevicePeer, expected?: PrincipalSnapshot): DeviceGrant {
		const b = this.#live(),
			state = b.runtime.state.call(b.devices, db);
		if (!state.bootstrapDone || state.ownerUserId === null) return unavailable();
		const grant = b.runtime.requirePeer.call(b.authorizer, db, peer, "approve");
		if (
			grant.ownerUserId !== state.ownerUserId ||
			grant.userId !== state.ownerUserId ||
			grant.epoch !== state.epoch ||
			(expected && !samePrincipal(expected, grant))
		)
			return unavailable();
		b.runtime.assertGrant.call(b.authorizer, db, grant);
		return grant;
	}
	/** Where a code can lead: the advertised addresses, or the opener's own until an admin sets them. */
	#reachable(db: SqlReader, b: Bindings, opener: NativePeerEndpoint): Reach {
		const { binds, advertised } = deviceListeners(db, b.runtime.state.call(b.devices, db)),
			own = hostPort(opener.address, opener.port),
			live = b.runtime.listening(b.devices),
			chosen = advertised ? binds.map((bind) => hostPort(bind.address, bind.port)) : [own],
			open = chosen.filter((listener) => live.includes(listener));
		return reach(advertised ?? [own], open);
	}
	/**
	 * A recovery has no opener. Its code leads to the advertised addresses that are open, else to
	 * every added listener that is, else to the hub's own loopback one. A phone can't use that last
	 * one, so once anything was added it takes `onHub`.
	 */
	#reachableForRecovery(db: SqlReader, b: Bindings, onHub: boolean): Reach {
		const { binds, advertised = [] } = deviceListeners(db, b.runtime.state.call(b.devices, db)),
			recorded = binds.map((bind) => hostPort(bind.address, bind.port)),
			live = b.runtime.listening(b.devices),
			added = recorded.filter((listener) => live.includes(listener));
		if (added.length === 0 && (onHub || binds.length === 0)) {
			const own = live.filter((listener) => !recorded.includes(listener));
			return reach(own, own);
		}
		const leads = advertised.some((address) => listenersFor(address, added).length > 0);
		return reach(leads ? advertised : added, added);
	}
	#discardPin(proof: PinProof): void {
		const b = this.#bindings ?? unavailable();
		b.runtime.discardPin.call(b.pins, proof);
		this.#pinProofs.delete(proof);
	}
	#eraseAttempt(attempt: OpenAttempt): void {
		wipe(attempt.nonce);
		this.#attempts.delete(attempt);
	}
	#eraseFrame(frame: WindowFrame): void {
		frame.closed = true;
		clearTimeout(frame.expiry);
		wipe(frame.secret);
		wipe(frame.pid);
		wipe(frame.pending?.nh);
		frame.pending = undefined;
		if (this.#window === frame) this.#window = undefined;
		this.#frames.delete(frame);
	}
	#frame(holder: WindowHolder, listeners: ReadonlySet<string>): WindowFrame {
		const at = time();
		const frame: WindowFrame = {
			holder,
			listeners,
			started: at.mono,
			created: at.wall,
			expires: at.wall + WINDOW_MS,
			claimed: false,
			closed: false,
			attempts: 0,
		};
		this.#frames.add(frame);
		frame.pid = randomBytes(16);
		frame.secret = randomBytes(16);
		frame.id = frame.pid.toString("base64url");
		return frame;
	}
	#code({ holder, id, secret, expires }: WindowFrame, addr: string[], name: string): string {
		if (!id || !secret) return unavailable();
		return pairingCodeOf({
			hid: holder.hid,
			addr,
			pid: id,
			sec: secret.toString("base64url"),
			exp: expires,
			name,
			role: "device",
		});
	}
	#assertReceiptRoom(): void {
		for (const id of this.#receipts.keys()) this.#receipt(id);
		if (this.#receipts.size >= MAX_RECEIPTS) unavailable();
	}
	#publish(frame: WindowFrame): void {
		if (this.#window) this.#eraseFrame(this.#window);
		this.#window = frame;
		// The clocks decide when a window closes; this only drops its secrets once it has.
		frame.expiry = setTimeout(() => this.#eraseFrame(frame), WINDOW_MS);
		frame.expiry.unref();
	}
	/** No approver is left to open this window or to hold it, so the recovery does both. */
	#openForRecovery(grant: RecoveryWindowGrant, onHub: boolean): PairingWindow {
		const b = this.#live();
		this.#assertReceiptRoom();
		let frame: WindowFrame | undefined;
		try {
			const opened = this.#write((tx) => {
				const stands = grant(tx);
				const { epoch, ownerUserId } = b.runtime.state.call(b.devices, tx);
				if (ownerUserId === null) return unavailable();
				const { addr, listeners } = this.#reachableForRecovery(tx, b, onHub);
				frame = this.#frame(
					{
						owner: ownerUserId,
						epoch,
						hid: b.identity.hid,
						assertHolds: (db) => {
							if (!stands(db)) unavailable();
						},
					},
					listeners,
				);
				return Object.freeze({ pairingCode: this.#code(frame, addr, b.identity.hubId) });
			});
			this.#live();
			this.#publish(frame ?? unavailable());
			return opened;
		} catch (error) {
			if (frame) this.#eraseFrame(frame);
			throw error;
		}
	}
	async #open(peer: NativeDevicePeer, raw: unknown): Promise<PairingWindow> {
		const request = snapshotRequest(raw),
			b = this.#live();
		if (this.#openingWindow) return unavailable();
		this.#openingWindow = true;
		const attempt: OpenAttempt = {};
		this.#attempts.add(attempt);
		let pin: PinProof | undefined,
			frame: WindowFrame | undefined,
			published = false;
		let result: PairingWindow | undefined,
			refusal: AuthzError | PinError | undefined,
			cleanupFailed = false;
		try {
			const before = this.#read((db) => principal(this.#approve(db, peer)));
			attempt.nonce = randomBytes(16);
			const scope =
				"device.pairing-window:" +
				createHash("sha256")
					.update(
						canonicalize({
							owner: before.owner,
							epoch: before.epoch,
							role: request.role,
							device: before.device,
							nonce: attempt.nonce.toString("hex"),
						}),
					)
					.digest("hex");
			pin = await b.runtime.verifyPin.call(b.pins, before.user, request.pin, scope);
			this.#pinProofs.add(pin);
			this.#live();
			const opened = this.#write((tx) => {
				b.runtime.assertTransaction(b.store, tx);
				this.#approve(tx, peer, before);
				b.runtime.consumePin.call(b.pins, tx, pin as PinProof, before.user, scope);
				const current = principal(this.#approve(tx, peer, before));
				const endpoint = b.runtime.endpoint(b.devices, peer);
				if (endpoint.hid !== b.identity.hid) return unavailable();
				const { addr, listeners } = this.#reachable(tx, b, endpoint);
				frame = this.#frame(
					{
						owner: current.owner,
						epoch: current.epoch,
						hid: endpoint.hid,
						assertHolds: (db) => {
							this.#approve(db, peer, current);
							if (!sameEndpoint(endpoint, b.runtime.endpoint(b.devices, peer))) unavailable();
						},
					},
					listeners,
				);
				const pairingCode = this.#code(frame, addr, b.identity.hubId);
				frame.holder.assertHolds(tx);
				return Object.freeze({ pairingCode });
			});
			this.#live();
			const ready = frame ?? unavailable();
			this.#read((db) => ready.holder.assertHolds(db));
			this.#assertReceiptRoom();
			this.#publish(ready);
			published = true;
			result = opened;
		} catch (error) {
			refusal = openRefusal(error);
		} finally {
			this.#openingWindow = false;
			if (!published && frame)
				try {
					this.#eraseFrame(frame);
				} catch {
					cleanupFailed = true;
				}
			if (pin)
				try {
					this.#discardPin(pin);
				} catch {
					cleanupFailed = true;
				}
			try {
				this.#eraseAttempt(attempt);
			} catch {
				cleanupFailed = true;
			}
			if (cleanupFailed) {
				if (frame)
					try {
						this.#eraseFrame(frame);
					} catch {
						/* Retain for close retry. */
					}
			}
		}
		if (cleanupFailed) return unavailable();
		if (refusal) throw refusal;
		return result ?? unavailable();
	}
	#current(db: SqlReader, frame: WindowFrame, candidatePeer?: NativeDevicePeer): Bindings {
		const b = this.#live(),
			at = time();
		if (
			this.#window !== frame ||
			frame.closed ||
			!frame.id ||
			!frame.pid ||
			at.wall < frame.created ||
			at.wall >= frame.expires ||
			at.mono < frame.started ||
			at.mono - frame.started >= WINDOW_MS ||
			b.identity.hid !== frame.holder.hid
		)
			return unavailable();
		frame.holder.assertHolds(db);
		if (candidatePeer) this.#sameListener(b, frame, candidatePeer);
		return b;
	}
	#sameListener(b: Bindings, frame: WindowFrame, peer: NativeDevicePeer): void {
		const { address, port, hid } = b.runtime.endpoint(b.devices, peer);
		if (hid !== frame.holder.hid || !frame.listeners.has(hostPort(address, port))) unavailable();
	}
	#failedClaim(frame: WindowFrame): void {
		frame.attempts++;
		if (frame.attempts >= MAX_FAILED_CLAIMS) this.#eraseFrame(frame);
	}
	#chargeInvalidClaim(body: unknown): void {
		const frame = this.#window;
		if (!frame?.id || frame.claimed || !claimNamesWindow(body, frame.id)) return;
		try {
			this.#read((db) => this.#current(db, frame));
		} catch {
			this.#eraseFrame(frame);
			return;
		}
		this.#failedClaim(frame);
	}
	#claim(peer: NativeDevicePeer, body: Uint8Array): PairingResult {
		let claim: PairingClaim;
		try {
			claim = readPairingClaim(body);
		} catch {
			this.#chargeInvalidClaim(body);
			return pairRefused("PAIR_CLAIM_INVALID");
		}
		const frame = this.#window;
		if (!frame || frame.claimed || frame.pending || claim.pid !== frame.id)
			return pairRefused("PAIR_WINDOW_CLOSED");
		// A failure of the claimant or its connection counts once; one of the window ends it.
		let claimant = false;
		try {
			return this.#write((tx) => {
				const b = this.#current(tx, frame);
				if (!frame.secret) return pairRefused("PAIR_WINDOW_CLOSED");
				claimant = true;
				this.#sameListener(b, frame, peer);
				const spki = b.runtime.spki(b.devices, peer),
					ekm = b.runtime.ekm(b.devices, peer, frame.pid as Buffer);
				try {
					const code = verifyPairingClaim(
						claim,
						{ pid: frame.id as string, role: "device", sec: frame.secret.toString("base64url") },
						{ ekm, clientSpkiSha256: spki },
					);
					if (code) return pairRefused(code);
				} finally {
					wipe(ekm);
				}
				claimant = false;
				const deviceId =
					b.runtime.waiting.call(b.devices, tx, spki, claim.signingKey) ?? b.runtime.newId();
				if (b.runtime.taken.call(b.devices, tx, deviceId, spki, claim.signingKey)) {
					// Its reveal would be refused, and the window used up for nothing.
					claimant = true;
					return pairRefused("PAIR_WINDOW_CLOSED");
				}
				const nh = randomBytes(16),
					answer = Object.freeze({
						deviceId,
						epoch: frame.holder.epoch,
						nh: nh.toString("base64url"),
					});
				frame.pending = { peer, claim: Object.freeze(claim), answer, nh };
				frame.claimed = true;
				wipe(frame.secret);
				this.#current(tx, frame, peer);
				return answer;
			});
		} catch (error) {
			if (claimant) this.#failedClaim(frame);
			if (isRefusal(error)) throw error;
			if (!claimant) this.#eraseFrame(frame);
			return pairRefused("PAIR_WINDOW_CLOSED");
		}
	}
	#reveal(peer: NativeDevicePeer, body: Uint8Array): CandidateRecord {
		let reveal: ReturnType<typeof readPairingReveal>;
		try {
			reveal = readPairingReveal(body);
		} catch {
			return pairRefused("PAIR_REVEAL_INVALID");
		}
		const frame = this.#window,
			pending = frame?.pending;
		if (!frame || !pending || pending.peer !== peer || reveal.pid !== frame.id)
			return pairRefused("PAIR_WINDOW_CLOSED");
		let receipt: Receipt | undefined;
		try {
			const candidate = this.#write((tx) => {
				const b = this.#current(tx, frame, peer);
				frame.pending = undefined;
				const spki = b.runtime.spki(b.devices, peer);
				if (spki !== pending.claim.transportSpkiSha256) return pairRefused("PAIR_WINDOW_CLOSED");
				const code = verifyPairingReveal(reveal, pending.claim);
				if (code) return pairRefused(code);
				const nd = fromBase64Url(reveal.nd);
				if (nd?.length !== 16) return pairRefused("PAIR_REVEAL_INVALID");
				const ekm = b.runtime.ekm(b.devices, peer, frame.pid as Buffer);
				let sas: string;
				try {
					sas = pairingSas(ekm, nd, pending.nh);
				} finally {
					wipe(ekm);
					wipe(Buffer.from(nd.buffer, nd.byteOffset, nd.byteLength));
				}
				const evidence = Object.freeze({
					deviceId: pending.answer.deviceId,
					window: "pairing" as const,
					role: "device" as const,
					name: pending.claim.name,
					transportSpkiSha256: spki,
					signingKey: pending.claim.signingKey,
				});
				const proof = Object.freeze(Object.create(null)) as VerifiedCandidate;
				proofs.set(proof, { owner: this, registry: b.devices, tx, window: frame, peer, evidence });
				this.#issued.add(proof);
				let recorded: CandidateRecord;
				try {
					recorded = b.runtime.record.call(b.devices, tx, proof);
					if (recorded.deviceId !== evidence.deviceId || recorded.epoch !== frame.holder.epoch)
						return unavailable();
				} finally {
					proofs.delete(proof);
					this.#issued.delete(proof);
				}
				// Whoever opened the window learns from this which device to compare.
				b.runtime.announce(b.events, tx, {
					userId: frame.principal.owner,
					deviceId: recorded.deviceId,
				});
				this.#current(tx, frame, peer);
				receipt = Object.freeze({
					candidate: recorded.deviceId,
					epoch: recorded.epoch,
					owner: frame.holder.owner,
					sas,
					at: Object.freeze(time()),
				});
				return recorded;
			});
			// A device that paired again has a new code; its earlier one no longer counts.
			this.#receipts.delete(candidate.deviceId);
			this.#read((db) => {
				const b = this.#current(db, frame, peer),
					stored = b.runtime.facts.call(b.devices, db, candidate.deviceId);
				if (
					!stored ||
					stored.window !== "pairing" ||
					stored.epoch !== candidate.epoch ||
					stored.confirmedEpoch !== null ||
					stored.spkiSha256 !== pending.claim.transportSpkiSha256 ||
					stored.approvalKey !== pending.claim.signingKey ||
					stored.name !== pending.claim.name
				)
					return unavailable();
			});
			if (!receipt || this.#receipts.size >= MAX_RECEIPTS) return unavailable();
			this.#receipts.set(receipt.candidate, receipt);
			return candidate;
		} catch (error) {
			if (isRefusal(error)) throw error;
			return pairRefused("PAIR_WINDOW_CLOSED");
		} finally {
			wipe(pending.nh);
			this.#eraseFrame(frame);
		}
	}
	#receipt(candidate: string): Receipt | undefined {
		const receipt = this.#receipts.get(candidate),
			now = time();
		if (
			receipt &&
			now.wall >= receipt.at.wall &&
			now.wall - receipt.at.wall < RECEIPT_MS &&
			now.mono - receipt.at.mono < RECEIPT_MS
		)
			return receipt;
		this.#receipts.delete(candidate);
		return undefined;
	}
	sas(candidate: string): string | undefined {
		this.#live();
		return this.#receipt(candidate)?.sas;
	}
	consume(registry: DeviceRegistry, tx: SqlTransaction, record: CandidateProof): CandidateEvidence {
		const b = this.#live();
		if (
			record.owner !== this ||
			record.registry !== registry ||
			registry !== b.devices ||
			record.tx !== tx
		)
			return unavailable();
		b.runtime.assertTransaction(b.store, tx);
		this.#current(tx, record.window, record.peer);
		if (b.runtime.spki(registry, record.peer) !== record.evidence.transportSpkiSha256)
			return unavailable();
		return record.evidence;
	}
	beginClose(): void {
		if (this.#phase === "closed") return;
		this.#phase = "closing";
		for (const proof of this.#issued) proofs.delete(proof);
		this.#issued.clear();
		this.#receipts.clear();
		for (const frame of [...this.#frames]) {
			try {
				this.#eraseFrame(frame);
			} catch {
				/* Retain for close retry. */
			}
		}
		for (const attempt of [...this.#attempts]) {
			try {
				this.#eraseAttempt(attempt);
			} catch {
				/* Retain for close retry. */
			}
		}
	}
	close(): Promise<void> {
		if (this.#closing) return this.#closing;
		this.beginClose();
		const settled = Promise.withResolvers<void>(),
			closing = settled.promise;
		this.#closing = closing;
		void Promise.resolve()
			.then(async () => {
				if (this.#initialization) await Promise.allSettled([this.#initialization]);
				await Promise.allSettled([...this.#pending]);
				let failed = false;
				for (const proof of [...this.#pinProofs])
					try {
						this.#discardPin(proof);
					} catch {
						failed = true;
					}
				for (const frame of [...this.#frames])
					try {
						this.#eraseFrame(frame);
					} catch {
						failed = true;
					}
				for (const attempt of [...this.#attempts])
					try {
						this.#eraseAttempt(attempt);
					} catch {
						failed = true;
					}
				this.#receipts.clear();
				if (failed || this.#pinProofs.size || this.#frames.size || this.#attempts.size)
					return unavailable();
				this.#phase = "closed";
			})
			.then(settled.resolve, () => {
				if (this.#closing === closing) this.#closing = undefined;
				settled.reject(new AuthzError("UNAVAILABLE"));
			});
		return closing;
	}
}

/** Consume-only extension of DeviceRegistry's original proof path; no structural minting port. */
export function takePostBootstrapPairingCandidate(
	registry: DeviceRegistry,
	tx: SqlTransaction,
	proof: unknown,
): CandidateEvidence | undefined {
	if (proof === null || typeof proof !== "object" || types.isProxy(proof)) return undefined;
	const record = proofs.get(proof);
	if (!record) return undefined;
	proofs.delete(proof);
	return record.owner.consume(registry, tx, record);
}

/**
 * The comparison code of a device recorded through a window, for the approver's review and nothing
 * else. It reads memory only, so a review can ask for it inside a transaction.
 */
export function nativePairingSas(session: HubSession): (candidateId: string) => string | undefined {
	return (candidateId) => owners.get(session)?.sas(candidateId);
}

/** Internal original-Session construction only; no service parts, endpoint or verifier option. */
export function createNativePairingWindowsHandle(
	originalSession: HubSession,
	originalMasterKey: MasterKey,
): NativePairingWindowsHandle {
	if (
		arguments.length !== 2 ||
		originalSession === null ||
		typeof originalSession !== "object" ||
		types.isProxy(originalSession) ||
		originalMasterKey === null ||
		typeof originalMasterKey !== "object" ||
		types.isProxy(originalMasterKey)
	)
		return unavailable();
	const previous = owners.get(originalSession);
	if (previous) return previous.reuse(originalMasterKey);
	const owner = new PairingWindows(originalSession, originalMasterKey);
	return owner.handle;
}
