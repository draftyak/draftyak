import { createHash, generateKeyPair, type KeyObject, sign } from "node:crypto";
import { isProxy } from "node:util/types";
import { type Clock, createFaults } from "@draftyak/fakes/faults";
import type { Recorder } from "@draftyak/fakes/recorder";
import { createFake, type Fake } from "@draftyak/fakes/server";
import { rawTarget, splitTarget } from "@draftyak/fakes/target";
import { Hono } from "hono";

// A synthetic in-memory stand-in for the Sign in with ChatGPT authorization server, at the paths
// and in the forms ADR 0009 records. Choices the recorded evidence doesn't cover are fixture
// policy, never a claim about OpenAI's behaviour.

export const SIWC_AUTH_HOST = "auth.openai.com";
export const SIWC_AUTH_ISSUER = "https://auth.openai.com";
export const SIWC_AUTH_RESOURCE = "https://api.openai.com/v1";
export const SIWC_AUTH_REGISTRATION_CLIENT = "dynamic_agent_client";
export const SIWC_AUTH_PLAN_SCOPE = "chatgpt.tokens.use.direct";

export interface SiwcAuthPaths {
	readonly discovery: string;
	readonly jwks: string;
	readonly authorization: string;
	readonly token: string;
	readonly revocation: string;
}
/** The same five, as https URLs on the issuer's origin. */
export type SiwcAuthEndpoints = SiwcAuthPaths;

export const SIWC_AUTH_PATHS: SiwcAuthPaths = Object.freeze({
	discovery: "/.well-known/openid-configuration",
	jwks: "/.well-known/jwks.json",
	authorization: "/api/accounts/authorize",
	token: "/api/accounts/oauth/token",
	revocation: "/api/accounts/oauth/revoke",
});
export const SIWC_AUTH_ENDPOINTS: SiwcAuthEndpoints = Object.freeze({
	discovery: `${SIWC_AUTH_ISSUER}${SIWC_AUTH_PATHS.discovery}`,
	jwks: `${SIWC_AUTH_ISSUER}${SIWC_AUTH_PATHS.jwks}`,
	authorization: `${SIWC_AUTH_ISSUER}${SIWC_AUTH_PATHS.authorization}`,
	token: `${SIWC_AUTH_ISSUER}${SIWC_AUTH_PATHS.token}`,
	revocation: `${SIWC_AUTH_ISSUER}${SIWC_AUTH_PATHS.revocation}`,
});
export const SIWC_AUTH_SCOPES: readonly string[] = Object.freeze(
	`openid profile email offline_access resource.invoke ${SIWC_AUTH_PLAN_SCOPE}`.split(" "),
);
/** Withheld by a consent that unticks plan usage. */
export const SIWC_AUTH_NO_PLAN: readonly string[] = Object.freeze([SIWC_AUTH_PLAN_SCOPE]);
/** Withheld by a consent that keeps identity only: no refresh token and no plan usage. */
export const SIWC_AUTH_IDENTITY_ONLY: readonly string[] = Object.freeze(SIWC_AUTH_SCOPES.slice(3));

export interface SiwcAuthAccount {
	readonly subject: string;
	readonly email?: string;
}
export const SIWC_AUTH_ACCOUNT: SiwcAuthAccount = Object.freeze({
	subject: "DYTEST-user-000001",
	email: "dytest-owner@auth.draftyak.example",
});

type Grant = "authorization_code" | "refresh_token";

export interface SiwcAuthOptions {
	readonly clock?: Clock;
	readonly recorder?: Recorder;
	readonly account?: SiwcAuthAccount;
	readonly accessTtlSeconds?: number;
	readonly refreshTtlSeconds?: number;
	readonly codeTtlMs?: number;
	readonly revokedRefreshError?:
		| "invalid_grant"
		| "invalid_refresh_token"
		| "refresh_token_invalidated";
	readonly expiredRefreshError?: "refresh_token_expired" | "token_expired";
}

/** Applies where consent shows: a registration, or a request with prompt=consent. */
export type SiwcAuthConsent =
	| { readonly kind: "allow" }
	| { readonly kind: "decline" }
	| { readonly kind: "withhold"; readonly scopes: readonly string[] };

export interface SiwcAuthCallback {
	readonly kind: "name-client";
	readonly clientId: string;
}

/** Applies to the next ID token minted for its grant, authorization_code by default. */
export type SiwcAuthIdTokenFault = { readonly grantType?: Grant } & (
	| { readonly kind: "bad-signature" }
	| { readonly kind: "missing-signature"; readonly alg?: "RS256" | "none" }
	| { readonly kind: "issuer"; readonly iss?: string }
	| { readonly kind: "audience"; readonly aud?: string | readonly string[] }
	| { readonly kind: "expired" }
	| { readonly kind: "nonce"; readonly nonce?: string }
	| { readonly kind: "several-audiences"; readonly azp: "issued" | "other" | "absent" }
	| { readonly kind: "future-iat" }
);

export type SiwcAuthDiscoveryField =
	| "authorization_endpoint"
	| "token_endpoint"
	| "revocation_endpoint"
	| "jwks_uri";

export type SiwcAuthDiscoveryStep = { readonly times?: number } & (
	| { readonly kind: "issuer"; readonly issuer: string }
	| { readonly kind: "endpoint"; readonly field: SiwcAuthDiscoveryField; readonly url: string }
	| { readonly kind: "remove"; readonly field: "revocation_endpoint" }
);

export interface SiwcAuthRedirect {
	readonly path: string;
	readonly status: 301 | 302 | 303 | 307 | 308;
	readonly location?: string;
	readonly times?: number;
}

export interface SiwcAuthTokenError {
	readonly error:
		| "invalid_client"
		| "invalid_grant"
		| "invalid_refresh_token"
		| "refresh_token_invalidated"
		| "refresh_token_reused"
		| "token_expired"
		| "refresh_token_expired";
	readonly grantType?: Grant;
}

export type SiwcAuthTokenChange =
	| "no-access-token"
	| "wrong-token-type"
	| "no-expires-in"
	| "no-id-token"
	| "no-tokens"
	| "narrow-scopes"
	| "no-refresh-token"
	| "no-scope";

/** narrow-scopes and no-refresh-token apply to a refresh only. */
export interface SiwcAuthTokenAnswer {
	readonly change: SiwcAuthTokenChange;
	readonly grantType?: Grant;
}

/**
 * ok-without-revoking answers the next revoke 200, ending nothing. refresh-only waits for a revoke
 * that ends a family, then ends its refresh tokens only: its access tokens work until they expire.
 */
export interface SiwcAuthRevocationStep {
	readonly kind: "ok-without-revoking" | "refresh-only";
}

export interface SiwcAuthClientRegistration {
	readonly hostId: string;
	readonly account?: SiwcAuthAccount;
	readonly withheld?: readonly string[];
	readonly nameHint?: string;
}

export interface SiwcAuthTokens {
	readonly accessToken: string;
	readonly refreshToken?: string;
	readonly scopes: readonly string[];
	readonly expiresAt: number;
}

export interface SiwcAuthAccessGrant {
	readonly clientId: string;
	readonly subject: string;
	readonly email?: string;
	readonly scopes: readonly string[];
	readonly expiresAt: number;
	readonly state: "active" | "expired" | "revoked";
}

export interface SiwcAuthRefreshGrant {
	readonly clientId: string;
	readonly subject: string;
	readonly scopes: readonly string[];
	readonly expiresAt: number;
	readonly state: "current" | "used" | "revoked" | "expired";
}

export interface SiwcAuthClient {
	readonly clientId: string;
	readonly hostId: string;
	readonly nameHint: string;
	readonly subject: string;
	readonly email?: string;
	readonly withheld: readonly string[];
	readonly removed: boolean;
}

export interface SiwcAuthAuthorizationRecord {
	readonly query: string;
	readonly outcome: "code" | "access_denied" | "refused";
	readonly consentShown: boolean;
	readonly clientId?: string;
	readonly registered: boolean;
	readonly subject?: string;
}

export interface SiwcAuthTokenRecord {
	readonly grantType?: Grant;
	readonly form?: string;
	readonly status: number;
	readonly error?: string;
}

export interface SiwcAuthRevocationRecord {
	readonly form?: string;
	readonly status: number;
	readonly revoked: boolean;
}

export interface SiwcAuthIssued {
	readonly codes: readonly string[];
	readonly accessTokens: readonly string[];
	readonly refreshTokens: readonly string[];
	readonly idTokens: readonly string[];
}

export interface SiwcAuthQueued {
	readonly consent: number;
	readonly callback: number;
	readonly idToken: number;
	readonly discovery: number;
	readonly redirect: number;
	readonly tokenError: number;
	readonly tokenAnswer: number;
	readonly revocation: number;
}

export interface SiwcAuthFake extends Fake {
	readonly endpoints: SiwcAuthEndpoints;
	enqueueConsent(...steps: readonly SiwcAuthConsent[]): void;
	useAccount(account: SiwcAuthAccount): void;
	enqueueCallback(...steps: readonly SiwcAuthCallback[]): void;
	registerClient(registration: SiwcAuthClientRegistration): string;
	/** The owner removing DraftYak in ChatGPT's settings; false for an unknown or removed client. */
	removeClient(clientId: string): boolean;
	/** Tokens for a new family of a live client, minted without a request; no ID token. */
	issueTokens(clientId: string, scopes?: readonly string[]): SiwcAuthTokens;
	enqueueIdToken(...faults: readonly SiwcAuthIdTokenFault[]): void;
	enqueueDiscovery(...steps: readonly SiwcAuthDiscoveryStep[]): void;
	enqueueRedirect(...steps: readonly SiwcAuthRedirect[]): void;
	enqueueTokenError(...steps: readonly SiwcAuthTokenError[]): void;
	enqueueTokenAnswer(...steps: readonly SiwcAuthTokenAnswer[]): void;
	enqueueRevocation(...steps: readonly SiwcAuthRevocationStep[]): void;
	/** Any access token this fake issued, for a bearer check; undefined otherwise. */
	accessGrant(token: string): SiwcAuthAccessGrant | undefined;
	refreshGrant(token: string): SiwcAuthRefreshGrant | undefined;
	clients(): readonly SiwcAuthClient[];
	authorizations(): readonly SiwcAuthAuthorizationRecord[];
	tokenRequests(): readonly SiwcAuthTokenRecord[];
	revocations(): readonly SiwcAuthRevocationRecord[];
	/** The fake's own refusals and limits, content-free. */
	problems(): readonly string[];
	issued(): SiwcAuthIssued;
	queued(): SiwcAuthQueued;
}

type Loose<K extends string> = { readonly [P in K]?: unknown };
type HeaderSet = Readonly<Record<string, string>>;
type IdFault = SiwcAuthIdTokenFault & { readonly grantType: Grant };
type Redirect = Required<Omit<SiwcAuthRedirect, "times">>;

interface Client {
	readonly clientId: string;
	readonly hostId: string;
	readonly nameHint: string;
	readonly account: SiwcAuthAccount;
	withheld: readonly string[];
	removed: boolean;
	readonly families: Family[];
}
interface Family {
	readonly client: Client;
	readonly account: SiwcAuthAccount;
	readonly authTime: number;
	scopes: readonly string[];
	revoked: boolean;
	refreshRevoked: boolean;
}
interface Code {
	readonly client: Client;
	readonly redirectUri: string;
	readonly challenge: string;
	readonly nonce: string;
	readonly scopes: readonly string[];
	readonly account: SiwcAuthAccount;
	readonly authTime: number;
	readonly expiresAt: number;
	used: boolean;
	family?: Family;
}
interface Token {
	readonly kind: "access" | "refresh";
	readonly family: Family;
	readonly scopes: readonly string[];
	readonly expiresAt: number;
	used: boolean;
}
interface SigningKey {
	readonly kid: string;
	readonly privateKey: KeyObject;
	readonly jwk: Readonly<Record<string, unknown>>;
}
interface Repeating<T> {
	readonly step: T;
	left: number;
}

const MAX_CLIENTS = 256;
const MAX_TOKENS = 4_096;
const MAX_LOG = 4_096;
const MAX_QUEUE = 256;
const MAX_BYTES = 16_384;
const DESCRIPTION = "DYTEST synthetic refusal";
const OTHER_CLIENT = `oaiapp_DYTEST${"9".repeat(19)}`;
const ELSEWHERE = "https://elsewhere.draftyak.example";
const NONE: readonly string[] = Object.freeze([]);
const IDENTITY = ["openid", "profile", "email"];
const GRANTS: readonly Grant[] = ["authorization_code", "refresh_token"];
const AUTHORIZE_NAMES = new Set(
	`client_id agent_name_hint ext_agent_host_id id_token_hint login_hint response_type redirect_uri
	scope resource state nonce code_challenge_method code_challenge prompt`.split(/\s+/),
);
const REQUIRED_NAMES = `client_id ext_agent_host_id response_type redirect_uri scope resource state
	nonce code_challenge_method code_challenge`.split(/\s+/);
const TOKEN_FORMS: Readonly<Record<Grant, readonly string[]>> = {
	authorization_code: "grant_type client_id code code_verifier redirect_uri resource".split(" "),
	refresh_token: "grant_type client_id refresh_token resource".split(" "),
};
const REVOKE_FORM = ["token", "token_type_hint", "client_id"];
const FIELDS: readonly SiwcAuthDiscoveryField[] = [
	"authorization_endpoint",
	"token_endpoint",
	"revocation_endpoint",
	"jwks_uri",
];
const REDIRECT_PATHS = Object.values(SIWC_AUTH_PATHS).filter(
	(path) => path !== SIWC_AUTH_PATHS.authorization,
);
const TOKEN_ERRORS = `invalid_client invalid_grant invalid_refresh_token refresh_token_invalidated
	refresh_token_reused token_expired refresh_token_expired`.split(/\s+/);
const CHANGES = `no-access-token wrong-token-type no-expires-in no-id-token no-tokens narrow-scopes
	no-refresh-token no-scope`.split(/\s+/);
const DROPPED: Readonly<Partial<Record<string, string>>> = {
	"no-access-token": "access_token",
	"no-expires-in": "expires_in",
	"no-id-token": "id_token",
	"no-scope": "scope",
};
const ROUTES = new Map([
	[SIWC_AUTH_PATHS.discovery, { name: "discovery", method: "GET" }],
	[SIWC_AUTH_PATHS.jwks, { name: "jwks", method: "GET" }],
	[SIWC_AUTH_PATHS.authorization, { name: "authorize", method: "GET" }],
	[SIWC_AUTH_PATHS.token, { name: "token", method: "POST" }],
	[SIWC_AUTH_PATHS.revocation, { name: "revoke", method: "POST" }],
] as const);
const ALLOW: SiwcAuthConsent = Object.freeze({ kind: "allow" });

const HOST_ID =
	/^(?:urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|urn:ietf:params:oauth:jwk-thumbprint:sha-256:[A-Za-z0-9_-]{43}|did:key:z[1-9A-HJ-NP-Za-km-z]+)$/;
const CALLBACK = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/auth\/callback$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const CLIENT_ID = /^[A-Za-z0-9_.-]{1,200}$/;
const FORM_TYPE =
	/^\s*application\/x-www-form-urlencoded\s*(?:;\s*charset\s*=\s*(?:utf-8|"utf-8")\s*)?$/i;
const ATOM = "[-A-Za-z0-9!#$%&'*+/=?^_`{|}~]+";
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const EMAIL = new RegExp(
	`^${ATOM}(?:[.]${ATOM})*@(?:${LABEL}[.])+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$`,
);

function fail(message: string): never {
	throw new TypeError(`siwc-auth fake: ${message}`);
}

const ascii =
	(pattern: RegExp) =>
	(value: unknown, min: number, max: number): value is string =>
		typeof value === "string" && value.length >= min && value.length <= max && pattern.test(value);
const visible = ascii(/^[!-~]*$/);
const printable = ascii(/^[ -~]*$/);

function text(value: unknown, name: string): string {
	if (!visible(value, 1, 2_048)) fail(`${name} must be 1 to 2,048 visible ASCII characters`);
	return value;
}

// Refused before any trap of a Proxy runs; each caller field is then read once.
function object(value: unknown, what: string): object {
	if (typeof value !== "object" || value === null || isProxy(value) || Array.isArray(value))
		fail(`${what} must be a plain object`);
	return value;
}

// A plain array of own data elements only, copied without calling anything the caller supplied.
function list(value: unknown, max: number, what: string): unknown[] {
	if (isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype)
		fail(`${what} must be a plain array`);
	const length: unknown = Object.getOwnPropertyDescriptor(value, "length")?.value;
	if (
		typeof length !== "number" ||
		!Number.isSafeInteger(length) ||
		length > max ||
		Reflect.ownKeys(value).length !== length + 1
	)
		fail(`${what} must hold at most ${max} entries and nothing else`);
	const values: unknown[] = [];
	for (let at = 0; at < length; at++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(at));
		if (!descriptor?.enumerable || !("value" in descriptor))
			fail(`${what} has a hole or an accessor`);
		values.push(descriptor.value);
	}
	return values;
}

function subset(
	value: unknown,
	of: readonly string[],
	empty: boolean,
	what: string,
): readonly string[] {
	const values = list(value, SIWC_AUTH_SCOPES.length, what);
	if (
		(!empty && values.length === 0) ||
		values.some(
			(entry, at) =>
				typeof entry !== "string" || !of.includes(entry) || values.indexOf(entry) !== at,
		)
	)
		fail(`${what} must be distinct entries of ${of.join(" ")}`);
	return Object.freeze(values as string[]);
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], name: string): T {
	if (typeof value !== "string" || !(allowed as readonly string[]).includes(value))
		fail(`${name} must be one of ${allowed.join(", ")}`);
	return value as T;
}

function grantOf(value: unknown): Grant | undefined {
	return value === undefined ? undefined : oneOf(value, GRANTS, "grantType");
}

function whole(value: unknown, max: number, name: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max)
		throw new RangeError(`siwc-auth fake: ${name} must be a whole number from 1 to ${max}`);
	return value;
}

function times(value: unknown): number {
	if (value === undefined) return 1;
	if (
		typeof value === "number" &&
		(value === Infinity || (Number.isSafeInteger(value) && value > 0))
	)
		return value;
	throw new RangeError("siwc-auth fake: times must be a positive whole number or Infinity");
}

// A frozen copy without its undefined fields.
function defined<T extends object>(value: T): T {
	return Object.freeze(
		Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)),
	) as T;
}

function accountOf(value: unknown): SiwcAuthAccount {
	const source = object(value, "an account") as Loose<"subject" | "email">;
	const subject = source.subject;
	const email = source.email;
	if (!visible(subject, 1, 255))
		fail("an account's subject must be 1 to 255 visible ASCII characters");
	if (
		email !== undefined &&
		(typeof email !== "string" || email.length > 254 || !EMAIL.test(email))
	)
		fail("an account's email must be an address under two or more lower-case labels");
	return defined({ subject, email: email as string | undefined });
}

let keyPool: Promise<readonly SigningKey[]> | undefined;
let strangerPool: Promise<KeyObject> | undefined;
let strangerKey: KeyObject | undefined;

function rsa(): Promise<{ readonly publicKey: KeyObject; readonly privateKey: KeyObject }> {
	return new Promise((resolve, reject) => {
		generateKeyPair("rsa", { modulusLength: 2048 }, (error, publicKey, privateKey) => {
			if (error) reject(error);
			else resolve({ publicKey, privateKey });
		});
	});
}

// Four RS256 keys for the whole process, as live; made on first need, never at import.
function signingKeys(): Promise<readonly SigningKey[]> {
	keyPool ??= Promise.all(
		[1, 2, 3, 4].map(async (n): Promise<SigningKey> => {
			const { publicKey, privateKey } = await rsa();
			const kid = `DYTEST-key-${n}`;
			const jwk = { ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "RS256" };
			return Object.freeze({ kid, privateKey, jwk: Object.freeze(jwk) });
		}),
	).catch((error: unknown) => {
		keyPool = undefined;
		throw error;
	});
	return keyPool;
}

// A key outside the JWKS, made only when a bad-signature fault needs it.
function stranger(): Promise<KeyObject> {
	strangerPool ??= rsa().then(
		({ privateKey }) => {
			strangerKey = privateKey;
			return privateKey;
		},
		(error: unknown) => {
			strangerPool = undefined;
			throw error;
		},
	);
	return strangerPool;
}

const segment = (value: unknown): string =>
	Buffer.from(JSON.stringify(value)).toString("base64url");

function jwt(header: object, claims: object, key: KeyObject | undefined): string {
	const signed = `${segment(header)}.${segment(claims)}`;
	if (key === undefined) return `${signed}.`;
	return `${signed}.${sign("sha256", Buffer.from(signed), key).toString("base64url")}`;
}

function refusal(status: number, error: string, headers: HeaderSet): Response {
	return Response.json(
		{ error, error_description: DESCRIPTION, error_reason: error },
		{ status, headers },
	);
}

function found(uri: string, pairs: readonly (readonly [string, string])[]): Response {
	const url = new URL(uri);
	for (const [name, value] of pairs) url.searchParams.append(name, value);
	return new Response(null, {
		status: 302,
		headers: { location: url.href, "cache-control": "no-store" },
	});
}

function parse(value: string): URLSearchParams | undefined {
	// URLSearchParams drops a leading ?, which a form parser would read into the first name.
	if (Buffer.byteLength(value) > MAX_BYTES || value.startsWith("?")) return;
	try {
		// URLSearchParams alone replaces malformed percent-encoded UTF-8 with U+FFFD.
		decodeURIComponent(value.replaceAll("+", " "));
	} catch {
		return;
	}
	const params = new URLSearchParams(value);
	const names = [...params.keys()];
	if (names.length > 32 || new Set(names).size !== names.length) return;
	return params;
}

// A byte-order mark stays in the text, so it ends up in the first name, as a form parser keeps it.
function utf8(bytes: Uint8Array): string | undefined {
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		return;
	}
}

const exactly = (params: URLSearchParams, names: readonly string[]): boolean =>
	params.size === names.length && names.every((name) => params.has(name));

function callback(value: string): boolean {
	const port = CALLBACK.exec(value)?.[1];
	return port !== undefined && Number(port) <= 65_535;
}

function scopeRequest(requested: readonly string[]): boolean {
	return (
		IDENTITY.every((scope) => requested.includes(scope)) &&
		requested.every(
			(scope, at) => SIWC_AUTH_SCOPES.includes(scope) && requested.indexOf(scope) === at,
		)
	);
}

const s256 = (verifier: string): string =>
	createHash("sha256").update(verifier).digest("base64url");

const read = async (request: Request): Promise<Uint8Array> =>
	request.body === null ? new Uint8Array(0) : new Uint8Array(await request.arrayBuffer());

function prepareConsent(step: SiwcAuthConsent): SiwcAuthConsent {
	const source = object(step, "a consent step") as Loose<"kind" | "scopes">;
	const kind = source.kind;
	if (kind === "allow") return ALLOW;
	if (kind === "decline") return Object.freeze({ kind });
	if (kind !== "withhold") fail("a consent step is allow, decline or withhold");
	const scopes = subset(source.scopes, SIWC_AUTH_IDENTITY_ONLY, false, "withheld scopes");
	return Object.freeze({ kind, scopes });
}

function prepareCallback(step: SiwcAuthCallback): string {
	const source = object(step, "a callback step") as Loose<"kind" | "clientId">;
	if (source.kind !== "name-client") fail("a callback step is name-client");
	const clientId = source.clientId;
	if (typeof clientId !== "string" || !CLIENT_ID.test(clientId))
		fail("a callback's client is 1 to 200 characters of [A-Za-z0-9_.-]");
	return clientId;
}

function audiences(value: unknown): string | readonly string[] {
	if (typeof value === "string") return text(value, "aud");
	return Object.freeze(list(value, 16, "aud").map((entry) => text(entry, "aud")));
}

// Each fault's own field: its name, its default (azp has none) and its check.
type IdField = readonly [string, unknown, (value: unknown) => unknown];
const ID_FIELDS: Readonly<Record<string, IdField>> = {
	"missing-signature": ["alg", "RS256", (value) => oneOf(value, ["RS256", "none"], "alg")],
	issuer: ["iss", "https://issuer.draftyak.example", (value) => text(value, "iss")],
	audience: ["aud", Object.freeze([OTHER_CLIENT]), audiences],
	nonce: ["nonce", "DYTEST-replayed-nonce", (value) => text(value, "nonce")],
	"several-audiences": [
		"azp",
		undefined,
		(value) => oneOf(value, ["issued", "other", "absent"], "azp"),
	],
};
const ID_KINDS = ["bad-signature", "expired", "future-iat", ...Object.keys(ID_FIELDS)];

function prepareIdFault(fault: SiwcAuthIdTokenFault): IdFault {
	const source = object(fault, "an ID-token fault") as Readonly<Record<string, unknown>>;
	const kind = oneOf(source.kind, ID_KINDS, "an ID-token fault's kind");
	const grantType = grantOf(source.grantType) ?? "authorization_code";
	const own = ID_FIELDS[kind];
	if (own === undefined) return Object.freeze({ kind, grantType }) as IdFault;
	const [name, fallback, check] = own;
	const value = source[name];
	const kept = value === undefined && fallback !== undefined ? fallback : check(value);
	return Object.freeze({ kind, grantType, [name]: kept }) as IdFault;
}

function prepareDiscovery(step: SiwcAuthDiscoveryStep): Repeating<SiwcAuthDiscoveryStep> {
	const source = object(step, "a discovery step") as Loose<
		"kind" | "times" | "issuer" | "field" | "url"
	>;
	const kind = source.kind;
	const left = times(source.times);
	if (kind === "issuer")
		return { step: Object.freeze({ kind, issuer: text(source.issuer, "issuer") }), left };
	if (kind === "endpoint") {
		const field = oneOf(source.field, FIELDS, "field");
		return { step: Object.freeze({ kind, field, url: text(source.url, "url") }), left };
	}
	if (kind !== "remove") fail("a discovery step is issuer, endpoint or remove");
	const field = oneOf(source.field, ["revocation_endpoint"], "field");
	return { step: Object.freeze({ kind, field }), left };
}

function prepareRedirect(step: SiwcAuthRedirect): Repeating<Redirect> {
	const source = object(step, "a redirect step") as Loose<"path" | "status" | "location" | "times">;
	const path = oneOf(source.path, REDIRECT_PATHS, "path");
	const status = source.status;
	if (typeof status !== "number" || ![301, 302, 303, 307, 308].includes(status))
		fail("a redirect's status is 301, 302, 303, 307 or 308");
	const location = source.location;
	const left = times(source.times);
	const to = location === undefined ? `${ELSEWHERE}${path}` : text(location, "location");
	return { step: Object.freeze({ path, status, location: to }) as Redirect, left };
}

function prepareTokenError(step: SiwcAuthTokenError): SiwcAuthTokenError {
	const source = object(step, "a token error") as Loose<"error" | "grantType">;
	const error = oneOf(source.error, TOKEN_ERRORS, "error") as SiwcAuthTokenError["error"];
	return defined({ error, grantType: grantOf(source.grantType) });
}

function prepareTokenAnswer(step: SiwcAuthTokenAnswer): SiwcAuthTokenAnswer {
	const source = object(step, "a token answer") as Loose<"change" | "grantType">;
	const change = oneOf(source.change, CHANGES, "change") as SiwcAuthTokenChange;
	const given = grantOf(source.grantType);
	const refreshOnly = change === "narrow-scopes" || change === "no-refresh-token";
	if (refreshOnly && given === "authorization_code") fail(`${change} applies to a refresh only`);
	return defined({ change, grantType: refreshOnly ? "refresh_token" : given });
}

function prepareRevocation(step: SiwcAuthRevocationStep): SiwcAuthRevocationStep {
	const source = object(step, "a revocation step") as Loose<"kind">;
	const kind = source.kind;
	if (kind !== "ok-without-revoking" && kind !== "refresh-only")
		fail("a revocation step is ok-without-revoking or refresh-only");
	return Object.freeze({ kind });
}

function take<T>(queue: T[], matches: (step: T) => boolean): T | undefined {
	const at = queue.findIndex(matches);
	return at === -1 ? undefined : queue.splice(at, 1)[0];
}

/** A deterministic offline fixture for the authorization server, never an OAuth authority. */
export function createSiwcAuthFake(options: SiwcAuthOptions = {}): SiwcAuthFake {
	const {
		clock,
		recorder,
		account = SIWC_AUTH_ACCOUNT,
		accessTtlSeconds = 3_600,
		refreshTtlSeconds = 2_592_000,
		codeTtlMs = 600_000,
		revokedRefreshError = "invalid_grant",
		expiredRefreshError = "refresh_token_expired",
	} = object(options, "options") as SiwcAuthOptions;
	const accessTtl = whole(accessTtlSeconds, 31_536_000, "accessTtlSeconds");
	const refreshTtl = whole(refreshTtlSeconds, 31_536_000, "refreshTtlSeconds");
	const codeTtl = whole(codeTtlMs, 86_400_000, "codeTtlMs");
	const revokedError = oneOf(
		revokedRefreshError,
		["invalid_grant", "invalid_refresh_token", "refresh_token_invalidated"],
		"revokedRefreshError",
	);
	const expiredError = oneOf(
		expiredRefreshError,
		["refresh_token_expired", "token_expired"],
		"expiredRefreshError",
	);
	let browser = accountOf(account);

	const faults = createFaults({ clock });
	const now = (): number => faults.clock.now();
	const registered = new Map<string, Client>();
	const codes = new Map<string, Code>();
	const tokens = new Map<string, Token>();
	const idTokens = new Set<string>();
	const issued = {
		codes: [] as string[],
		accessTokens: [] as string[],
		refreshTokens: [] as string[],
		idTokens: [] as string[],
	};
	const logs = {
		authorizations: [] as SiwcAuthAuthorizationRecord[],
		tokenRequests: [] as SiwcAuthTokenRecord[],
		revocations: [] as SiwcAuthRevocationRecord[],
		problems: [] as string[],
	};
	const queues = {
		consent: [] as SiwcAuthConsent[],
		callback: [] as string[],
		idToken: [] as IdFault[],
		discovery: [] as Repeating<SiwcAuthDiscoveryStep>[],
		redirect: [] as Repeating<Redirect>[],
		tokenError: [] as SiwcAuthTokenError[],
		tokenAnswer: [] as SiwcAuthTokenAnswer[],
		revocation: [] as SiwcAuthRevocationStep[],
	};
	const counters = new Map<string, number>();
	const next = (kind: string): string => {
		const count = (counters.get(kind) ?? 0) + 1;
		counters.set(kind, count);
		return `DYTEST-auth-${kind}-${String(count).padStart(6, "0")}`;
	};

	const none = (): HeaderSet => ({});
	// Request ids have their own prefix and count, so none shares a run of 8 characters with a
	// code, token or client id, which a client could take for an echoed secret.
	let requests = 0;
	const requestId = (): HeaderSet => ({ "x-request-id": `DYTEST_req_${++requests}` });
	const tokenHeaders = (): HeaderSet => ({
		"cache-control": "no-store",
		pragma: "no-cache",
		...requestId(),
	});
	// Fixture policy: the evidence holds no revocation answer's headers.
	const revokeHeaders = (): HeaderSet => ({ "cache-control": "no-store", ...requestId() });

	// A limit's 503: it adds "budget" while problems() has room, and nothing else.
	const budget = (headers: () => HeaderSet): Response => {
		if (logs.problems.length < MAX_LOG) logs.problems.push("budget");
		return refusal(503, "temporarily_unavailable", headers());
	};
	// One of the fake's own refusals: its change to state, then a problem and its log entry. With
	// problems() full the answer is a 503 that logs nothing (fixture policy), but the change holds:
	// a code still burns and a reused family is still revoked.
	const refuse = (
		reason: string,
		status: number,
		error: string,
		headers: () => HeaderSet,
		log?: () => void,
		change?: () => void,
	): Response => {
		change?.();
		if (logs.problems.length >= MAX_LOG) return budget(headers);
		logs.problems.push(reason);
		log?.();
		return refusal(status, error, headers());
	};
	const redirect = (path: string, log?: (status: number) => void): Response | undefined => {
		const at = queues.redirect.findIndex(({ step }) => step.path === path);
		const entry = queues.redirect[at];
		if (entry === undefined) return;
		entry.left -= 1;
		if (entry.left === 0) queues.redirect.splice(at, 1);
		log?.(entry.step.status);
		const { status, location } = entry.step;
		return new Response(null, { status, headers: { location } });
	};

	const mintClient = (
		hostId: string,
		nameHint: string,
		owner: SiwcAuthAccount,
		withheld: readonly string[],
	): Client => {
		const clientId = `oaiapp_DYTEST${String(registered.size + 1).padStart(19, "0")}`;
		const fields = { clientId, hostId, nameHint, account: owner, withheld, removed: false };
		const client: Client = { ...fields, families: [] };
		registered.set(clientId, client);
		return client;
	};
	const mint = (kind: Token["kind"], family: Family, time: number): string => {
		const value = next(kind);
		const expiresAt = time + (kind === "access" ? accessTtl : refreshTtl) * 1_000;
		tokens.set(value, { kind, family, scopes: family.scopes, expiresAt, used: false });
		(kind === "access" ? issued.accessTokens : issued.refreshTokens).push(value);
		return value;
	};
	const idTokenFor = (
		family: Family,
		nonce: string | undefined,
		grant: Grant,
		time: number,
		keys: readonly SigningKey[],
	): string => {
		const fault = take(queues.idToken, (candidate) => candidate.grantType === grant);
		const key = keys[1];
		if (key === undefined) throw new Error("siwc-auth fake: the signing keys are missing");
		const seconds = Math.floor(time / 1_000);
		const issuedTo = family.client.clientId;
		const { subject, email } = family.account;
		const several = fault?.kind === "several-audiences" ? fault.azp : undefined;
		const claims = defined({
			iss: fault?.kind === "issuer" ? fault.iss : SIWC_AUTH_ISSUER,
			aud: fault?.kind === "audience" ? fault.aud : several ? [issuedTo, OTHER_CLIENT] : [issuedTo],
			azp: several === "issued" ? issuedTo : several === "other" ? OTHER_CLIENT : undefined,
			sub: subject,
			email,
			email_verified: email === undefined ? undefined : true,
			auth_time: family.authTime,
			iat: fault?.kind === "future-iat" ? seconds + 3_600 : seconds,
			// Fixture policy: ID tokens last an hour.
			exp: fault?.kind === "expired" ? seconds - 3_600 : seconds + 3_600,
			jti: next("jti"),
			nonce: fault?.kind === "nonce" ? fault.nonce : nonce,
		});
		let signer: KeyObject | undefined = key.privateKey;
		if (fault?.kind === "missing-signature") signer = undefined;
		if (fault?.kind === "bad-signature") {
			if (strangerKey === undefined) throw new Error("siwc-auth fake: the stranger key is missing");
			signer = strangerKey;
		}
		const alg = fault?.kind === "missing-signature" ? fault.alg : "RS256";
		const value = jwt({ alg, kid: key.kid, typ: "JWT" }, claims, signer);
		idTokens.add(value);
		issued.idTokens.push(value);
		return value;
	};

	const discovery = (target: string): Response => {
		if (target.includes("#")) return refuse("discovery: target", 400, "invalid_request", requestId);
		if (target.includes("?")) return refuse("discovery: query", 400, "invalid_request", requestId);
		const moved = redirect(SIWC_AUTH_PATHS.discovery);
		if (moved) return moved;
		const document = new Map<string, unknown>([
			["issuer", SIWC_AUTH_ISSUER],
			["authorization_endpoint", SIWC_AUTH_ENDPOINTS.authorization],
			["token_endpoint", SIWC_AUTH_ENDPOINTS.token],
			["revocation_endpoint", SIWC_AUTH_ENDPOINTS.revocation],
			["jwks_uri", SIWC_AUTH_ENDPOINTS.jwks],
			["response_types_supported", ["code"]],
			["code_challenge_methods_supported", ["S256"]],
			["grant_types_supported", ["authorization_code", "refresh_token"]],
			["id_token_signing_alg_values_supported", ["RS256"]],
			["scopes_supported", ["email", "offline_access", "openid", "profile"]],
			[
				"token_endpoint_auth_methods_supported",
				["client_secret_basic", "client_secret_post", "none"],
			],
		]);
		const head = queues.discovery[0];
		if (head !== undefined) {
			const { step } = head;
			if (step.kind === "issuer") document.set("issuer", step.issuer);
			else if (step.kind === "endpoint") document.set(step.field, step.url);
			else document.delete(step.field);
			head.left -= 1;
			if (head.left === 0) queues.discovery.shift();
		}
		return Response.json(Object.fromEntries(document), { headers: requestId() });
	};

	const jwks = (target: string, keys: readonly SigningKey[]): Response => {
		if (target.includes("#")) return refuse("jwks: target", 400, "invalid_request", none);
		if (target.includes("?")) return refuse("jwks: query", 400, "invalid_request", none);
		return redirect(SIWC_AUTH_PATHS.jwks) ?? Response.json({ keys: keys.map((key) => key.jwk) });
	};

	const authorize = (target: string, query: string): Response => {
		if (logs.authorizations.length >= MAX_LOG) return budget(none);
		const entry = (record: Omit<SiwcAuthAuthorizationRecord, "query">): void => {
			logs.authorizations.push(defined({ query, ...record }));
		};
		const refused = (check: string): Response =>
			refuse(`authorize: ${check}`, 400, "invalid_request", none, () =>
				entry({ outcome: "refused", consentShown: false, registered: false }),
			);
		if (target.includes("#")) return refused("target");
		const params = parse(query);
		if (params === undefined) return refused("query");
		for (const name of params.keys()) if (!AUTHORIZE_NAMES.has(name)) return refused("parameter");
		for (const name of REQUIRED_NAMES) if (!params.has(name)) return refused(name);
		const get = (name: string): string => params.get(name) ?? "";
		const clientId = get("client_id");
		const registering = clientId === SIWC_AUTH_REGISTRATION_CLIENT;
		const known = registering ? undefined : registered.get(clientId);
		const hostId = get("ext_agent_host_id");
		const redirectUri = get("redirect_uri");
		const requested = get("scope").split(" ");
		const state = get("state");
		const nonce = get("nonce");
		const challenge = get("code_challenge");
		const checks: [boolean, string][] = [
			[HOST_ID.test(hostId), "ext_agent_host_id"],
			[get("response_type") === "code", "response_type"],
			[callback(redirectUri), "redirect_uri"],
			[get("resource") === SIWC_AUTH_RESOURCE, "resource"],
			[scopeRequest(requested), "scope"],
			[visible(state, 22, 512), "state"],
			[visible(nonce, 22, 512), "nonce"],
			[get("code_challenge_method") === "S256", "code_challenge_method"],
			[CHALLENGE.test(challenge), "code_challenge"],
			[
				registering
					? printable(params.get("agent_name_hint"), 1, 256)
					: !params.has("agent_name_hint"),
				"agent_name_hint",
			],
			[
				!params.has("id_token_hint") || (!registering && idTokens.has(get("id_token_hint"))),
				"id_token_hint",
			],
			[
				!params.has("login_hint") || (!registering && visible(get("login_hint"), 1, 254)),
				"login_hint",
			],
			[!params.has("prompt") || get("prompt") === "consent", "prompt"],
			[registering || known !== undefined, "client_id"],
			// Fixture policy: a saved client comes back with the host ID it was registered with.
			[known === undefined || known.hostId === hostId, "ext_agent_host_id"],
		];
		const failed = checks.find(([ok]) => !ok);
		if (failed) return refused(failed[1]);
		const consentShown = registering || params.has("prompt");
		const step = consentShown ? (queues.consent[0] ?? ALLOW) : undefined;
		const takeStep = (): void => {
			if (consentShown) queues.consent.shift();
		};
		if (step?.kind === "decline") {
			// Fixture policy: a denial grants and revokes nothing.
			takeStep();
			entry({
				outcome: "access_denied",
				consentShown,
				registered: false,
				clientId: known?.clientId,
			});
			return found(redirectUri, [
				["state", state],
				["error", "access_denied"],
			]);
		}
		if (registering && registered.size >= MAX_CLIENTS) return budget(none);
		takeStep();
		const withheld =
			step === undefined
				? (known?.withheld ?? NONE)
				: step.kind === "withhold"
					? step.scopes
					: NONE;
		const client = known ?? mintClient(hostId, get("agent_name_hint"), browser, withheld);
		if (known !== undefined && step !== undefined) known.withheld = withheld;
		const named = queues.callback.shift();
		const code = next("code");
		const time = now();
		codes.set(code, {
			client,
			redirectUri,
			challenge,
			nonce,
			scopes: Object.freeze(requested.filter((scope) => !withheld.includes(scope))),
			account: browser,
			authTime: Math.floor(time / 1_000),
			expiresAt: time + codeTtl,
			used: false,
		});
		issued.codes.push(code);
		entry({
			outcome: "code",
			consentShown,
			clientId: client.clientId,
			registered: registering,
			subject: browser.subject,
		});
		const callbackClient = named ?? (registering ? client.clientId : undefined);
		return found(redirectUri, [
			["state", state],
			["code", code],
			...(callbackClient === undefined ? [] : [["client_id", callbackClient] as const]),
		]);
	};

	const token = (
		request: Request,
		target: string,
		bytes: Uint8Array,
		keys: readonly SigningKey[],
	): Response => {
		if (logs.tokenRequests.length >= MAX_LOG) return budget(tokenHeaders);
		let form: string | undefined;
		let grantType: Grant | undefined;
		const entry = (status: number, error?: string): void => {
			logs.tokenRequests.push(defined({ grantType, form, status, error }));
		};
		const refused = (check: string, status: number, error: string, change?: () => void) =>
			refuse(`token: ${check}`, status, error, tokenHeaders, () => entry(status, error), change);
		if (target.includes("#")) return refused("target", 400, "invalid_request");
		if (target.includes("?")) return refused("query", 400, "invalid_request");
		if (!FORM_TYPE.test(request.headers.get("content-type") ?? ""))
			return refused("content-type", 415, "invalid_request");
		form = utf8(bytes);
		const params = form === undefined ? undefined : parse(form);
		if (params === undefined) return refused("body", 400, "invalid_request");
		const grant = params.get("grant_type");
		if (grant !== "authorization_code" && grant !== "refresh_token")
			return refused("grant_type", 400, "unsupported_grant_type");
		grantType = grant;
		if (!exactly(params, TOKEN_FORMS[grant])) return refused("form", 400, "invalid_request");
		if (params.get("resource") !== SIWC_AUTH_RESOURCE)
			return refused("resource", 400, "invalid_request");
		const client = registered.get(params.get("client_id") ?? "");
		// Fixture policy: an unknown or removed client gets 401.
		if (client === undefined || client.removed) return refused("client_id", 401, "invalid_client");
		const moved = redirect(SIWC_AUTH_PATHS.token, (status) => entry(status));
		if (moved) return moved;
		const matches = (step: { readonly grantType?: Grant }): boolean =>
			step.grantType === undefined || step.grantType === grant;
		const scripted = take(queues.tokenError, matches);
		if (scripted !== undefined) {
			const status = scripted.error === "invalid_client" ? 401 : 400;
			entry(status, scripted.error);
			return refusal(status, scripted.error, tokenHeaders());
		}
		const at = queues.tokenAnswer.findIndex(matches);
		const change = queues.tokenAnswer[at]?.change;
		const time = now();
		// Fixture policy: an incomplete 200 changes state as a success would, then loses fields.
		const success = (family: Family, nonce: string | undefined): Response => {
			if (at !== -1) queues.tokenAnswer.splice(at, 1);
			if (change === "narrow-scopes") {
				// Fixture policy: the narrowing sticks to the client until a prompt=consent allow.
				family.scopes = Object.freeze(
					family.scopes.filter((scope) => scope !== SIWC_AUTH_PLAN_SCOPE),
				);
				const { client: owner } = family;
				if (!owner.withheld.includes(SIWC_AUTH_PLAN_SCOPE))
					owner.withheld = Object.freeze([...owner.withheld, SIWC_AUTH_PLAN_SCOPE]);
			}
			const offline = change !== "no-refresh-token" && family.scopes.includes("offline_access");
			// An answer without an ID token mints none, so a queued ID-token fault waits for one served.
			const signed = change !== "no-id-token" && change !== "no-tokens";
			const fields: [string, unknown][] = [
				["access_token", mint("access", family, time)],
				["refresh_token", offline ? mint("refresh", family, time) : undefined],
				["id_token", signed ? idTokenFor(family, nonce, grant, time, keys) : undefined],
				["token_type", change === "wrong-token-type" ? "mac" : "Bearer"],
				["expires_in", accessTtl],
				["scope", family.scopes.join(" ")],
				["earliest_refresh_at", Math.floor(time / 1_000) + Math.max(0, accessTtl - 360)],
			];
			const dropped = change === undefined ? undefined : DROPPED[change];
			const kept = fields.filter(
				([name, value]) =>
					value !== undefined &&
					name !== dropped &&
					(change !== "no-tokens" || name === "token_type"),
			);
			entry(200);
			return Response.json(Object.fromEntries(kept), { headers: tokenHeaders() });
		};
		// Only a grant that would mint gets the token limit's 503; a refusal mints nothing.
		if (grant === "authorization_code") {
			const pending = codes.get(params.get("code") ?? "");
			// The code burns on its first lookup, a rejected binding included.
			const burn = (): void => {
				if (pending === undefined) return;
				pending.used = true;
				// A code used again ends the tokens its exchange issued (RFC 6749 4.1.2).
				if (pending.family !== undefined) pending.family.revoked = true;
			};
			if (
				pending === undefined ||
				pending.used ||
				pending.client !== client ||
				time >= pending.expiresAt
			)
				return refused("code", 400, "invalid_grant", burn);
			if (pending.redirectUri !== params.get("redirect_uri"))
				return refused("redirect_uri", 400, "invalid_grant", burn);
			const verifier = params.get("code_verifier") ?? "";
			if (!VERIFIER.test(verifier) || s256(verifier) !== pending.challenge)
				return refused("code_verifier", 400, "invalid_grant", burn);
			const need = pending.scopes.includes("offline_access") ? 2 : 1;
			if (tokens.size + need > MAX_TOKENS) return budget(tokenHeaders);
			pending.used = true;
			const { account: owner, authTime, scopes } = pending;
			const family: Family = {
				client,
				account: owner,
				authTime,
				scopes,
				revoked: false,
				refreshRevoked: false,
			};
			client.families.push(family);
			pending.family = family;
			return success(family, pending.nonce);
		}
		const held = tokens.get(params.get("refresh_token") ?? "");
		if (held?.kind !== "refresh" || held.family.client !== client)
			return refused("refresh_token", 400, "invalid_grant");
		const { family } = held;
		if (family.revoked || family.refreshRevoked) return refused("refresh_token", 400, revokedError);
		if (time >= held.expiresAt) return refused("refresh_token", 400, expiredError);
		// Fixture policy: a reused refresh token revokes its whole family.
		if (held.used)
			return refused("refresh_token", 400, "refresh_token_reused", () => {
				family.revoked = true;
			});
		if (tokens.size + (change === "no-refresh-token" ? 1 : 2) > MAX_TOKENS)
			return budget(tokenHeaders);
		if (change !== "no-refresh-token") held.used = true;
		return success(family, undefined);
	};

	const revoke = (request: Request, target: string, bytes: Uint8Array): Response => {
		if (logs.revocations.length >= MAX_LOG) return budget(revokeHeaders);
		let form: string | undefined;
		const entry = (status: number, revoked: boolean): void => {
			logs.revocations.push(defined({ form, status, revoked }));
		};
		const refused = (check: string, status: number): Response =>
			refuse(`revoke: ${check}`, status, "invalid_request", revokeHeaders, () =>
				entry(status, false),
			);
		if (target.includes("#")) return refused("target", 400);
		if (target.includes("?")) return refused("query", 400);
		if (!FORM_TYPE.test(request.headers.get("content-type") ?? ""))
			return refused("content-type", 415);
		form = utf8(bytes);
		const params = form === undefined ? undefined : parse(form);
		if (params === undefined) return refused("body", 400);
		if (!exactly(params, REVOKE_FORM)) return refused("form", 400);
		if (params.get("token_type_hint") !== "refresh_token") return refused("token_type_hint", 400);
		const moved = redirect(SIWC_AUTH_PATHS.revocation, (status) => entry(status, false));
		if (moved) return moved;
		const held = tokens.get(params.get("token") ?? "");
		const family = held?.kind === "refresh" ? held.family : undefined;
		const live =
			family !== undefined &&
			family.client.clientId === params.get("client_id") &&
			!family.client.removed &&
			!family.revoked &&
			!family.refreshRevoked;
		const step = queues.revocation[0]?.kind;
		if (live || step === "ok-without-revoking") queues.revocation.shift();
		const revoked = live && step !== "ok-without-revoking";
		if (revoked) {
			if (step === "refresh-only") family.refreshRevoked = true;
			else family.revoked = true;
		}
		entry(200, revoked);
		return new Response(null, { status: 200, headers: revokeHeaders() });
	};

	const app = new Hono();
	app.onError((error) => {
		throw error;
	});
	app.all("*", async (context) => {
		const request = context.req.raw;
		const target = rawTarget(request);
		const { path, query } = splitTarget(target);
		const route = ROUTES.get(path);
		if (route === undefined) return refuse("route", 404, "not_found", none);
		if (request.method !== route.method) {
			const answer = refuse("method", 405, "method_not_allowed", none);
			if (answer.status === 405) answer.headers.set("allow", route.method);
			return answer;
		}
		switch (route.name) {
			case "discovery":
				return discovery(target);
			case "jwks":
				return jwks(target, await signingKeys());
			case "authorize":
				return authorize(target, query);
			case "token": {
				const bytes = await read(request);
				const keys = await signingKeys();
				// Nothing awaits between this check and the synchronous grant.
				while (queues.idToken.some(({ kind }) => kind === "bad-signature") && !strangerKey)
					await stranger();
				return token(request, target, bytes, keys);
			}
			case "revoke":
				return revoke(request, target, await read(request));
		}
	});

	// A control run from inside another control's argument reading throws and changes nothing.
	let busy = false;
	const control = <T>(run: () => T): T => {
		if (busy) fail("a control ran while another control was reading its arguments");
		busy = true;
		try {
			return run();
		} finally {
			busy = false;
		}
	};
	const enqueue = <S, P>(queue: P[], steps: readonly S[], what: string, prepare: (step: S) => P) =>
		control(() => {
			if (queue.length + steps.length > MAX_QUEUE)
				throw new RangeError(`siwc-auth fake: the ${what} queue holds at most ${MAX_QUEUE} steps`);
			const prepared = steps.map((step) => prepare(step));
			queue.push(...prepared);
		});
	const grantState = (token: Token): "revoked" | "expired" | undefined =>
		token.family.revoked || (token.kind === "refresh" && token.family.refreshRevoked)
			? "revoked"
			: now() >= token.expiresAt
				? "expired"
				: undefined;

	const fake = createFake(app, {
		host: SIWC_AUTH_HOST,
		faults,
		recorder,
		maxRequestBodyBytes: MAX_BYTES,
	});
	const controls: Omit<SiwcAuthFake, keyof Fake> = {
		endpoints: SIWC_AUTH_ENDPOINTS,
		enqueueConsent: (...steps) => enqueue(queues.consent, steps, "consent", prepareConsent),
		useAccount: (value) =>
			control(() => {
				browser = accountOf(value);
			}),
		enqueueCallback: (...steps) => enqueue(queues.callback, steps, "callback", prepareCallback),
		registerClient: (registration) =>
			control(() => {
				const source = object(registration, "a registration") as Loose<
					"hostId" | "account" | "withheld" | "nameHint"
				>;
				const { hostId, account: owner, withheld, nameHint = "DraftYak" } = source;
				if (typeof hostId !== "string" || !HOST_ID.test(hostId))
					fail("a registration's hostId is invalid");
				const chosen = owner === undefined ? browser : accountOf(owner);
				const kept =
					withheld === undefined
						? NONE
						: subset(withheld, SIWC_AUTH_IDENTITY_ONLY, true, "withheld scopes");
				if (!printable(nameHint, 1, 256))
					fail("a registration's nameHint must be 1 to 256 printable ASCII characters");
				if (registered.size >= MAX_CLIENTS)
					throw new RangeError(`siwc-auth fake: at most ${MAX_CLIENTS} clients`);
				return mintClient(hostId, nameHint, chosen, kept).clientId;
			}),
		removeClient: (clientId) =>
			control(() => {
				const client = typeof clientId === "string" ? registered.get(clientId) : undefined;
				if (client === undefined || client.removed) return false;
				client.removed = true;
				for (const family of client.families) family.revoked = true;
				return true;
			}),
		issueTokens: (clientId, scopes) =>
			control(() => {
				if (typeof clientId !== "string") fail("issueTokens needs a client id");
				const chosen =
					scopes === undefined ? undefined : subset(scopes, SIWC_AUTH_SCOPES, false, "scopes");
				const client = registered.get(clientId);
				// Fixture policy: a removed client can't hold new tokens.
				if (client === undefined || client.removed) fail("issueTokens needs a live client");
				const granted =
					chosen ??
					Object.freeze(SIWC_AUTH_SCOPES.filter((scope) => !client.withheld.includes(scope)));
				const offline = granted.includes("offline_access");
				if (tokens.size + (offline ? 2 : 1) > MAX_TOKENS)
					throw new RangeError(`siwc-auth fake: at most ${MAX_TOKENS} tokens`);
				const time = now();
				const authTime = Math.floor(time / 1_000);
				const family: Family = {
					client,
					account: client.account,
					authTime,
					scopes: granted,
					revoked: false,
					refreshRevoked: false,
				};
				client.families.push(family);
				return defined({
					accessToken: mint("access", family, time),
					refreshToken: offline ? mint("refresh", family, time) : undefined,
					scopes: granted,
					expiresAt: time + accessTtl * 1_000,
				});
			}),
		enqueueIdToken: (...steps) => {
			enqueue(queues.idToken, steps, "ID-token", prepareIdFault);
			if (queues.idToken.some(({ kind }) => kind === "bad-signature"))
				void stranger().catch(() => {});
		},
		enqueueDiscovery: (...steps) => enqueue(queues.discovery, steps, "discovery", prepareDiscovery),
		enqueueRedirect: (...steps) => enqueue(queues.redirect, steps, "redirect", prepareRedirect),
		enqueueTokenError: (...steps) =>
			enqueue(queues.tokenError, steps, "token error", prepareTokenError),
		enqueueTokenAnswer: (...steps) =>
			enqueue(queues.tokenAnswer, steps, "token answer", prepareTokenAnswer),
		enqueueRevocation: (...steps) =>
			enqueue(queues.revocation, steps, "revocation", prepareRevocation),
		accessGrant: (value) => {
			const entry = typeof value === "string" ? tokens.get(value) : undefined;
			if (entry?.kind !== "access") return;
			const { client, account: owner } = entry.family;
			return defined<SiwcAuthAccessGrant>({
				clientId: client.clientId,
				subject: owner.subject,
				email: owner.email,
				scopes: entry.scopes,
				expiresAt: entry.expiresAt,
				state: grantState(entry) ?? "active",
			});
		},
		refreshGrant: (value) => {
			const entry = typeof value === "string" ? tokens.get(value) : undefined;
			if (entry?.kind !== "refresh") return;
			return defined<SiwcAuthRefreshGrant>({
				clientId: entry.family.client.clientId,
				subject: entry.family.account.subject,
				scopes: entry.scopes,
				expiresAt: entry.expiresAt,
				state: grantState(entry) ?? (entry.used ? "used" : "current"),
			});
		},
		clients: () =>
			Object.freeze(
				[...registered.values()].map(({ account: owner, families: _, ...client }) =>
					defined({ ...client, subject: owner.subject, email: owner.email }),
				),
			),
		authorizations: () => Object.freeze([...logs.authorizations]),
		tokenRequests: () => Object.freeze([...logs.tokenRequests]),
		revocations: () => Object.freeze([...logs.revocations]),
		problems: () => Object.freeze([...logs.problems]),
		issued: () =>
			Object.freeze({
				codes: Object.freeze([...issued.codes]),
				accessTokens: Object.freeze([...issued.accessTokens]),
				refreshTokens: Object.freeze([...issued.refreshTokens]),
				idTokens: Object.freeze([...issued.idTokens]),
			}),
		queued: () =>
			Object.freeze(
				Object.fromEntries(
					Object.entries(queues).map(([name, queue]) => [name, queue.length]),
				) as Record<keyof SiwcAuthQueued, number>,
			),
	};
	// The controls go on createFake's own object, so resolveFakeTransport still knows it.
	return Object.assign(fake, controls);
}
