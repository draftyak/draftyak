import {
	createCipheriv,
	createHmac,
	createPublicKey,
	diffieHellman,
	generateKeyPairSync,
	hkdfSync,
	randomBytes,
} from "node:crypto";

export const AGE_CHUNK_BYTES = 65_536;
const TAG_BYTES = 16;
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const RECIPIENT = /^age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/;
const BECH32 = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
// "age" as the checksum reads it: the high bits of each letter, a zero, then the low bits.
const PREFIX = [3, 3, 3, 0, 1, 7, 5];
const KEY_VALUES = 52;
const X25519_SPKI = Buffer.from("302a300506032b656e032100", "hex");

/** The public key inside a native age recipient ("age1..."), or null for anything else. */
export function ageRecipientKey(text: unknown): Buffer | null {
	if (typeof text !== "string" || !RECIPIENT.test(text)) return null;
	const values = Array.from(text.slice(4), (letter) => CHARSET.indexOf(letter));
	let checksum = 1;
	for (const value of [...PREFIX, ...values]) {
		const top = checksum >>> 25;
		checksum = ((checksum & 0x1ffffff) << 5) ^ value;
		for (const [bit, generator] of BECH32.entries()) if ((top >>> bit) & 1) checksum ^= generator;
	}
	if (checksum !== 1) return null;
	const key = Buffer.alloc(32);
	let held = 0,
		bits = 0,
		at = 0;
	for (const value of values.slice(0, KEY_VALUES)) {
		held = (held << 5) | value;
		bits += 5;
		if (bits >= 8) {
			bits -= 8;
			key[at++] = held >>> bits;
			held &= (1 << bits) - 1;
		}
	}
	return held === 0 ? key : null;
}

const derived = (secret: Uint8Array, salt: Uint8Array, info: string): Buffer =>
	Buffer.from(hkdfSync("sha256", secret, salt, info, 32));
const base64 = (bytes: Buffer): string => bytes.toString("base64").replace(/=+$/, "");
function sealed(key: Buffer, nonce: Buffer, bytes: Uint8Array): Buffer {
	const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: TAG_BYTES });
	return Buffer.concat([cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
}

/**
 * Encrypts one stream to one X25519 recipient in the age v1 format (age-encryption.org/v1).
 * It can't decrypt: the file key lives only here and is erased by final() or destroy().
 */
export class AgeEncryption {
	readonly header: Buffer;
	readonly #key: Buffer;
	readonly #nonce: Buffer = Buffer.alloc(12);
	readonly #pending: Buffer = Buffer.alloc(AGE_CHUNK_BYTES);
	#used = 0;
	#open = true;
	constructor(recipientKey: Buffer) {
		if (recipientKey.length !== 32) throw new TypeError("age recipient key is invalid");
		const ephemeral = generateKeyPairSync("x25519"),
			share = ephemeral.publicKey.export({ format: "der", type: "spki" }).subarray(-32),
			shared = diffieHellman({
				privateKey: ephemeral.privateKey,
				publicKey: createPublicKey({
					key: Buffer.concat([X25519_SPKI, recipientKey]),
					format: "der",
					type: "spki",
				}),
			}),
			fileKey = randomBytes(16);
		try {
			if (shared.every((byte) => byte === 0)) throw new TypeError("age recipient key is invalid");
			const wrapKey = derived(
				shared,
				Buffer.concat([share, recipientKey]),
				"age-encryption.org/v1/X25519",
			);
			const body = sealed(wrapKey, Buffer.alloc(12), fileKey);
			wrapKey.fill(0);
			const head = `age-encryption.org/v1\n-> X25519 ${base64(share)}\n${base64(body)}\n---`,
				macKey = derived(fileKey, Buffer.alloc(0), "header"),
				mac = createHmac("sha256", macKey).update(head).digest(),
				nonce = randomBytes(16);
			macKey.fill(0);
			this.header = Buffer.concat([Buffer.from(`${head} ${base64(mac)}\n`), nonce]);
			this.#key = derived(fileKey, nonce, "payload");
		} finally {
			shared.fill(0);
			fileKey.fill(0);
		}
	}
	#seal(last: boolean): Buffer {
		this.#nonce[11] = last ? 1 : 0;
		const chunk = sealed(this.#key, this.#nonce, this.#pending.subarray(0, this.#used));
		this.#used = 0;
		for (let at = 10; at >= 0; at--) {
			const next = ((this.#nonce[at] ?? 0) + 1) & 0xff;
			this.#nonce[at] = next;
			if (next !== 0) break;
		}
		return chunk;
	}
	/** The encrypted chunks these bytes complete. A full chunk waits, since only final() may end on it. */
	update(bytes: Uint8Array): Buffer[] {
		if (!this.#open) throw new Error("age stream is closed");
		const chunks: Buffer[] = [];
		for (let offset = 0; offset < bytes.length; ) {
			if (this.#used === AGE_CHUNK_BYTES) chunks.push(this.#seal(false));
			const part = bytes.subarray(offset, offset + AGE_CHUNK_BYTES - this.#used);
			this.#pending.set(part, this.#used);
			this.#used += part.length;
			offset += part.length;
		}
		return chunks;
	}
	/** The last chunk. A stream without it doesn't decrypt, so a cut-off file is never taken for whole. */
	final(): Buffer {
		if (!this.#open) throw new Error("age stream is closed");
		try {
			return this.#seal(true);
		} finally {
			this.destroy();
		}
	}
	destroy(): void {
		this.#open = false;
		this.#key.fill(0);
		this.#pending.fill(0);
	}
}
