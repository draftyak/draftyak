import { createCipheriv, randomBytes } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { unwrapKey, wrapKey } from "../../src/kernel/key-wrapping.ts";

const deciphered = vi.hoisted(() => [] as Buffer[]);
vi.mock("node:crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:crypto")>();
	const createDecipheriv = (...args: Parameters<typeof actual.createDecipheriv>) => {
		const decipher = actual.createDecipheriv(...args);
		const update = decipher.update.bind(decipher);
		decipher.update = ((data: NodeJS.ArrayBufferView) => {
			const bytes = update(data);
			deciphered.push(bytes);
			return bytes;
		}) as typeof decipher.update;
		return decipher;
	};
	return { ...actual, createDecipheriv };
});

const key = randomBytes(32);
const context = Buffer.from("DYTEST-CONTEXT");
beforeEach(() => {
	deciphered.length = 0;
});

it("wraps key bytes so that only the same key and context open them", () => {
	const plain = randomBytes(48);
	const wrapped = wrapKey(plain, key, context);
	expect(wrapped).toHaveLength(1 + 12 + 16 + 48);
	expect(wrapped.includes(plain)).toBe(false);
	expect(unwrapKey(wrapped, key, context)).toEqual(plain);
	expect(() => unwrapKey(wrapped, randomBytes(32), context)).toThrow();
	expect(() => unwrapKey(wrapped, key, Buffer.from("DYTEST-OTHER"))).toThrow();
});

it("uses a new nonce every time", () => {
	const plain = randomBytes(32);
	const nonces = Array.from({ length: 8 }, () =>
		wrapKey(plain, key, context).toString("hex", 1, 13),
	);
	expect(new Set(nonces).size).toBe(8);
});

it("opens the stored layout: version 1, nonce, tag, ciphertext", () => {
	const plain = randomBytes(32);
	const nonce = Buffer.alloc(12, 7);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(context);
	const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
	const wrapped = Buffer.concat([Buffer.from([1]), nonce, cipher.getAuthTag(), ciphertext]);
	expect(unwrapKey(wrapped, key, context)).toEqual(plain);
});

it.each([
	["version", 0],
	["nonce", 1],
	["tag", 13],
	["ciphertext", 29],
] as const)("refuses a changed %s", (_part, at) => {
	const wrapped = wrapKey(randomBytes(32), key, context);
	wrapped[at] = (wrapped[at] ?? 0) ^ 1;
	expect(() => unwrapKey(wrapped, key, context)).toThrow();
});

it.each([0, 1, 29, 4097])("refuses %i wrapped bytes", (length) => {
	expect(() => unwrapKey(Buffer.alloc(length, 1), key, context)).toThrow("Invalid wrapped key");
});

it("wraps only what it can open again", () => {
	for (const length of [1, 4067]) {
		const plain = randomBytes(length);
		expect(unwrapKey(wrapKey(plain, key, context), key, context)).toEqual(plain);
	}
	for (const length of [0, 4068])
		expect(() => wrapKey(Buffer.alloc(length), key, context)).toThrow("Key cannot be wrapped");
});

it("erases what the cipher hands back, also when the tag does not match", () => {
	const wrapped = wrapKey(randomBytes(32), key, context);
	unwrapKey(wrapped, key, context);
	expect(() => unwrapKey(wrapped, key, Buffer.from("DYTEST-OTHER"))).toThrow();
	expect(deciphered.map((bytes) => bytes.length)).toEqual([32, 32]);
	for (const bytes of deciphered) expect(bytes.every((byte) => byte === 0)).toBe(true);
});
