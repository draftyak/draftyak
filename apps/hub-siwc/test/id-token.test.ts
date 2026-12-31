import { createHash, createHmac, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { expect, it, vi } from "vitest";
import { SIWC_TOKEN_MAX_BYTES } from "../src/auth-host.ts";
import { type SiwcJsonWebKey, verifySiwcIdToken } from "../src/id-token.ts";
import { SiwcSignInError } from "../src/sign-in-error.ts";

// Every token is minted here at run time from keys made for this file.

const ISSUER = "https://auth.openai.com";
const CLIENT = "client-dytest-0001";
const NONCE = "nonce-dytest-0001";
const SUBJECT = "DYTEST-user-000001";
const EMAIL = "dytest-owner@auth.draftyak.example";
const NOW = Date.UTC(2026, 0, 5, 9, 0, 0);
const NOW_S = NOW / 1000;
const RSA_KID = "rsa-key-1";
const EC_KID = "ec-key-1";

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
const small = generateKeyPairSync("rsa", { modulusLength: 2047 });

function jwk(key: KeyObject, kid: string, extra: Partial<SiwcJsonWebKey> = {}): SiwcJsonWebKey {
	return { ...(key.export({ format: "jwk" }) as SiwcJsonWebKey), kid, use: "sig", ...extra };
}
const KEYS: readonly SiwcJsonWebKey[] = [jwk(rsa.publicKey, RSA_KID), jwk(ec.publicKey, EC_KID)];

const b64 = (value: unknown): string =>
	Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

const CLAIMS = {
	iss: ISSUER,
	aud: [CLIENT],
	sub: SUBJECT,
	email: EMAIL,
	iat: NOW_S,
	exp: NOW_S + 3_600,
	nonce: NONCE,
};

interface Mint {
	readonly claims?: Record<string, unknown>;
	readonly drop?: readonly string[];
	readonly header?: Record<string, unknown>;
	readonly signer?: Signer;
	readonly body?: string;
}

type Signer = "rsa" | "ec" | "other" | "small";

function signed(input: string, signer: Signer): string {
	if (signer === "ec")
		return sign("sha256", Buffer.from(input), {
			key: ec.privateKey,
			dsaEncoding: "ieee-p1363",
		}).toString("base64url");
	const pair = signer === "rsa" ? rsa : signer === "small" ? small : other;
	return sign("sha256", Buffer.from(input), pair.privateKey).toString("base64url");
}

function parts(options: Mint = {}): { head: string; body: string; signer: Signer } {
	const signer = options.signer ?? "rsa";
	const claims: Record<string, unknown> = { ...CLAIMS, ...options.claims };
	for (const name of options.drop ?? []) delete claims[name];
	const header = {
		alg: signer === "ec" ? "ES256" : "RS256",
		kid: signer === "ec" ? EC_KID : RSA_KID,
		typ: "JWT",
		...options.header,
	};
	return { head: b64(header), body: options.body ?? b64(claims), signer };
}

function mint(options: Mint = {}): string {
	const { head, body, signer } = parts(options);
	return `${head}.${body}.${signed(`${head}.${body}`, signer)}`;
}

function check(keys: () => Promise<readonly SiwcJsonWebKey[]> = async () => KEYS) {
	return { issuer: ISSUER, clientId: CLIENT, nonce: NONCE, nowMs: NOW, keys };
}

async function refused(token: string, keys?: () => Promise<readonly SiwcJsonWebKey[]>) {
	const error = await verifySiwcIdToken(token, check(keys)).then(
		() => undefined,
		(thrown: unknown) => thrown,
	);
	expect(error).toBeInstanceOf(SiwcSignInError);
	expect((error as SiwcSignInError).code).toBe("ID_TOKEN_INVALID");
	return (error as SiwcSignInError).facts.detail;
}

// A token of exactly `bytes` bytes, padded through a claim and a header member.
function sized(bytes: number): string {
	const signature = signed("probe", "rsa").length;
	for (let extra = 0; extra < 4; extra++)
		for (let pad = 0; pad < bytes; pad++) {
			const { head, body } = parts({
				claims: { pad: "p".repeat(pad) },
				header: { x: "y".repeat(extra) },
			});
			const length = head.length + body.length + signature + 2;
			if (length === bytes)
				return mint({ claims: { pad: "p".repeat(pad) }, header: { x: "y".repeat(extra) } });
			if (length > bytes) break;
		}
	throw new Error("no token of that size");
}

it("Valid tokens", async () => {
	expect(await verifySiwcIdToken(mint(), check())).toEqual({ subject: SUBJECT, email: EMAIL });
	expect(await verifySiwcIdToken(mint({ signer: "ec" }), check())).toEqual({
		subject: SUBJECT,
		email: EMAIL,
	});
	expect(await verifySiwcIdToken(mint({ claims: { aud: CLIENT } }), check())).toEqual({
		subject: SUBJECT,
		email: EMAIL,
	});
});

it("Header and key refusals", async () => {
	const token = mint();
	const [head, body, signature] = token.split(".") as [string, string, string];
	const flipped = `${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`;
	expect(await refused(`${head}.${body}.${flipped}`)).toBe("signature");
	expect(await refused(`${head}.${body}.`)).toBe("signature");
	const none = b64({ alg: "none", kid: RSA_KID });
	expect(await refused(`${none}.${body}.`)).toBe("signature");
	const hs = b64({ alg: "HS256", kid: RSA_KID });
	const secret = rsa.publicKey.export({ format: "pem", type: "spki" });
	const mac = createHmac("sha256", secret).update(`${hs}.${body}`).digest("base64url");
	expect(await refused(`${hs}.${body}.${mac}`)).toBe("signature");
	for (const alg of [["RS256"], [["RS256"]], { toString: 0 }, 256])
		expect(await refused(mint({ header: { alg } }))).toBe("signature");
	expect(await refused(mint({ signer: "ec", header: { alg: ["ES256"] } }))).toBe("signature");
	const shared = async () => [jwk(ec.publicKey, "shared")];
	expect(await refused(mint({ header: { kid: "shared" } }), shared)).toBe("unknown signing key");
	const encryption = async () => [jwk(rsa.publicKey, RSA_KID, { use: "enc" })];
	expect(await refused(mint(), encryption)).toBe("unknown signing key");
	expect(await refused(mint({ header: { kid: "nobody" } }))).toBe("unknown signing key");
	const keyless = b64({ alg: "RS256" });
	expect(await refused(`${keyless}.${body}.${signed(`${keyless}.${body}`, "rsa")}`)).toBe(
		"unknown signing key",
	);
	for (const kid of ["k".repeat(257), "", "rsa key", "kid-\u00e9", 7])
		expect(await refused(mint({ header: { kid } }))).toBe("malformed");
	const longest = "k".repeat(256);
	const withLongest = async () => [jwk(rsa.publicKey, longest)];
	expect(await verifySiwcIdToken(mint({ header: { kid: longest } }), check(withLongest))).toEqual({
		subject: SUBJECT,
		email: EMAIL,
	});
});

it("The key comes only from the key set", async () => {
	const planted = {
		jwk: jwk(other.publicKey, "planted"),
		jku: "https://auth.openai.com/planted.json",
		x5u: "https://auth.openai.com/planted.pem",
	};
	expect(await refused(mint({ signer: "other", header: { ...planted, kid: "planted" } }))).toBe(
		"unknown signing key",
	);
	expect(await refused(mint({ signer: "other", header: planted }))).toBe("signature");
	expect(await verifySiwcIdToken(mint({ header: planted }), check())).toEqual({
		subject: SUBJECT,
		email: EMAIL,
	});
	const keys = vi.fn(async () => KEYS);
	expect(await refused(mint({ header: { crit: ["exp"] } }), keys)).toBe("malformed");
	expect(keys).not.toHaveBeenCalled();
});

it("Claims", async () => {
	expect(await refused(mint({ claims: { iss: "https://auth.openai.com/" } }))).toBe("issuer");
	expect(await refused(mint({ claims: { iss: "https://other.example" } }))).toBe("issuer");
	expect(await refused(mint({ claims: { aud: ["someone-else"] } }))).toBe("audience");
	expect(await refused(mint({ claims: { aud: [] } }))).toBe("audience");
	expect(await refused(mint({ drop: ["aud"] }))).toBe("audience");
	const many = (count: number) => [CLIENT, ...Array.from({ length: count - 1 }, (_, i) => `a${i}`)];
	expect(await refused(mint({ claims: { aud: many(17), azp: CLIENT } }))).toBe("audience");
	for (const odd of [5, null])
		expect(await refused(mint({ claims: { aud: [CLIENT, odd], azp: CLIENT } }))).toBe("audience");
	expect(
		await verifySiwcIdToken(mint({ claims: { aud: many(16), azp: CLIENT } }), check()),
	).toMatchObject({ subject: SUBJECT });
	expect(await refused(mint({ claims: { aud: [CLIENT, "x"], azp: "x" } }))).toBe(
		"authorized party",
	);
	expect(await refused(mint({ claims: { aud: [CLIENT, "x"] } }))).toBe("authorized party");
	expect(
		await verifySiwcIdToken(mint({ claims: { aud: [CLIENT, "x"], azp: CLIENT } }), check()),
	).toMatchObject({ subject: SUBJECT });
	for (const aud of [[CLIENT], CLIENT])
		for (const azp of ["x", 5, null])
			expect(await refused(mint({ claims: { aud, azp } }))).toBe("authorized party");
	expect(
		await verifySiwcIdToken(mint({ claims: { aud: CLIENT, azp: CLIENT } }), check()),
	).toMatchObject({ subject: SUBJECT });
	expect(await refused(mint({ claims: { exp: NOW_S - 30 } }))).toBe("expired");
	expect(await verifySiwcIdToken(mint({ claims: { exp: NOW_S - 29 } }), check())).toMatchObject({
		subject: SUBJECT,
	});
	expect(await refused(mint({ drop: ["exp"] }))).toBe("malformed");
	expect(await verifySiwcIdToken(mint({ claims: { iat: NOW_S + 30 } }), check())).toMatchObject({
		subject: SUBJECT,
	});
	expect(await refused(mint({ claims: { iat: NOW_S + 31 } }))).toBe("issued in the future");
	expect(await refused(mint({ drop: ["iat"] }))).toBe("malformed");
	expect(await refused(mint({ claims: { iat: "now" } }))).toBe("malformed");
	expect(await refused(mint({ drop: ["sub"] }))).toBe("subject");
	for (const sub of ["", "s".repeat(256), "a b", "user-\u00e9", 42])
		expect(await refused(mint({ claims: { sub } }))).toBe("subject");
	expect(await verifySiwcIdToken(mint({ claims: { sub: "!".repeat(255) } }), check())).toEqual({
		subject: "!".repeat(255),
		email: EMAIL,
	});
	const longest = `${"e".repeat(254 - "@x.example".length)}@x.example`;
	expect(await verifySiwcIdToken(mint({ claims: { email: longest } }), check())).toEqual({
		subject: SUBJECT,
		email: longest,
	});
	for (const email of [`e${longest}`, 7, null, ""])
		expect(await verifySiwcIdToken(mint({ claims: { email } }), check())).toEqual({
			subject: SUBJECT,
		});
});

it("The nonce", async () => {
	expect(await refused(mint({ claims: { nonce: "nonce-other" } }))).toBe("nonce");
	expect(await refused(mint({ drop: ["nonce"] }))).toBe("nonce");
	const refresh = { ...check(), refresh: true } as Parameters<typeof verifySiwcIdToken>[1];
	const error = await verifySiwcIdToken(mint({ drop: ["nonce"] }), refresh).catch(
		(thrown: SiwcSignInError) => thrown,
	);
	expect((error as SiwcSignInError).facts.detail).toBe("nonce");
	expect(verifySiwcIdToken.length).toBe(2);
});

it("A clock reading that isn't a finite number refuses", async () => {
	const old = mint({ claims: { exp: 1, iat: 0 } });
	for (const nowMs of [Number.NaN, undefined, "soon", String(NOW), Infinity, -Infinity]) {
		const error = await verifySiwcIdToken(old, { ...check(), nowMs: nowMs as number }).then(
			() => undefined,
			(thrown: unknown) => thrown,
		);
		expect(error).toBeInstanceOf(SiwcSignInError);
		expect((error as SiwcSignInError).facts).toEqual({ detail: "malformed" });
	}
	expect(await refused(old)).toBe("expired");
});

it("The form and the cap", async () => {
	const exact = sized(SIWC_TOKEN_MAX_BYTES);
	expect(Buffer.byteLength(exact)).toBe(7_168);
	expect(await verifySiwcIdToken(exact, check())).toMatchObject({ subject: SUBJECT });
	const keys = vi.fn(async () => KEYS);
	expect(await refused(`${exact}A`, keys)).toBe("too large");
	expect(Buffer.byteLength(`${exact}A`)).toBe(7_169);
	expect(keys).not.toHaveBeenCalled();
	const [head, body, signature] = mint().split(".") as [string, string, string];
	for (const token of [
		`${head}.${body}`,
		`${head}.${body}.${signature}.${signature}`,
		"",
		`${head}+.${body}.${signature}`,
		`${head}.${body}=.${signature}`,
		`${head}.${body}.${signature}/`,
		`${head}.${body}.A`,
		`${b64("[]")}.${body}.${signature}`,
		`${head}.${b64('"claims"')}.${signature}`,
		`${head}.${b64("null")}.${signature}`,
		`${head}.${b64("{not json")}.${signature}`,
		`.${body}.${signature}`,
	])
		expect(await refused(token)).toBe("malformed");
	const repeated = b64(`{"iss":"${ISSUER}","sub":"a","sub":"b"}`);
	expect(await refused(mint({ body: repeated }))).toBe("malformed");
	const repeatedHead = b64(`{"alg":"RS256","kid":"${RSA_KID}","kid":"${RSA_KID}"}`);
	expect(await refused(`${repeatedHead}.${body}.${signature}`)).toBe("malformed");
	// One more character on a part whose length is a multiple of 4 changes no decoded byte.
	const whole =
		[0, 1, 2]
			.map((pad) => parts({ claims: { pad: "p".repeat(pad) } }).body)
			.find((part) => part.length % 4 === 0) ?? "";
	expect([head.length % 4, whole.length % 4]).toEqual([0, 0]);
	for (const input of [`${head}A.${body}`, `${head}.${whole}A`])
		expect(await refused(`${input}.${signed(input, "rsa")}`)).toBe("malformed");
	for (const token of [7, null, undefined, { length: 3 }])
		expect(await refused(token as unknown as string)).toBe("malformed");
});

it("Key set failures", async () => {
	expect(
		await refused(mint(), async () => {
			throw new Error("down");
		}),
	).toBe("jwks unavailable");
	expect(await refused(mint(), async () => [])).toBe("jwks unavailable");
	expect(await refused(mint(), async () => ({ keys: KEYS }) as unknown as SiwcJsonWebKey[])).toBe(
		"jwks unavailable",
	);
	expect(await refused(mint(), async () => [{ kid: RSA_KID, kty: "RSA" }])).toBe(
		"jwks unavailable",
	);
	const wide = generateKeyPairSync("ec", { namedCurve: "P-384" });
	expect(await refused(mint({ signer: "ec" }), async () => [jwk(wide.publicKey, EC_KID)])).toBe(
		"jwks unavailable",
	);
	const many = Array.from({ length: 65 }, (_, i) => jwk(rsa.publicKey, `k${i}`));
	expect(await refused(mint(), async () => [...many, ...KEYS])).toBe("jwks unavailable");
	const own = jwk(rsa.publicKey, RSA_KID);
	expect(await refused(mint(), async () => [...many.slice(0, 64), own])).toBe("jwks unavailable");
	expect(
		await verifySiwcIdToken(
			mint(),
			check(async () => [...many.slice(0, 63), own]),
		),
	).toMatchObject({ subject: SUBJECT });
	expect(
		await verifySiwcIdToken(
			mint(),
			check(async () => [null as unknown as SiwcJsonWebKey, own]),
		),
	).toMatchObject({ subject: SUBJECT });
	for (const extra of [
		{ alg: "PS256" },
		{ alg: "RS512" },
		{ alg: "RSA-OAEP", key_ops: ["encrypt"], use: undefined },
		{ key_ops: ["encrypt"] },
		{ key_ops: [] },
		{ key_ops: "verify" as unknown as string[] },
	])
		expect(await refused(mint(), async () => [jwk(rsa.publicKey, RSA_KID, extra)])).toBe(
			"unknown signing key",
		);
	const declared = async () => [jwk(ec.publicKey, EC_KID, { alg: "RS256" })];
	expect(await refused(mint({ signer: "ec" }), declared)).toBe("unknown signing key");
	const weak = async () => [jwk(small.publicKey, RSA_KID)];
	expect(await refused(mint({ signer: "small" }), weak)).toBe("jwks unavailable");
	// With e = 1 a token's padded digest is its own signature: that key is refused, as is an even e.
	const { head, body } = parts();
	const digest = createHash("sha256").update(`${head}.${body}`).digest();
	const info = Buffer.from("3031300d060960864801650304020105000420", "hex");
	const padded = Buffer.concat([
		Buffer.from([0, 1]),
		Buffer.alloc(256 - 3 - info.length - digest.length, 0xff),
		Buffer.from([0]),
		info,
		digest,
	]);
	const forged = `${head}.${body}.${padded.toString("base64url")}`;
	for (const e of ["AQ", "BA"])
		expect(await refused(forged, async () => [jwk(rsa.publicKey, RSA_KID, { e })])).toBe(
			"jwks unavailable",
		);
	const exact = async () => [
		jwk(rsa.publicKey, RSA_KID, { alg: "RS256", key_ops: ["verify"] }),
		jwk(ec.publicKey, EC_KID, { alg: "ES256", key_ops: ["sign", "verify"] }),
	];
	for (const signer of ["rsa", "ec"] as const)
		expect(await verifySiwcIdToken(mint({ signer }), check(exact))).toMatchObject({
			subject: SUBJECT,
		});
});

it("Refusals hold no token or claim", async () => {
	const tokens = [
		mint({ claims: { nonce: "nonce-other" } }),
		mint({ claims: { iss: "https://other.example" } }),
		mint({ claims: { aud: ["someone-else"] } }),
		mint({ header: { kid: "nobody" } }),
		mint({ claims: { sub: "a b" } }),
		`${mint()}.extra`,
	];
	for (const token of tokens) {
		const error = await verifySiwcIdToken(token, check()).catch((thrown: unknown) => thrown);
		expect(error).toBeInstanceOf(SiwcSignInError);
		const text = [
			String(error),
			(error as Error).message,
			JSON.stringify((error as SiwcSignInError).facts),
			JSON.stringify(error),
		].join("\n");
		for (const secret of [
			token,
			SUBJECT,
			EMAIL,
			NONCE,
			CLIENT,
			"nonce-other",
			"someone-else",
			"nobody",
			"https://other.example",
			"other.example",
			"a b",
		])
			expect(text).not.toContain(secret);
		expect((error as Error).cause).toBeUndefined();
	}
});
