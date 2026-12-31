import { createPublicKey, type KeyObject, verify, type webcrypto } from "node:crypto";
import { parseStrict } from "@draftyak/protocol/jcs";
import { SIWC_TOKEN_MAX_BYTES } from "./auth-host.ts";
import { SiwcSignInError } from "./sign-in-error.ts";

// The sign-in's ID-token checks (ADR 0009). Ported from spike S7 (src/id-token.ts); the key set
// comes from the caller, never from the token's own headers.

export type SiwcJsonWebKey = webcrypto.JsonWebKey & { readonly kid?: string };

export interface SiwcIdTokenCheck {
	readonly issuer: string;
	readonly clientId: string;
	readonly nonce: string;
	readonly nowMs: number;
	readonly keys: () => Promise<readonly SiwcJsonWebKey[]>;
}

export interface SiwcIdentity {
	readonly subject: string;
	readonly email?: string;
}

const SKEW_S = 30;
const AUDIENCES_MAX = 16;
const EMAIL_MAX_BYTES = 254;
const KEYS_MAX = 64;
const RSA_BITS_MIN = 2_048;
const PART = /^[A-Za-z0-9_-]*$/;
const KID = /^[!-~]{1,256}$/;
const SUBJECT = /^[!-~]{1,255}$/;
const ALGORITHMS: ReadonlyMap<string, { readonly kty: "RSA" | "EC" }> = new Map([
	["RS256", { kty: "RSA" }],
	["ES256", { kty: "EC" }],
]);

const bad = (detail: string): SiwcSignInError =>
	new SiwcSignInError("ID_TOKEN_INVALID", { detail });

type Members = Readonly<Record<string, unknown>>;

function decoded(part: string): Members {
	if (part === "" || !PART.test(part) || part.length % 4 === 1) throw bad("malformed");
	let value: unknown;
	try {
		value = parseStrict(Buffer.from(part, "base64url"));
	} catch {
		throw bad("malformed");
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw bad("malformed");
	return value as Members;
}

const own = (members: Members, name: string): unknown =>
	Object.hasOwn(members, name) ? members[name] : undefined;

// A key-set entry for this token: its kid and kty, for verifying, and its alg when it names one.
function matches(key: unknown, kid: string, alg: string, kty: "RSA" | "EC"): boolean {
	if (typeof key !== "object" || key === null) return false;
	const { kid: id, kty: type, use, alg: named, key_ops: ops } = key as SiwcJsonWebKey;
	return (
		id === kid &&
		type === kty &&
		(use === undefined || use === "sig") &&
		(named === undefined || named === alg) &&
		(ops === undefined || (Array.isArray(ops) && ops.includes("verify")))
	);
}

async function keyFor(
	check: SiwcIdTokenCheck,
	kid: string,
	alg: string,
	kty: "RSA" | "EC",
): Promise<KeyObject> {
	let keys: unknown;
	try {
		keys = await check.keys();
	} catch {
		throw bad("jwks unavailable");
	}
	if (!Array.isArray(keys) || keys.length === 0 || keys.length > KEYS_MAX)
		throw bad("jwks unavailable");
	const found = keys.find((key: unknown) => matches(key, kid, alg, kty)) as
		| SiwcJsonWebKey
		| undefined;
	if (found === undefined) throw bad("unknown signing key");
	let key: KeyObject;
	try {
		key = createPublicKey({ key: found, format: "jwk" });
	} catch {
		throw bad("jwks unavailable");
	}
	const exponent = key.asymmetricKeyDetails?.publicExponent;
	const usable =
		kty === "RSA"
			? key.asymmetricKeyType === "rsa" &&
				(key.asymmetricKeyDetails?.modulusLength ?? 0) >= RSA_BITS_MIN &&
				typeof exponent === "bigint" &&
				exponent >= 3n &&
				exponent % 2n === 1n
			: key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1";
	if (!usable) throw bad("jwks unavailable");
	return key;
}

/** Verifies a sign-in's ID token; every refusal is ID_TOKEN_INVALID with a fixed detail. */
export async function verifySiwcIdToken(
	token: string,
	check: SiwcIdTokenCheck,
): Promise<SiwcIdentity> {
	if (typeof token !== "string") throw bad("malformed");
	if (Buffer.byteLength(token) > SIWC_TOKEN_MAX_BYTES) throw bad("too large");
	const parts = token.split(".");
	if (parts.length !== 3) throw bad("malformed");
	const [head = "", body = "", signature = ""] = parts;
	if (!PART.test(signature) || signature.length % 4 === 1) throw bad("malformed");
	const header = decoded(head);
	const claims = decoded(body);
	const alg = own(header, "alg");
	const algorithm = typeof alg === "string" ? ALGORITHMS.get(alg) : undefined;
	if (typeof alg !== "string" || algorithm === undefined) throw bad("signature");
	if (Object.hasOwn(header, "crit")) throw bad("malformed");
	const kid = own(header, "kid");
	if (kid === undefined) throw bad("unknown signing key");
	if (typeof kid !== "string" || !KID.test(kid)) throw bad("malformed");
	const key = await keyFor(check, kid, alg, algorithm.kty);
	let signed = false;
	try {
		signed = verify(
			"sha256",
			Buffer.from(`${head}.${body}`),
			algorithm.kty === "EC" ? { key, dsaEncoding: "ieee-p1363" } : key,
			Buffer.from(signature, "base64url"),
		);
	} catch {
		signed = false;
	}
	if (!signed) throw bad("signature");
	if (typeof check.nowMs !== "number" || !Number.isFinite(check.nowMs)) throw bad("malformed");
	const now = Math.floor(check.nowMs / 1000);
	if (own(claims, "iss") !== check.issuer) throw bad("issuer");
	const aud = own(claims, "aud");
	const audience = Array.isArray(aud) ? aud : [aud];
	if (
		audience.length === 0 ||
		audience.length > AUDIENCES_MAX ||
		!audience.every((entry) => typeof entry === "string") ||
		!audience.includes(check.clientId)
	)
		throw bad("audience");
	const azp = own(claims, "azp");
	if ((audience.length > 1 || azp !== undefined) && azp !== check.clientId)
		throw bad("authorized party");
	const exp = own(claims, "exp");
	if (typeof exp !== "number" || !Number.isFinite(exp)) throw bad("malformed");
	if (exp + SKEW_S <= now) throw bad("expired");
	const iat = own(claims, "iat");
	if (typeof iat !== "number" || !Number.isFinite(iat)) throw bad("malformed");
	if (iat - SKEW_S > now) throw bad("issued in the future");
	const nonce = own(claims, "nonce");
	if (typeof nonce !== "string" || typeof check.nonce !== "string" || nonce !== check.nonce)
		throw bad("nonce");
	const subject = own(claims, "sub");
	if (typeof subject !== "string" || !SUBJECT.test(subject)) throw bad("subject");
	const email = own(claims, "email");
	return Object.freeze({
		subject,
		...(typeof email === "string" &&
			email !== "" &&
			Buffer.byteLength(email) <= EMAIL_MAX_BYTES && { email }),
	});
}
