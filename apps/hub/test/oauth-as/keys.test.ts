import {
	createDecipheriv,
	createHash,
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	type KeyObject,
	randomBytes,
	sign,
	verify,
} from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { wrapKey } from "../../src/kernel/key-wrapping.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { IssuerKeys, IssuerKeysError } from "../../src/oauth-as/keys.ts";
import type { SqliteDatabase } from "../../src/store/open.ts";
import { HubStore, type SqlTransaction } from "../../src/store/store.ts";
import {
	type CookieRow,
	fixture,
	type KeysFixture,
	openStore,
	remove,
	reopen,
	stored,
	tamper,
	wrappingKey,
} from "./keys-helpers.ts";

type Generate = (type: string, options: object, done: (...result: unknown[]) => void) => void;
const rsa = vi.hoisted(() => ({
	generated: 0,
	/** Runs when a key is ready, just before the code that asked for it gets it. */
	ready: undefined as (() => void) | undefined,
}));
vi.mock("node:crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:crypto")>();
	const generate = actual.generateKeyPair as unknown as Generate;
	const generateKeyPair: Generate = (type, options, done) =>
		generate(type, options, (...result) => {
			rsa.generated++;
			rsa.ready?.();
			done(...result);
		});
	return { ...actual, generateKeyPair };
});

const NOTHING = { signing: [], cookies: [] };
const SPARE_KID = "A".repeat(43);
const SPARE_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

/** Closed, and rotated once: a retired and an active signing key, and two cookie keys. */
let seed: KeysFixture;
let f: KeysFixture;
const load = (): Promise<IssuerKeys> => IssuerKeys.loadOrCreate(f.store, f.key);
const retire = (keys: IssuerKeys): number =>
	f.store.write((tx) => keys.retireForRestoreInTransaction(tx));
function only<T>(items: readonly T[]): T {
	const [item] = items;
	if (item === undefined || items.length !== 1) throw new Error("Expected exactly one item");
	return item;
}
const publicJwk = (keys: IssuerKeys) => only(keys.publicJwks().keys);
const privateJwk = (keys: IssuerKeys) => only(keys.signingJwks().keys);
const activeRow = () => only(stored(f.store).signing.filter(({ state }) => state === "active"));
const cookieSigner = () => only(stored(f.store).cookies.filter(({ slot }) => slot === 0));

beforeAll(async () => {
	seed = await fixture();
	const keys = await IssuerKeys.loadOrCreate(seed.store, seed.key);
	await keys.rotate();
	seed.store.checkpoint();
	seed.store.close();
});
afterAll(() => remove(seed));
beforeEach(() => {
	rsa.generated = 0;
});
afterEach(() => {
	rsa.ready = undefined;
	vi.restoreAllMocks();
	remove(f);
});

describe("with nothing stored", () => {
	beforeEach(async () => {
		f = await fixture();
	});

	it("makes the keys once and loads the same ones after a restart", async () => {
		const keys = await load();
		const signing = keys.signingJwks();
		const cookies = keys.cookieKeys();
		expect(cookies).toHaveLength(1);
		expect(stored(f.store)).toMatchObject({
			signing: [{ kid: publicJwk(keys).kid, state: "active", retired_at: null }],
			cookies: [{ slot: 0 }],
		});
		reopen(f);
		const again = await load();
		expect(again.signingJwks()).toEqual(signing);
		expect(again.cookieKeys()).toEqual(cookies);
		expect(rsa.generated).toBe(1);
	});

	it.each(["one store", "two stores"])(
		"keeps one set of keys when two callers race over %s",
		async (mode) => {
			const other = mode === "one store" ? f.store : openStore(f, f.key);
			try {
				const [first, second] = await Promise.all([load(), IssuerKeys.loadOrCreate(other, f.key)]);
				expect(rsa.generated).toBe(2);
				expect(second.signingJwks()).toEqual(first.signingJwks());
				expect(second.cookieKeys()).toEqual(first.cookieKeys());
				expect(stored(f.store)).toMatchObject({
					signing: [{ kid: publicJwk(first).kid, state: "active" }],
					cookies: [{ slot: 0 }],
				});
			} finally {
				if (other !== f.store) other.close();
			}
		},
	);

	it("writes nothing until the signing key is ready, and leaves the store free", async () => {
		let during: unknown;
		rsa.ready = () => {
			f.store.write(() => undefined);
			during = stored(f.store);
		};
		await load();
		expect(during).toEqual(NOTHING);
		expect(stored(f.store).signing).toHaveLength(1);
	});

	it.each(["master key", "store"])(
		"stores nothing when the %s closes meanwhile",
		async (closed) => {
			rsa.ready = () => (closed === "store" ? f.store.close() : f.key.destroy());
			await expect(load()).rejects.toThrow(IssuerKeysError);
			expect(rsa.generated).toBe(1);
			const key = new MasterKey(f.bytes);
			const store = openStore(f, key);
			try {
				expect(stored(store)).toEqual(NOTHING);
			} finally {
				store.close();
				key.destroy();
			}
		},
	);

	it("refuses another master key, or a destroyed one, before it makes a key", async () => {
		const wrong = new MasterKey(randomBytes(32));
		await expect(IssuerKeys.loadOrCreate(f.store, wrong)).rejects.toThrow(IssuerKeysError);
		wrong.destroy();
		await expect(IssuerKeys.loadOrCreate(f.store, wrong)).rejects.toThrow(IssuerKeysError);
		expect(rsa.generated).toBe(0);
		expect(stored(f.store)).toEqual(NOTHING);
	});

	it("refuses keys copied from another hub", async () => {
		const other = await fixture(seed);
		const { signing, cookies } = stored(other.store);
		remove(other);
		f.store.write((tx) => {
			for (const row of signing)
				tx.run("INSERT INTO main.oauth_issuer_keys VALUES(?,?,?,?,?,?)", Object.values(row));
			for (const row of cookies)
				tx.run("INSERT INTO main.oauth_cookie_keys VALUES(?,?,?,?)", Object.values(row));
		});
		await expect(load()).rejects.toThrow(IssuerKeysError);
		expect(rsa.generated).toBe(0);
		expect(stored(f.store)).toEqual({ signing, cookies });
	});

	it("refuses stand-ins for the store and the master key without calling them", async () => {
		let calls = 0;
		const hook = () => {
			calls++;
			throw new Error("DYTEST-HOOK-MUST-NOT-RUN");
		};
		const fakeStore = Object.assign(Object.create(HubStore.prototype) as HubStore, {
			assertMasterKey: hook,
			read: hook,
			write: hook,
		});
		const fakeKey = Object.assign(Object.create(MasterKey.prototype) as MasterKey, {
			derive: hook,
		});
		for (const [store, key] of [
			[fakeStore, f.key],
			[f.store, fakeKey],
			[new Proxy(f.store, { get: hook }), f.key],
			[f.store, new Proxy(f.key, { get: hook })],
		] as const)
			await expect(IssuerKeys.loadOrCreate(store, key)).rejects.toThrow(IssuerKeysError);
		expect(calls).toBe(0);
		expect(rsa.generated).toBe(0);
	});

	it("ignores methods replaced on the store and the master key", async () => {
		const hooks = [
			vi.spyOn(f.store, "assertMasterKey"),
			vi.spyOn(f.store, "read"),
			vi.spyOn(f.store, "write"),
			vi.spyOn(f.key, "derive"),
		];
		for (const hook of hooks)
			hook.mockImplementation(() => {
				throw new Error("DYTEST-OVERRIDE-MUST-NOT-RUN");
			});
		const keys = await load();
		await keys.rotate();
		expect(keys.cookieKeys()).toHaveLength(2);
		for (const hook of hooks) expect(hook).not.toHaveBeenCalled();
	});

	it("keeps to the main tables when temporary ones have the same names", async () => {
		writeFileSync(
			path.join(f.dir, "shadow/0001_shadows.sql"),
			`CREATE TEMP TABLE oauth_issuer_keys AS SELECT * FROM main.oauth_issuer_keys;
			CREATE TEMP TABLE oauth_cookie_keys AS SELECT * FROM main.oauth_cookie_keys;`,
		);
		await f.store.migrate("shadow");
		const keys = await load();
		await keys.rotate();
		expect(stored(f.store)).toMatchObject({
			signing: [{ state: "retired" }, { state: "active" }],
			cookies: [{ slot: 0 }, { slot: 1 }],
		});
		expect(retire(keys)).toBe(3);
		for (const table of ["oauth_issuer_keys", "oauth_cookie_keys"])
			expect(f.store.read((db) => db.all(`SELECT * FROM temp.${table}`))).toEqual([]);
	});
});

type Change = (db: SqliteDatabase) => void;
const sql =
	(...statements: string[]): Change =>
	(db) => {
		for (const statement of statements) db.exec(statement);
	};
const signingRow = (assignments: string): Change =>
	sql(`UPDATE oauth_issuer_keys SET ${assignments} WHERE state='active'`);
const cookieRow = (assignments: string): Change =>
	sql(`UPDATE oauth_cookie_keys SET ${assignments} WHERE slot=0`);
const flip =
	(table: string, row: string, at: number): Change =>
	(db) => {
		const { wrapped } = db.prepare(`SELECT wrapped FROM ${table} WHERE ${row}`).get() as {
			wrapped: Buffer;
		};
		wrapped[at] = (wrapped[at] ?? 0) ^ 1;
		db.prepare(`UPDATE ${table} SET wrapped=? WHERE ${row}`).run(wrapped);
	};
const damage: [string, Change][] = [
	["a signing key of another version", flip("oauth_issuer_keys", "state='active'", 0)],
	["a signing key with another nonce", flip("oauth_issuer_keys", "state='active'", 1)],
	["a signing key with another tag", flip("oauth_issuer_keys", "state='active'", 13)],
	["a signing key with other bytes", flip("oauth_issuer_keys", "state='active'", 29)],
	["another signing kid", signingRow(`kid='${SPARE_KID}'`)],
	[
		"another key's public half",
		signingRow("public_jwk=(SELECT public_jwk FROM oauth_issuer_keys WHERE state='retired')"),
	],
	["another public exponent", signingRow("public_jwk=replace(public_jwk,'AQAB','AQAC')")],
	["an extra public member", signingRow(`public_jwk=replace(public_jwk,'{','{"d":"AQAB",')`)],
	["another signing creation time", signingRow("created_at=created_at+1")],
	["an active key with a retirement time", signingRow("retired_at=created_at")],
	["an active key without its private half", signingRow("wrapped=NULL")],
	["an unknown state", signingRow("state='paused'")],
	[
		"an unknown state and no cookie keys",
		sql("UPDATE oauth_issuer_keys SET state='paused'", "DELETE FROM oauth_cookie_keys"),
	],
	[
		"a second key in an unknown state",
		sql(
			`INSERT INTO oauth_issuer_keys SELECT '${SPARE_KID}','paused',wrapped,public_jwk,created_at,NULL
			FROM oauth_issuer_keys WHERE state='active'`,
		),
	],
	["no active signing key", signingRow("state='retired',wrapped=NULL,retired_at=created_at")],
	["no cookie keys", sql("DELETE FROM oauth_cookie_keys")],
	["a cookie key of another version", flip("oauth_cookie_keys", "slot=0", 0)],
	["a cookie key with another nonce", flip("oauth_cookie_keys", "slot=0", 1)],
	["a cookie key with another tag", flip("oauth_cookie_keys", "slot=0", 13)],
	["a cookie key with other bytes", flip("oauth_cookie_keys", "slot=0", 29)],
	["a second cookie key with other bytes", flip("oauth_cookie_keys", "slot=1", 29)],
	["another cookie kid", cookieRow(`kid='${SPARE_ID}'`)],
	["another cookie creation time", cookieRow("created_at=created_at+1")],
	["a missing first cookie key", sql("DELETE FROM oauth_cookie_keys WHERE slot=0")],
	[
		"swapped cookie keys",
		sql("UPDATE oauth_cookie_keys SET slot=slot+2", "UPDATE oauth_cookie_keys SET slot=3-slot"),
	],
];

/** Puts a signing key in the active one's place, described and wrapped as the hub would do it. */
function forge(privateKey: KeyObject): void {
	const publicKey = createPublicKey(privateKey);
	const kid = createHash("sha256")
		.update(publicKey.export({ format: "der", type: "spki" }))
		.digest("base64url");
	const jwk = { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" };
	const { created_at } = activeRow();
	const context = canonicalize({ createdAt: created_at, format: 1, kid });
	const wrapped = wrapKey(
		privateKey.export({ format: "der", type: "pkcs8" }),
		wrappingKey(f.key),
		Buffer.from(`draftyak/v1/issuer-key/signing\n${context}`),
	);
	tamper(f, (db) => {
		db.prepare(
			"UPDATE oauth_issuer_keys SET kid=?,wrapped=?,public_jwk=? WHERE state='active'",
		).run(kid, wrapped, canonicalize(jwk));
	});
}
const unfit: [string, () => KeyObject][] = [
	["a 1024-bit RSA key", () => generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey],
	[
		"an RSA key with exponent 3",
		() => generateKeyPairSync("rsa", { modulusLength: 2048, publicExponent: 3 }).privateKey,
	],
	["an elliptic curve key", () => generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey],
];

/** Puts a cookie key in this row, wrapped as the hub would do it. */
function forgeCookie(bytes: Buffer, { slot, kid, created_at }: Omit<CookieRow, "wrapped">): void {
	const context = canonicalize({ createdAt: created_at, format: 1, kid, slot });
	const wrapped = wrapKey(
		bytes,
		wrappingKey(f.key),
		Buffer.from(`draftyak/v1/issuer-key/cookie\n${context}`),
	);
	tamper(f, (db) => {
		const put = db.prepare("REPLACE INTO oauth_cookie_keys VALUES(?,?,?,?)");
		put.run(slot, kid, wrapped, created_at);
	});
}

const calls: ((keys: IssuerKeys) => unknown)[] = [
	(keys) => keys.signingJwks(),
	(keys) => keys.publicJwks(),
	(keys) => keys.cookieKeys(),
	(keys) => keys.rotate(),
	(keys) => retire(keys),
];
const endings: [string, (keys: IssuerKeys) => void][] = [
	["it is locked", (keys) => keys.lock()],
	["the master key is destroyed", () => f.key.destroy()],
];
const interruptions: [string, (keys: IssuerKeys) => void][] = [
	...endings,
	["the keys are retired", (keys) => retire(keys)],
	[
		"the stored key is damaged",
		() =>
			f.store.write((tx) =>
				tx.run("UPDATE main.oauth_issuer_keys SET wrapped=zeroblob(64) WHERE state='active'"),
			),
	],
];

describe("with keys stored", () => {
	beforeEach(async () => {
		f = await fixture(seed);
	});

	it("publishes only the public half of the key that signs", async () => {
		const keys = await load();
		const jwk = publicJwk(keys);
		const publicKey = createPublicKey({ key: jwk, format: "jwk" });
		expect(publicKey.asymmetricKeyDetails?.modulusLength).toBe(2048);
		expect(jwk).toStrictEqual({
			kty: "RSA",
			n: expect.any(String),
			e: "AQAB",
			kid: createHash("sha256")
				.update(publicKey.export({ format: "der", type: "spki" }))
				.digest("base64url"),
			alg: "RS256",
			use: "sig",
		});
		const signing = privateJwk(keys);
		const { d, p, q, dp, dq, qi, ...rest } = signing;
		expect(rest).toStrictEqual(jwk);
		const published = JSON.stringify(keys.publicJwks());
		for (const member of [d, p, q, dp, dq, qi]) expect(published).not.toContain(member);
		const data = Buffer.from("DYTEST-TOKEN");
		const signature = sign("sha256", data, createPrivateKey({ key: signing, format: "jwk" }));
		expect(verify("sha256", data, publicKey, signature)).toBe(true);
	});

	it("wraps each key with AES-256-GCM for its own use and row", async () => {
		const keys = await load();
		const key = wrappingKey(f.key);
		const open = (wrapped: Buffer, context: string): Buffer => {
			const decipher = createDecipheriv("aes-256-gcm", key, wrapped.subarray(1, 13));
			decipher.setAAD(Buffer.from(context));
			decipher.setAuthTag(wrapped.subarray(13, 29));
			return Buffer.concat([decipher.update(wrapped.subarray(29)), decipher.final()]);
		};
		const { kid, wrapped, created_at } = activeRow();
		const pkcs8 = open(
			wrapped ?? Buffer.alloc(0),
			`draftyak/v1/issuer-key/signing\n{"createdAt":${created_at},"format":1,"kid":"${kid}"}`,
		);
		expect(
			createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" }).export({ format: "jwk" }).d,
		).toBe(privateJwk(keys).d);
		const cookies = stored(f.store).cookies.map((row) =>
			open(
				row.wrapped,
				`draftyak/v1/issuer-key/cookie\n{"createdAt":${row.created_at},"format":1,"kid":"${row.kid}","slot":${row.slot}}`,
			),
		);
		expect(cookies).toEqual(keys.cookieKeys());
	});

	it("hands out cookie keys as copies in memory of their own", async () => {
		const keys = await load();
		const cookies = keys.cookieKeys();
		expect(cookies.map((bytes) => bytes.buffer.byteLength)).toEqual([32, 32]);
		const saved = cookies.map((bytes) => bytes.toString("hex"));
		for (const bytes of cookies) bytes.fill(0);
		expect(keys.cookieKeys().map((bytes) => bytes.toString("hex"))).toEqual(saved);
	});

	it.each(damage)("refuses %s and makes no new key", async (_name, change) => {
		const untouched = stored(f.store);
		tamper(f, change);
		const damaged = stored(f.store);
		expect(damaged).not.toEqual(untouched);
		await expect(load()).rejects.toThrow(IssuerKeysError);
		expect(rsa.generated).toBe(0);
		expect(stored(f.store)).toEqual(damaged);
	});

	it.each(unfit)("refuses %s, however well it is described and wrapped", async (_name, make) => {
		forge(make());
		await expect(load()).rejects.toThrow(IssuerKeysError);
	});

	it("takes a 2048-bit RSA key described and wrapped the same way", async () => {
		const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
		forge(privateKey);
		expect(privateJwk(await load()).d).toBe(privateKey.export({ format: "jwk" }).d);
	});

	it("refuses a third cookie key, however well it is wrapped", async () => {
		forgeCookie(randomBytes(32), { slot: 2, kid: SPARE_ID, created_at: 1 });
		await expect(load()).rejects.toThrow(IssuerKeysError);
	});

	it.each([31, 33])(
		"refuses a cookie key of %i bytes, however well it is wrapped",
		async (size) => {
			forgeCookie(randomBytes(size), cookieSigner());
			await expect(load()).rejects.toThrow(IssuerKeysError);
		},
	);

	it("takes a 32-byte cookie key wrapped the same way", async () => {
		const bytes = randomBytes(32);
		forgeCookie(bytes, cookieSigner());
		expect((await load()).cookieKeys()[0]).toEqual(bytes);
	});

	it("refuses with one fixed error that carries nothing else", async () => {
		const keys = await load();
		const refusal = (call: () => unknown): Promise<unknown> =>
			Promise.resolve()
				.then(call)
				.then(
					() => undefined,
					(error: unknown) => error,
				);
		tamper(f, flip("oauth_cookie_keys", "slot=0", 29));
		const errors = [await refusal(() => keys.cookieKeys()), await refusal(load)];
		f.store.close();
		errors.push(await refusal(() => keys.cookieKeys()), await refusal(load));
		for (const error of errors) {
			expect(error).toBeInstanceOf(IssuerKeysError);
			expect(String(error)).toBe("IssuerKeysError: Issuer keys unavailable");
			expect({ ...(error as IssuerKeysError) }).toEqual({
				name: "IssuerKeysError",
				code: "ISSUER_KEYS_UNAVAILABLE",
			});
			expect(error).not.toHaveProperty("cause");
			expect(inspect(error, { showHidden: true })).not.toContain(path.basename(f.dir));
		}
	});

	it("rotates to new keys and keeps the last cookie key for cookies already out", async () => {
		const keys = await load();
		const { generation } = keys;
		const [signer] = keys.cookieKeys();
		const before = stored(f.store);
		await keys.rotate();
		expect(keys.generation).not.toBe(generation);
		const [first, second, ...others] = keys.cookieKeys();
		expect(others).toEqual([]);
		expect(second).toEqual(signer);
		expect(first).not.toEqual(signer);
		const after = stored(f.store);
		expect(after.signing).toHaveLength(3);
		expect(after.signing[1]).toEqual({
			...before.signing[1],
			state: "retired",
			wrapped: null,
			retired_at: expect.any(Number),
		});
		expect(activeRow().kid).toBe(publicJwk(keys).kid);
		expect(before.signing.map(({ kid }) => kid)).not.toContain(activeRow().kid);
		expect(after.cookies[1]?.kid).toBe(before.cookies[0]?.kid);
		const signing = keys.signingJwks();
		reopen(f);
		const again = await load();
		expect(again.signingJwks()).toEqual(signing);
		expect(again.cookieKeys()).toEqual([first, second]);
	});

	it("rotates when the clock has gone back", async () => {
		const { created_at } = activeRow();
		const keys = await IssuerKeys.loadOrCreate(f.store, f.key, { wallMs: () => 1_000 });
		await keys.rotate();
		expect(stored(f.store).signing.slice(1)).toMatchObject([
			{ state: "retired", created_at, retired_at: created_at },
			{ state: "active", created_at: 1_000, retired_at: null },
		]);
	});

	it.each(interruptions)(
		"stores nothing from a rotation when %s meanwhile",
		async (_event, happen) => {
			const keys = await load();
			let before: unknown;
			rsa.ready = () => {
				happen(keys);
				before = stored(f.store);
			};
			await expect(keys.rotate()).rejects.toThrow(IssuerKeysError);
			expect(rsa.generated).toBe(1);
			expect(stored(f.store)).toEqual(before);
		},
	);

	it("keeps the stored keys and the generation when a rotation fails halfway", async () => {
		let now = Date.now();
		const keys = await IssuerKeys.loadOrCreate(f.store, f.key, { wallMs: () => now });
		const { generation } = keys;
		const signing = keys.signingJwks();
		const before = stored(f.store);
		// Past what an id can hold, so the new cookie key, the last row written, is refused.
		now = 2 ** 49;
		await expect(keys.rotate()).rejects.toThrow(IssuerKeysError);
		expect(stored(f.store)).toEqual(before);
		expect(keys.signingJwks()).toEqual(signing);
		expect(keys.generation).toBe(generation);
	});

	it("tells everyone who holds the store's keys about a rotation", async () => {
		const keys = await load();
		const other = await load();
		const { generation } = other;
		await keys.rotate();
		expect(other.generation).not.toBe(generation);
		expect(other.signingJwks()).toEqual(keys.signingJwks());
	});

	it.each(endings)("refuses every call once %s", async (_event, end) => {
		const keys = await load();
		const before = stored(f.store);
		end(keys);
		for (const call of calls) await expect(async () => call(keys)).rejects.toThrow(IssuerKeysError);
		expect(rsa.generated).toBe(0);
		expect(stored(f.store)).toEqual(before);
	});

	it("locks only itself, and changes only its own generation", async () => {
		const keys = await load();
		const other = await load();
		const { generation } = keys;
		expect(other.generation).toBe(generation);
		keys.lock();
		const locked = keys.generation;
		expect(locked).not.toBe(generation);
		keys.lock();
		expect(keys.generation).toBe(locked);
		expect(other.generation).toBe(generation);
		expect(other.cookieKeys()).toHaveLength(2);
	});

	it("retires every key for a restore, so the next load makes new ones", async () => {
		const keys = await load();
		const { generation } = keys;
		const { kid } = publicJwk(keys);
		expect(retire(keys)).toBe(3);
		expect(keys.generation).not.toBe(generation);
		const after = stored(f.store);
		expect(after.signing.map(({ state, wrapped }) => [state, wrapped])).toEqual([
			["retired", null],
			["retired", null],
		]);
		expect(after.cookies).toEqual([]);
		expect(() => keys.signingJwks()).toThrow(IssuerKeysError);
		expect(retire(keys)).toBe(0);
		const next = await load();
		expect(publicJwk(next).kid).not.toBe(kid);
		expect(next.cookieKeys()).toHaveLength(1);
	});

	it("keeps the stored keys when the restore rolls back, yet changes the generation", async () => {
		const keys = await load();
		const { generation } = keys;
		const signing = keys.signingJwks();
		const before = stored(f.store);
		expect(() =>
			f.store.write((tx) => {
				keys.retireForRestoreInTransaction(tx);
				throw new Error("DYTEST-ROLLBACK");
			}),
		).toThrow("DYTEST-ROLLBACK");
		expect(stored(f.store)).toEqual(before);
		expect(keys.signingJwks()).toEqual(signing);
		expect(keys.generation).not.toBe(generation);
	});

	it("retires damaged keys too", async () => {
		const keys = await load();
		f.store.write((tx) => tx.run("UPDATE main.oauth_cookie_keys SET wrapped=zeroblob(61)"));
		expect(() => keys.cookieKeys()).toThrow(IssuerKeysError);
		expect(retire(keys)).toBe(3);
		expect((await load()).cookieKeys()).toHaveLength(1);
	});

	it("retires nothing when a private key would be left behind", async () => {
		const keys = await load();
		tamper(f, signingRow("state='paused'"));
		const before = stored(f.store);
		expect(() => retire(keys)).toThrow(IssuerKeysError);
		expect(stored(f.store)).toEqual(before);
	});

	it("retires only inside a live write of its own store", async () => {
		const keys = await load();
		const { generation } = keys;
		const before = stored(f.store);
		const refused = (tx: SqlTransaction): void => {
			expect(() => keys.retireForRestoreInTransaction(tx)).toThrow(IssuerKeysError);
		};
		const other = await fixture(seed);
		try {
			other.store.write(refused);
			expect(stored(other.store)).toEqual(before);
		} finally {
			remove(other);
		}
		f.store.read((db) => refused(db as SqlTransaction));
		let ended: SqlTransaction | undefined;
		f.store.write((tx) => {
			refused({ ...tx });
			ended = tx;
		});
		refused(ended as SqlTransaction);
		expect(stored(f.store)).toEqual(before);
		expect(keys.generation).toBe(generation);
	});

	it("keeps key bytes out of the database files, the rows and anything printed", async () => {
		const keys = await load();
		await keys.rotate();
		const { d, p, q, dp, dq, qi } = privateJwk(keys);
		const secrets = [
			...[d, p, q, dp, dq, qi].map((member) => Buffer.from(member, "base64url")),
			...keys.cookieKeys(),
		];
		const rows = stored(f.store);
		const saved = [
			...["", "-wal"].map((suffix) => readFileSync(`${f.filename}${suffix}`)),
			...[...rows.signing, ...rows.cookies].map(({ wrapped }) => wrapped ?? Buffer.alloc(0)),
		];
		const printed = [
			inspect(keys, { depth: null, showHidden: true }),
			JSON.stringify(keys.publicJwks()),
			...rows.signing.map(({ public_jwk }) => public_jwk),
		].join("\n");
		for (const secret of secrets) {
			for (const bytes of saved) expect(bytes.includes(secret)).toBe(false);
			for (const encoding of ["base64", "base64url", "hex"] as const)
				expect(printed).not.toContain(secret.toString(encoding));
		}
		expect(JSON.stringify(keys)).toBe('"[REDACTED]"');
	});

	it.each([
		["another kid", `kid='${SPARE_KID}'`, "active", "identity is fixed"],
		["another public half", "public_jwk='{}'", "active", "identity is fixed"],
		["another creation time", "created_at=0", "active", "identity is fixed"],
		[
			"a retired key that keeps its private half",
			"state='retired',retired_at=created_at",
			"active",
			"CHECK",
		],
		[
			"a retired key made active",
			"state='active',retired_at=NULL",
			"retired",
			"retirement is final",
		],
	])("has a schema that refuses %s", (_name, assignments, state, reason) => {
		const before = stored(f.store);
		expect(() =>
			f.store.write((tx) =>
				tx.run(`UPDATE main.oauth_issuer_keys SET ${assignments} WHERE state='${state}'`),
			),
		).toThrow(reason);
		expect(stored(f.store)).toEqual(before);
	});

	it("has a schema that keeps one active key, every retired one and two 32-byte cookie keys", () => {
		const before = stored(f.store);
		const run = (statement: string) => () => f.store.write((tx) => tx.run(statement));
		expect(
			run(
				`INSERT INTO main.oauth_issuer_keys SELECT '${SPARE_KID}',state,wrapped,public_jwk,created_at,retired_at
				FROM main.oauth_issuer_keys WHERE state='active'`,
			),
		).toThrow("UNIQUE");
		expect(run("DELETE FROM main.oauth_issuer_keys")).toThrow("never deleted");
		expect(run("UPDATE main.oauth_cookie_keys SET slot=2 WHERE slot=1")).toThrow("CHECK");
		for (const size of [60, 62])
			expect(run(`UPDATE main.oauth_cookie_keys SET wrapped=zeroblob(${size})`)).toThrow("CHECK");
		expect(stored(f.store)).toEqual(before);
	});
});
