import {
	createDecipheriv,
	createHmac,
	createPrivateKey,
	createPublicKey,
	diffieHellman,
	hkdfSync,
	type KeyObject,
	randomBytes,
} from "node:crypto";

const LETTERS = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const CHUNK = 65_536 + 16;

function checksum(values: readonly number[]): number {
	const generator = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
	return values.reduce((state, value) => {
		const top = Math.floor(state / 2 ** 25);
		let next = ((state % 2 ** 25) * 32) ^ value;
		for (let bit = 0; bit < 5; bit++) if ((top >> bit) % 2 === 1) next ^= generator[bit] ?? 0;
		return next >>> 0;
	}, 1);
}
/** Bech32 as BIP 173 describes it, with any prefix; correct texts are padded with zero bits. */
export function bech32(prefix: string, bytes: Uint8Array, padding: string = "0"): string {
	const bits = Array.from(bytes, (byte) => byte.toString(2).padStart(8, "0")).join("");
	const data = (bits.match(/.{1,5}/g) ?? []).map((group) =>
		Number.parseInt(group.padEnd(5, padding), 2),
	);
	const codes = Array.from(prefix, (letter) => letter.charCodeAt(0));
	const expanded = [...codes.map((code) => code >> 5), 0, ...codes.map((code) => code % 32)];
	const sum = checksum([...expanded, ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
	const tail = [25, 20, 15, 10, 5, 0].map((shift) => (sum >>> shift) % 32);
	return `${prefix}1${[...data, ...tail].map((value) => LETTERS[value]).join("")}`;
}

export interface AgeIdentity {
	readonly recipient: string;
	readonly publicKey: Buffer;
	readonly privateKey: KeyObject;
}
export function ageIdentity(scalar: Uint8Array = randomBytes(32)): AgeIdentity {
	const privateKey = createPrivateKey({
		key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), scalar]),
		format: "der",
		type: "pkcs8",
	});
	const publicKey = createPublicKey(privateKey)
		.export({ format: "der", type: "spki" })
		.subarray(-32);
	return { recipient: bech32("age", publicKey), publicKey, privateKey };
}

function opened(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array): Buffer {
	const cipher = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
	cipher.setAuthTag(sealed.subarray(-16));
	return Buffer.concat([cipher.update(sealed.subarray(0, -16)), cipher.final()]);
}
const derive = (secret: Uint8Array, salt: Uint8Array, info: string): Buffer =>
	Buffer.from(hkdfSync("sha256", secret, salt, info, 32));
const unpadded = (text: string | undefined): Buffer => {
	if (!text || !/^[A-Za-z0-9+/]+$/.test(text)) throw new Error("age: bad base64");
	return Buffer.from(text, "base64");
};

/** Reads one age v1 file with one X25519 stanza. Tests only: it checks the format, it isn't fast. */
export function readAge(file: Uint8Array, identity: AgeIdentity): Buffer {
	const bytes = Buffer.from(file),
		headerEnd = bytes.indexOf("\n---") + 4,
		lineEnd = bytes.indexOf("\n", headerEnd);
	if (headerEnd < 4 || lineEnd < 0) throw new Error("age: bad header");
	const [version, stanza, body, dashes, ...rest] = bytes
			.subarray(0, headerEnd)
			.toString("latin1")
			.split("\n"),
		[arrow, type, share, ...more] = (stanza ?? "").split(" ");
	if (
		version !== "age-encryption.org/v1" ||
		arrow !== "->" ||
		type !== "X25519" ||
		dashes !== "---" ||
		rest.length > 0 ||
		more.length > 0
	)
		throw new Error("age: bad header");
	const ephemeral = unpadded(share);
	const shared = diffieHellman({
		privateKey: identity.privateKey,
		publicKey: createPublicKey({
			key: Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), ephemeral]),
			format: "der",
			type: "spki",
		}),
	});
	const wrap = derive(
		shared,
		Buffer.concat([ephemeral, identity.publicKey]),
		"age-encryption.org/v1/X25519",
	);
	const fileKey = opened(wrap, new Uint8Array(12), unpadded(body));
	if (fileKey.length !== 16) throw new Error("age: bad file key");
	const mac = createHmac("sha256", derive(fileKey, new Uint8Array(0), "header"))
		.update(bytes.subarray(0, headerEnd))
		.digest();
	const last = bytes.subarray(headerEnd, lineEnd).toString("latin1");
	if (!last.startsWith(" ") || !unpadded(last.slice(1)).equals(mac))
		throw new Error("age: bad header mac");
	const payload = bytes.subarray(lineEnd + 1),
		key = derive(fileKey, payload.subarray(0, 16), "payload"),
		stream = payload.subarray(16),
		parts: Buffer[] = [];
	if (stream.length === 0) throw new Error("age: no chunk");
	for (let index = 0, offset = 0; offset < stream.length; index++, offset += CHUNK) {
		const final = offset + CHUNK >= stream.length;
		const nonce = Buffer.alloc(12);
		nonce.writeUInt32BE(index, 7);
		nonce[11] = final ? 1 : 0;
		const part = opened(key, nonce, stream.subarray(offset, offset + CHUNK));
		if (final && index > 0 && part.length === 0) throw new Error("age: empty last chunk");
		parts.push(part);
	}
	return Buffer.concat(parts);
}
