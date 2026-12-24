import {
	createHash,
	createPublicKey,
	generateKeyPairSync,
	type KeyObject,
	randomBytes,
} from "node:crypto";
import { type ConnectionOptions, connect } from "node:tls";
import { exportSpki } from "@draftyak/protocol/sign";
import { X509CertificateGenerator } from "@peculiar/x509";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

export interface TlsCredentials {
	readonly key: string;
	readonly cert: string;
}
export interface TlsAttempt {
	/** What the server wrote after the handshake; empty when it refused the connection. */
	readonly greeting: string;
	readonly protocol: string | null;
	readonly tickets: number;
	readonly session: Buffer | undefined;
	readonly reused: boolean;
}

type KeyKind = "P-256" | "P-384" | "RSA";

const KINDS = {
	"P-256": {
		pair: () => generateKeyPairSync("ec", { namedCurve: "prime256v1" }),
		key: { name: "ECDSA", namedCurve: "P-256" },
		signing: { name: "ECDSA", hash: "SHA-256" },
	},
	"P-384": {
		pair: () => generateKeyPairSync("ec", { namedCurve: "secp384r1" }),
		key: { name: "ECDSA", namedCurve: "P-384" },
		signing: { name: "ECDSA", hash: "SHA-384" },
	},
	RSA: {
		pair: () => generateKeyPairSync("rsa", { modulusLength: 2048 }),
		key: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
		signing: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
	},
} as const;

/** A self-signed client certificate and its private key, made for one test. */
export async function tlsCredentials(kind: KeyKind): Promise<TlsCredentials> {
	const { pair, key, signing } = KINDS[kind];
	const { privateKey, publicKey }: { privateKey: KeyObject; publicKey: KeyObject } = pair();
	const certificate = await X509CertificateGenerator.createSelfSigned({
		name: "CN=DYTEST device",
		serialNumber: `01${randomBytes(19).toString("hex")}`,
		notBefore: new Date(Date.now() - 60_000),
		notAfter: new Date(Date.now() + 86_400_000),
		keys: {
			privateKey: privateKey.toCryptoKey(key, false, ["sign"]),
			publicKey: publicKey.toCryptoKey(key, true, ["verify"]),
		} as CryptoKeyPair,
		signingAlgorithm: signing,
	});
	return {
		key: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
		cert: certificate.toString("pem"),
	};
}

export function spkiPin(credentials: TlsCredentials): string {
	return createHash("sha256")
		.update(Buffer.from(exportSpki(createPublicKey(credentials.key)), "base64url"))
		.digest("hex");
}

/** One real TLS connection, followed until the server closes it. */
export function attemptTls(port: number, options: ConnectionOptions = {}): Promise<TlsAttempt> {
	requireLoopbackNetworkGuard();
	return new Promise((resolve, reject) => {
		const socket = connect({ host: "127.0.0.1", port, rejectUnauthorized: false, ...options });
		let greeting = "",
			tickets = 0,
			protocol: string | null = null,
			reused = false,
			session: Buffer | undefined;
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error("TLS attempt did not settle"));
		}, 5_000);
		socket.once("secureConnect", () => {
			protocol = socket.getProtocol();
			reused = socket.isSessionReused();
		});
		socket.on("session", (value) => {
			tickets++;
			session = value;
		});
		socket.on("data", (chunk) => {
			greeting += chunk.toString("latin1");
		});
		socket.on("error", () => {});
		socket.once("close", () => {
			clearTimeout(timer);
			resolve({ greeting, protocol, tickets, session, reused });
		});
	});
}
