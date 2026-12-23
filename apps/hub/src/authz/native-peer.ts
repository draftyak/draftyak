import { createHash, X509Certificate } from "node:crypto";
import { createServer, type Server, TLSSocket } from "node:tls";
import { types } from "node:util";
import { exportSpki } from "@draftyak/protocol/sign";
import { refuseSessionTickets } from "../identity/device-pairing/session-tickets.ts";
import { DeviceRegistry, isDeviceRegistry } from "../identity/devices.ts";
import { HubIdentity } from "../identity/hub-key.ts";
import { AuthzError } from "./errors.ts";

/** Issued only by this listener's completed native TLS handshake; never a wire principal. */
export interface NativeDevicePeer {
	readonly __nativeDevicePeer: never;
}
interface Connection {
	readonly registry: DeviceRegistry;
	readonly socket: TLSSocket;
	readonly spki: string;
	active: boolean;
}
const peers = new WeakMap<NativeDevicePeer, Connection>();
const tlsKey = HubIdentity.prototype.tlsPrivateKey;
const socketAddress = TLSSocket.prototype.address;
const socketCertificate = TLSSocket.prototype.getCertificate;
const refused = (): never => {
	throw new AuthzError("PEER_REFUSED");
};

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

/** Public endpoint DATA from this exact live server connection; no listener or peer is adopted. */
export interface NativePeerEndpoint {
	readonly address: "127.0.0.1";
	readonly port: number;
	readonly hid: string;
}
export function nativePeerEndpoint(
	registry: DeviceRegistry,
	peer: NativeDevicePeer,
): NativePeerEndpoint {
	try {
		const bound = connection(registry, peer);
		const address = Reflect.apply(socketAddress, bound.socket, []);
		if (
			address === null ||
			typeof address !== "object" ||
			types.isProxy(address) ||
			!("address" in address) ||
			address.address !== "127.0.0.1" ||
			!("family" in address) ||
			address.family !== "IPv4" ||
			!("port" in address) ||
			typeof address.port !== "number" ||
			!Number.isSafeInteger(address.port) ||
			address.port < 1 ||
			address.port > 65535
		)
			return refused();
		const certificate = Reflect.apply(socketCertificate, bound.socket, []);
		const raw = Object.getOwnPropertyDescriptor(certificate, "raw")?.value;
		if (!types.isUint8Array(raw) || raw.byteLength < 1 || raw.byteLength > 16384) return refused();
		const publicKey = new X509Certificate(raw).publicKey;
		const hid = createHash("sha256")
			.update(Buffer.from(exportSpki(publicKey), "base64url"))
			.digest("hex");
		if (connection(registry, peer) !== bound) return refused();
		return Object.freeze({ address: "127.0.0.1", port: address.port, hid });
	} catch {
		return refused();
	}
}

/** The retained local sidecar transport. LAN listeners require their separate bind policy. */
export class NativeDeviceTls {
	readonly #server!: Server;
	readonly #connections = new Set<Connection>();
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
						if (
							this.#closed ||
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
						const bound: Connection = { registry, socket, spki, active: true };
						peers.set(peer, bound);
						this.#connections.add(bound);
						socket.once("close", () => {
							bound.active = false;
							this.#connections.delete(bound);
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
			this.#server.on("tlsClientError", (_error, socket) => socket.destroy());
			this.#server.on("error", () => {});
		} catch {
			refused();
		} finally {
			key?.fill(0);
		}
	}
	async listen(): Promise<number> {
		if (this.#closed || this.#started) return refused();
		this.#started = new Promise<void>((resolve, reject) => {
			const failed = (): void => {
				reject(new AuthzError("UNAVAILABLE"));
			};
			this.#server.once("error", failed);
			this.#server.listen(0, "127.0.0.1", () => {
				this.#server.off("error", failed);
				resolve();
			});
		});
		await this.#started;
		const address = this.#server.address();
		if (this.#closed || !address || typeof address === "string") return refused();
		return address.port;
	}
	/** All calls share one shutdown: it awaits a pending listen, then the listener's close. */
	close(): Promise<void> {
		this.#closing ??= this.#shutdown();
		return this.#closing;
	}
	async #shutdown(): Promise<void> {
		this.#closed = true;
		for (const bound of this.#connections) {
			bound.active = false;
			bound.socket.destroy();
		}
		await this.#started?.catch(() => {});
		if (this.#server.listening)
			await new Promise<void>((resolve) => this.#server.close(() => resolve()));
	}
}
