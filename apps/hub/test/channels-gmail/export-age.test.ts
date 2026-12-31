import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	AGE_CHUNK_BYTES,
	AgeEncryption,
	ageRecipientKey,
} from "../../src/channels/gmail/export/age.ts";
import { ageIdentity, bech32, readAge } from "./age-reader.ts";

// Written by the npm package age-encryption for the identity whose secret bytes are 1 to 32.
const FOREIGN_RECIPIENT = "age1q73he0q5yzfu3d64msd3p6rvksnrwjk3d2598mgtmlqt9wrdr37q2vrn72";
const FOREIGN_FILE =
	"YWdlLWVuY3J5cHRpb24ub3JnL3YxCi0+IFgyNTUxOSBMRWRRS1lwZnBDZDRiODNVOG9PQnJab1d1dzBxcFdTS3ZFTHRZMHh0" +
	"bVRBCmNyeG8xcGl1WnIwZ1k2S1Nqeko0YlQyZmdOY2k2Z3FiOVpabWNoM3U0VDgKLS0tIGhMYTJoUW1zNEgvMU9pRktJZkNB" +
	"YytQUk93WU82UGROZEJFOUJ3dWllM3MKzmvg5nx6E22srN3sar41WavIlWoO472hZ0M8Ielxdcgy1b2NWCyIsOGy87WazHSW" +
	"eq8v772bzQpOJyAlEqq5f5ElZWYT8gymmwQhTr7v";
const HEADER = 184;
const SEALED_CHUNK = AGE_CHUNK_BYTES + 16;

function encrypted(plain: Uint8Array, recipientKey: Buffer, step = 50_000): Buffer {
	const age = new AgeEncryption(recipientKey),
		parts = [age.header];
	for (let offset = 0; offset < plain.length; offset += step)
		parts.push(...age.update(plain.subarray(offset, offset + step)));
	parts.push(age.final());
	return Buffer.concat(parts);
}

describe("age encryption", () => {
	it.each([
		0,
		1,
		AGE_CHUNK_BYTES - 1,
		AGE_CHUNK_BYTES,
		AGE_CHUNK_BYTES + 1,
		3 * AGE_CHUNK_BYTES,
		3 * AGE_CHUNK_BYTES + 77,
	])("gives %i bytes back to the recipient", (length) => {
		const identity = ageIdentity(),
			plain = randomBytes(length),
			chunks = Math.max(1, Math.ceil(length / AGE_CHUNK_BYTES));
		for (const step of [1 + Math.floor(length / 3), length + 1, AGE_CHUNK_BYTES]) {
			const file = encrypted(plain, identity.publicKey, step);
			expect(readAge(file, identity).equals(plain)).toBe(true);
			expect(file.length).toBe(HEADER + length + chunks * 16);
		}
	});

	it("is unreadable for another identity and after any change or cut", () => {
		const identity = ageIdentity(),
			plain = randomBytes(2 * AGE_CHUNK_BYTES + 10),
			file = encrypted(plain, identity.publicKey);
		expect(() => readAge(file, ageIdentity())).toThrow();
		for (const at of [30, 90, 140, 170, 190, HEADER + SEALED_CHUNK, file.length - 1]) {
			const changed = Buffer.from(file);
			changed[at] = (changed[at] ?? 0) ^ 1;
			expect(() => readAge(changed, identity)).toThrow();
		}
		// Even a cut between two chunks shows, because only the last chunk says that it is the last.
		for (const length of [file.length - 1, HEADER + 2 * SEALED_CHUNK, HEADER + 5, HEADER])
			expect(() => readAge(file.subarray(0, length), identity)).toThrow();
	});

	it("uses new keys for every file and holds nothing back in clear", () => {
		const identity = ageIdentity(),
			plain = Buffer.alloc(1_000, "dytest-plain "),
			first = encrypted(plain, identity.publicKey),
			second = encrypted(plain, identity.publicKey);
		expect(first.subarray(22).equals(second.subarray(22))).toBe(false);
		expect(first.subarray(HEADER).equals(second.subarray(HEADER))).toBe(false);
		expect(Buffer.concat([first, second]).includes("dytest")).toBe(false);
	});

	it("ends once", () => {
		const age = new AgeEncryption(ageIdentity().publicKey);
		age.update(randomBytes(10));
		age.final();
		expect(() => age.final()).toThrow("closed");
		expect(() => age.update(randomBytes(1))).toThrow("closed");
		const dropped = new AgeEncryption(ageIdentity().publicKey);
		dropped.destroy();
		expect(() => dropped.update(randomBytes(1))).toThrow("closed");
		expect(() => dropped.final()).toThrow("closed");
	});

	it("refuses a key that isn't one", () => {
		expect(() => new AgeEncryption(Buffer.alloc(31, 1))).toThrow();
		// The zero point would make the shared secret known to everyone.
		expect(() => new AgeEncryption(Buffer.alloc(32))).toThrow();
	});
});

describe("the reader of these tests", () => {
	it("opens the file of another age implementation, and its recipient is the same", () => {
		const identity = ageIdentity(Buffer.from(Array.from({ length: 32 }, (_, index) => index + 1)));
		expect(identity.recipient).toBe(FOREIGN_RECIPIENT);
		expect(ageRecipientKey(FOREIGN_RECIPIENT)).toEqual(identity.publicKey);
		expect(readAge(Buffer.from(FOREIGN_FILE, "base64"), identity).toString()).toBe(
			"dytest: written by another age implementation\n",
		);
	});
});

describe("age recipients", () => {
	it("reads the key of a native recipient", () => {
		for (let round = 0; round < 50; round++) {
			const identity = ageIdentity();
			expect(ageRecipientKey(identity.recipient)).toEqual(identity.publicKey);
		}
	});

	it("refuses everything else", () => {
		const { recipient, publicKey } = ageIdentity();
		for (let at = 4; at < recipient.length; at++) {
			const letter = recipient[at] === "q" ? "p" : "q";
			expect(ageRecipientKey(recipient.slice(0, at) + letter + recipient.slice(at + 1))).toBeNull();
		}
		for (const value of [
			recipient.toUpperCase(),
			` ${recipient}`,
			`${recipient}\n`,
			recipient.slice(0, -1),
			bech32("age", publicKey.subarray(1)),
			bech32("age", Buffer.concat([publicKey, Buffer.from([0x10])])),
			bech32("age", publicKey, "1"),
			bech32("agex", publicKey),
			bech32("age-secret-key-", publicKey).toUpperCase(),
			"ssh-ed25519 AAAA",
			"",
			null,
			undefined,
			42,
			[recipient],
			{ toString: () => recipient },
		])
			expect(ageRecipientKey(value)).toBeNull();
	});
});
