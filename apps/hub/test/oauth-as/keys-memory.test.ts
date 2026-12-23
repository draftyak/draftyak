import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IssuerKeys, IssuerKeysError } from "../../src/oauth-as/keys.ts";
import { fixture, type KeysFixture, remove } from "./keys-helpers.ts";

type Generate = (type: string, options: object, done: (...result: unknown[]) => void) => void;
/** The memory of every plain key that is derived, drawn, generated or unwrapped. */
const observed = vi.hoisted(() => ({
	derived: [] as Uint8Array[],
	drawn: [] as Uint8Array[],
	generated: [] as Uint8Array[],
	unwrapped: [] as Uint8Array[],
}));
vi.mock("node:crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:crypto")>();
	const generate = actual.generateKeyPair as unknown as Generate;
	const generateKeyPair: Generate = (type, options, done) =>
		generate(type, options, (...result) => {
			observed.generated.push(result[2] as Buffer);
			done(...result);
		});
	const hkdfSync = (...args: Parameters<typeof actual.hkdfSync>) => {
		const key = actual.hkdfSync(...args);
		observed.derived.push(new Uint8Array(key));
		return key;
	};
	const randomBytes = (size: number) => {
		const bytes = actual.randomBytes(size);
		if (size === 32) observed.drawn.push(bytes);
		return bytes;
	};
	return { ...actual, generateKeyPair, hkdfSync, randomBytes };
});
vi.mock("../../src/kernel/key-wrapping.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/kernel/key-wrapping.ts")>();
	const unwrapKey = (...args: Parameters<typeof actual.unwrapKey>) => {
		const plain = actual.unwrapKey(...args);
		observed.unwrapped.push(plain);
		return plain;
	};
	return { ...actual, unwrapKey };
});

/** Checks that every key seen since the last call is erased, and counts them. */
function erased(): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const [kind, keys] of Object.entries(observed)) {
		for (const key of keys)
			expect(
				key.every((byte) => byte === 0),
				kind,
			).toBe(true);
		counts[kind] = keys.length;
		keys.length = 0;
	}
	return counts;
}

let f: KeysFixture;
beforeEach(async () => {
	f = await fixture();
	for (const keys of Object.values(observed)) keys.length = 0;
});
afterEach(() => remove(f));

it("erases every plain key by the time a call returns, and keeps none for the next", async () => {
	const keys = await IssuerKeys.loadOrCreate(f.store, f.key);
	expect(erased()).toMatchObject({ drawn: 1, generated: 1, unwrapped: 2 });
	keys.signingJwks();
	keys.publicJwks();
	keys.cookieKeys();
	expect(erased()).toEqual({ derived: 6, drawn: 0, generated: 0, unwrapped: 6 });
	await keys.rotate();
	expect(erased()).toMatchObject({ drawn: 1, generated: 1, unwrapped: 4 });
	f.store.write((tx) => keys.retireForRestoreInTransaction(tx));
	expect(erased()).toEqual({ derived: 2, drawn: 0, generated: 0, unwrapped: 0 });
});

it("erases the signing key that loses a race", async () => {
	await Promise.all([
		IssuerKeys.loadOrCreate(f.store, f.key),
		IssuerKeys.loadOrCreate(f.store, f.key),
	]);
	expect(erased()).toMatchObject({ drawn: 1, generated: 2, unwrapped: 4 });
});

it("erases them when a call fails", async () => {
	let now = 1_000;
	const keys = await IssuerKeys.loadOrCreate(f.store, f.key, { wallMs: () => now });
	erased();
	// Past what an id can hold, so the rotation fails with every new key already made.
	now = 2 ** 49;
	await expect(keys.rotate()).rejects.toThrow(IssuerKeysError);
	expect(erased()).toMatchObject({ drawn: 1, generated: 1, unwrapped: 4 });
	f.store.write((tx) => tx.run("UPDATE main.oauth_cookie_keys SET wrapped=zeroblob(61)"));
	expect(() => keys.signingJwks()).toThrow(IssuerKeysError);
	expect(erased()).toEqual({ derived: 2, drawn: 0, generated: 0, unwrapped: 1 });
});
