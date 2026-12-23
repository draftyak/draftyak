import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

// Version 1: a version byte, a 12-byte nonce, a 16-byte tag, then the AES-256-GCM ciphertext.
const HEADER_BYTES = 29;
const MAX_WRAPPED_BYTES = 4096;

/** The caller owns `plain` and `key` and erases both. */
export function wrapKey(plain: Uint8Array, key: Uint8Array, aad: Uint8Array): Buffer {
	if (plain.length < 1 || plain.length > MAX_WRAPPED_BYTES - HEADER_BYTES)
		throw new Error("Key cannot be wrapped");
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	cipher.setAAD(aad);
	const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
	return Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag(), ciphertext]);
}

/** Returns the authenticated key bytes, which the caller owns and erases. */
export function unwrapKey(wrapped: Uint8Array, key: Uint8Array, aad: Uint8Array): Buffer {
	const bytes = Buffer.from(wrapped);
	if (bytes.length <= HEADER_BYTES || bytes.length > MAX_WRAPPED_BYTES || bytes[0] !== 1)
		throw new Error("Invalid wrapped key");
	const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(1, 13));
	decipher.setAAD(aad);
	decipher.setAuthTag(bytes.subarray(13, HEADER_BYTES));
	let first: Buffer | undefined;
	let last: Buffer | undefined;
	try {
		first = decipher.update(bytes.subarray(HEADER_BYTES));
		last = decipher.final();
		return Buffer.concat([first, last]);
	} finally {
		first?.fill(0);
		last?.fill(0);
	}
}
