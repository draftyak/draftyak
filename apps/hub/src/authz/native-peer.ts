import { createHash, X509Certificate } from "node:crypto";
import type { Socket } from "node:net";
import { createServer, type Server, TLSSocket } from "node:tls";
import { types } from "node:util";
import { exportSpki } from "@draftyak/protocol/sign";
import { type DeviceBind, hostPort, isDeviceBind } from "../identity/device-pairing/addresses.ts";
import { refuseSessionTickets } from "../identity/device-pairing/session-tickets.ts";
import { DeviceRegistry, isDeviceRegistry } from "../identity/devices.ts";
import { HubIdentity } from "../identity/hub-key.ts";
import { AuthzError } from "./errors.ts";

/**
 * Issued only by this listener's completed native TLS handshake, or held for a draft that such a
 * connection asked for; never a wire principal.
 */
export interface NativeDevicePeer {
	readonly __nativeDevicePeer: never;
}
/** The address one listener holds. */
export interface NativeListenerAddress {
	readonly address: string;
	readonly port: number;
}
interface Connection {
	readonly registry: DeviceRegistry;
	readonly socket: TLSSocket;
	readonly spki: string;
	readonly listener: NativeListenerAddress;
	active: boolean;
}
interface Hold {
	readonly registry: DeviceRegistry;
	readonly spki: string;
	active: boolean;
}
const peers = new WeakMap<NativeDevicePeer, Connection>();
const holds = new WeakMap<NativeDevicePeer, Hold>();
const held = new WeakMap<DeviceRegistry, Set<Hold>>();
const listening = new WeakMap<DeviceRegistry, Set<string>>();
const tlsKey = HubIdentity.prototype.tlsPrivateKey;
const socketAddress = TLSSocket.prototype.address;
const socketCertificate = TLSSocket.prototype.getCertificate;
const REPLY_GRACE_MS = 1_000;
const live = new WeakMap<DeviceRegistry, Set<Connection>>();
const refused = (): never => {
	throw new AuthzError("PEER_REFUSED");
};

export type NativeListenFailure = "denied" | "address-missing" | "in-use" | "failed";
const LISTEN_FAILURES: Readonly<Record<string, NativeListenFailure>> = Object.freeze({
	EACCES: "denied",
	EPERM: "denied",
	EADDRNOTAVAIL: "address-missing",
	EADDRINUSE: "in-use",
});
/** Why the system refused a listener, without its own diagnostic. */
export class NativeListenError extends AuthzError {
	readonly failure: NativeListenFailure;
	constructor(error: NodeJS.ErrnoException) {
		super("UNAVAILABLE");
		this.failure = LISTEN_FAILURES[error.code ?? ""] ?? "failed";
	}
}

function connection(registry: DeviceRegistry, peer: NativeDevicePeer): Connection {
	if (typeof peer !== "object" || peer === null || types.isProxy(peer)) return refused();
	const bound = peers.get(peer);
	if (
		!bound ||
		bound.registry !== registry ||
		!bound.active ||
		bound.socket.destroyed ||
		bound.socket.readableEnded ||
		bound.socket.writableEnded
	)
		return refused();
	return bound;
}

/** Internal native adapters only: these methods do not accept a structural socket or key hash. */
export function nativePeerSpki(registry: DeviceRegistry, peer: NativeDevicePeer): string {
	return connection(registry, peer).spki;
}

/** A device's own request to draft, which goes on after its connection has ended. */
export interface HeldDevicePeer {
	readonly peer: NativeDevicePeer;
	release(): void;
}
/**
 * Every API request has its own connection, which ends with the answer; a draft takes longer. The
 * held peer names the same device until it is released or the device is revoked. It counts wherever
 * the right to draft is asked for, and nowhere else. The device's rights are read again at every use.
 */
export function holdNativeDevicePeer(
	registry: DeviceRegistry,
	peer: NativeDevicePeer,
): HeldDevicePeer {
	const hold: Hold = { registry, spki: connection(registry, peer).spki, active: true };
	const kept = Object.freeze(Object.create(null)) as NativeDevicePeer;
	const open = held.get(registry) ?? new Set<Hold>();
	holds.set(kept, hold);
	held.set(registry, open.add(hold));
	return Object.freeze({
		peer: kept,
		release: () => {
			hold.active = false;
			open.delete(hold);
		},
	});
}
/** For the right to draft only: a held peer counts here like the connection it came from. */
export function nativeDraftingPeerSpki(registry: DeviceRegistry, peer: NativeDevicePeer): string {
	const hold = holds.get(peer);
	if (hold === undefined) return connection(registry, peer).spki;
	return hold.registry === registry && hold.active ? hold.spki : refused();
}

export function nativePeerEkm(
	registry: DeviceRegistry,
	peer: NativeDevicePeer,
	pid: Uint8Array,
): Uint8Array {
	return connection(registry, peer).socket.exportKeyingMaterial(
		32,
		"EXPERIMENTAL-draftyak-pair-v1",
		Buffer.from(pid),
	);
}

/** Every `host:port` where this registry's devices can connect right now. */
export function nativeListenerEndpoints(registry: DeviceRegistry): readonly string[] {
	return [...(listening.get(registry) ?? [])];
}
/** The listener this exact live connection arrived at, checked against its own socket. */
export function nativePeerListener(
	registry: DeviceRegistry,
	peer: NativeDevicePeer,
): NativeListenerAddress {
	const { listener, socket } = connection(registry, peer);
	const local = Reflect.apply(socketAddress, socket, []);
	if (
		local === null ||
		typeof local !== "object" ||
		types.isProxy(local) ||
		!("address" in local) ||
		local.address !== listener.address ||
		!("port" in local) ||
		local.port !== listener.port
	)
		return refused();
	return listener;
}

/** Public endpoint DATA from this exact live server connection; no listener or peer is adopted. */
export interface NativePeerEndpoint extends NativeListenerAddress {
	readonly hid: string;
}
export function nativePeerEndpoint(
	registry: DeviceRegistry,
	peer: NativeDevicePeer,
): NativePeerEndpoint {
	try {
		const bound = connection(registry, peer);
		const { address, port } = nativePeerListener(registry, peer);
		const certificate = Reflect.apply(socketCertificate, bound.socket, []);
		const raw = Object.getOwnPropertyDescriptor(certificate, "raw")?.value;
		if (!types.isUint8Array(raw) || raw.byteLength < 1 || raw.byteLength > 16384) return refused();
		const publicKey = new X509Certificate(raw).publicKey;
		const hid = createHash("sha256")
			.update(Buffer.from(exportSpki(publicKey), "base64url"))
			.digest("hex");
		if (connection(registry, peer) !== bound) return refused();
		return Object.freeze({ address, port, hid });
	} catch {
		return refused();
	}
}

/** One device listener: the hub's own loopback one, or one at a bind an admin recorded. */
export class NativeDeviceTls {
	readonly #server!: Server;
	readonly #registry: DeviceRegistry;
	readonly #connections = new Set<Connection>();
	/** Every socket the server took, also before its handshake is over. */
	readonly #sockets = new Set<Socket>();
	#listener: NativeListenerAddress | undefined;
	#closed = false;
	#started: Promise<void> | undefined;
	#closing: Promise<void> | undefined;
	constructor(
		registry: DeviceRegistry,
		identity: HubIdentity,
		onPeer: (peer: NativeDevicePeer, socket: TLSSocket) => void,
	) {
		if (
			!isDeviceRegistry(registry) ||
			types.isProxy(identity) ||
			typeof onPeer !== "function" ||
			types.isProxy(onPeer)
		)
			refused();
		this.#registry = registry;
		let key: Buffer | undefined;
		try {
			DeviceRegistry.prototype.assertIdentity.call(registry, identity);
			key = tlsKey.call(identity);
			this.#server = createServer(
				{
					key,
					cert: identity.certificate,
					minVersion: "TLSv1.3",
					maxVersion: "TLSv1.3",
					requestCert: true,
					rejectUnauthorized: false,
					handshakeTimeout: 5_000,
				},
				(socket) => {
					try {
						// Devices use self-signed certificates; possession is authenticated by the native
						// handshake, then the registry pin and pairing exporter decide authority.
						const certificate = socket.getPeerX509Certificate();
						const listener = this.#listener;
						if (
							this.#closed ||
							!listener ||
							socket.getProtocol() !== "TLSv1.3" ||
							socket.isSessionReused() ||
							!certificate ||
							certificate.publicKey.asymmetricKeyType !== "ec" ||
							certificate.publicKey.asymmetricKeyDetails?.namedCurve !== "prime256v1"
						)
							return socket.destroy();
						const spki = createHash("sha256")
							.update(Buffer.from(exportSpki(certificate.publicKey), "base64url"))
							.digest("hex");
						const peer = Object.freeze(Object.create(null)) as NativeDevicePeer;
						const bound: Connection = { registry, socket, spki, listener, active: true };
						peers.set(peer, bound);
						this.#connections.add(bound);
						const open = live.get(registry) ?? new Set<Connection>();
						live.set(registry, open.add(bound));
						socket.once("close", () => {
							bound.active = false;
							this.#connections.delete(bound);
							open.delete(bound);
						});
						socket.on("error", () => {
							bound.active = false;
							socket.destroy();
						});
						onPeer(peer, socket);
					} catch {
						socket.destroy();
					}
				},
			);
			refuseSessionTickets(this.#server);
			this.#server.maxConnections = 128;
			this.#server.on("connection", (socket: Socket) => {
				this.#sockets.add(socket);
				socket.once("close", () => this.#sockets.delete(socket));
			});
			this.#server.on("tlsClientError", (_error, socket) => socket.destroy());
			this.#server.on("error", () => {});
		} catch {
			refused();
		} finally {
			key?.fill(0);
		}
	}
	/**
	 * Listens on a free loopback port, or at exactly this recorded bind; never anywhere else.
	 * `ended` hears when the system has stopped taking connections there, which is for good.
	 */
	async listen(bind?: DeviceBind, ended?: () => void): Promise<number> {
		if (this.#closed || this.#started || (bind !== undefined && !isDeviceBind(bind)))
			return refused();
		const { address, port } = bind ?? { address: "127.0.0.1", port: 0 };
		this.#started = new Promise<void>((resolve, reject) => {
			const failed = (error: NodeJS.ErrnoException): void => reject(new NativeListenError(error));
			this.#server.once("error", failed);
			this.#server.listen(port, address, () => {
				this.#server.off("error", failed);
				if (ended) this.#server.once("error", ended);
				this.#hold(address);
				resolve();
			});
		});
		await this.#started;
		if (this.#closed || !this.#listener) return refused();
		return this.#listener.port;
	}
	#hold(address: string): void {
		const local = this.#server.address();
		if (this.#closed || !local || typeof local === "string" || local.address !== address) return;
		this.#listener = Object.freeze({ address, port: local.port });
		const held = listening.get(this.#registry) ?? new Set<string>();
		listening.set(this.#registry, held.add(hostPort(address, local.port)));
	}
	/** All calls share one shutdown: it awaits a pending listen, then the listener's close. */
	close(): Promise<void> {
		this.#closing ??= this.#shutdown();
		return this.#closing;
	}
	async #shutdown(): Promise<void> {
		this.#closed = true;
		if (this.#listener)
			listening.get(this.#registry)?.delete(hostPort(this.#listener.address, this.#listener.port));
		for (const bound of this.#connections) {
			bound.active = false;
			bound.socket.destroy();
		}
		// The server's close would wait for one that never finishes its handshake.
		for (const socket of this.#sockets) socket.destroy();
		await this.#started?.catch(() => {});
		if (this.#server.listening)
			await new Promise<void>((resolve) => this.#server.close(() => resolve()));
	}
}

/**
 * Ends every live connection of one transport key; their peers, held ones too, refuse from this
 * call on. The connection that asked for it may still flush its answer before its socket is
 * destroyed.
 */
export function closeNativeDeviceConnections(
	registry: DeviceRegistry,
	spkiSha256: string,
	answering?: NativeDevicePeer,
): number {
	for (const hold of held.get(registry) ?? []) if (hold.spki === spkiSha256) hold.active = false;
	const kept = answering === undefined ? undefined : peers.get(answering);
	let ended = 0;
	for (const bound of [...(live.get(registry) ?? [])]) {
		if (bound.spki !== spkiSha256) continue;
		bound.active = false;
		ended++;
		if (bound === kept) setTimeout(() => bound.socket.destroy(), REPLY_GRACE_MS).unref();
		else bound.socket.destroy();
	}
	return ended;
}
