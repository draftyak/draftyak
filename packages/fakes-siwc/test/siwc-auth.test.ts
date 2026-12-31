import { createHash, webcrypto } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { manualClock } from "@draftyak/fakes/faults";
import { createRecorder } from "@draftyak/fakes/recorder";
import { resolveFakeTransport } from "@draftyak/fakes/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createSiwcAuthFake,
	SIWC_AUTH_ACCOUNT,
	SIWC_AUTH_ENDPOINTS,
	SIWC_AUTH_HOST,
	SIWC_AUTH_IDENTITY_ONLY,
	SIWC_AUTH_ISSUER,
	SIWC_AUTH_NO_PLAN,
	SIWC_AUTH_PATHS,
	SIWC_AUTH_PLAN_SCOPE,
	SIWC_AUTH_REGISTRATION_CLIENT,
	SIWC_AUTH_RESOURCE,
	SIWC_AUTH_SCOPES,
	type SiwcAuthAccount,
	type SiwcAuthConsent,
	type SiwcAuthDiscoveryField,
	type SiwcAuthFake,
	type SiwcAuthIdTokenFault,
	type SiwcAuthTokenAnswer,
	type SiwcAuthTokenChange,
	type SiwcAuthTokenError,
} from "../src/siwc-auth.ts";
import { json, listeners, rawGet } from "./helpers.ts";

const START = Date.UTC(2026, 9, 31, 7);
const STATE = "DYTEST-state-".padEnd(43, "s");
const NONCE = "DYTEST-nonce-".padEnd(43, "n");
const VERIFIER = "DYTEST-verifier-".padEnd(43, "v");
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const HOST_ID = "urn:uuid:5f0c6f9e-1d2b-4c3a-8e4f-0a1b2c3d4e5f";
const OTHER_HOST_ID = "urn:uuid:8a7b6c5d-4e3f-4a2b-9c1d-0e9f8a7b6c5d";
const CALLBACK = "http://127.0.0.1:1455/auth/callback";
const PLAN = SIWC_AUTH_PLAN_SCOPE;
const ALL = SIWC_AUTH_SCOPES.join(" ");
const NO_PLAN = "openid profile email offline_access resource.invoke";
const OTHER: SiwcAuthAccount = {
	subject: "DYTEST-user-000002",
	email: "dytest-other@auth.draftyak.example",
};
const FORM = { "content-type": "application/x-www-form-urlencoded" };
const BOM = String.fromCharCode(0xfeff);
const REQUEST_ID = /^DYTEST_req_[1-9]\d*$/;
const UNKNOWN_CLIENT = "oaiapp_DYTEST0000000000000000777";
const ELSEWHERE = "https://elsewhere.draftyak.example";
const TOKEN = SIWC_AUTH_PATHS.token;
const REVOKE = SIWC_AUTH_PATHS.revocation;
const REDIRECT_PATHS = [
	SIWC_AUTH_PATHS.discovery,
	SIWC_AUTH_PATHS.jwks,
	SIWC_AUTH_PATHS.token,
	SIWC_AUTH_PATHS.revocation,
];
const FIELDS: readonly SiwcAuthDiscoveryField[] = [
	"authorization_endpoint",
	"token_endpoint",
	"revocation_endpoint",
	"jwks_uri",
];
// The discovery document as recorded live, less the fields whose values weren't recorded.
const DOCUMENT: Readonly<Record<string, unknown>> = {
	issuer: "https://auth.openai.com",
	authorization_endpoint: "https://auth.openai.com/api/accounts/authorize",
	token_endpoint: "https://auth.openai.com/api/accounts/oauth/token",
	revocation_endpoint: "https://auth.openai.com/api/accounts/oauth/revoke",
	jwks_uri: "https://auth.openai.com/.well-known/jwks.json",
	response_types_supported: ["code"],
	code_challenge_methods_supported: ["S256"],
	grant_types_supported: ["authorization_code", "refresh_token"],
	id_token_signing_alg_values_supported: ["RS256"],
	scopes_supported: ["email", "offline_access", "openid", "profile"],
	token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
};
const REQUIRED = [
	"client_id",
	"ext_agent_host_id",
	"response_type",
	"redirect_uri",
	"scope",
	"resource",
	"state",
	"nonce",
	"code_challenge_method",
	"code_challenge",
];

type Fields = Readonly<Record<string, string | undefined>>;

interface TokenBody {
	readonly access_token?: string;
	readonly refresh_token?: string;
	readonly id_token?: string;
	readonly token_type?: string;
	readonly expires_in?: number;
	readonly scope?: string;
	readonly earliest_refresh_at?: number;
}

interface Session {
	readonly clientId: string;
	readonly access: string;
	readonly refresh: string;
	readonly idToken: string;
	readonly body: TokenBody;
}

function present<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error("DYTEST fixture value missing");
	return value;
}

function encode(fields: Fields): string {
	const params = new URLSearchParams();
	for (const [name, value] of Object.entries(fields))
		if (value !== undefined) params.append(name, value);
	return params.toString();
}

const REGISTRATION: Fields = {
	client_id: SIWC_AUTH_REGISTRATION_CLIENT,
	agent_name_hint: "DraftYak",
	ext_agent_host_id: HOST_ID,
	response_type: "code",
	redirect_uri: CALLBACK,
	scope: ALL,
	resource: SIWC_AUTH_RESOURCE,
	state: STATE,
	nonce: NONCE,
	code_challenge_method: "S256",
	code_challenge: CHALLENGE,
};

const authorizeUrl = (overrides: Fields = {}): string =>
	`${SIWC_AUTH_PATHS.authorization}?${encode({ ...REGISTRATION, ...overrides })}`;
const reauthorizeUrl = (clientId: string, overrides: Fields = {}): string =>
	authorizeUrl({ client_id: clientId, agent_name_hint: undefined, ...overrides });
const queryOf = (url: string): string => url.slice(url.indexOf("?") + 1);

async function authorizeAt(fake: SiwcAuthFake, url: string): Promise<URL> {
	const response = await fake.fetch(url, { redirect: "manual" });
	expect(response.status).toBe(302);
	return new URL(present(response.headers.get("location")));
}

async function callback(
	fake: SiwcAuthFake,
	url: string = authorizeUrl(),
): Promise<{ readonly code: string; readonly clientId: string | null; readonly location: URL }> {
	const location = await authorizeAt(fake, url);
	return {
		code: present(location.searchParams.get("code")),
		clientId: location.searchParams.get("client_id"),
		location,
	};
}

// A callback a name-client step scripted: the usual redirect URI, state and code, and the named client.
function expectNamed(location: URL, clientId: string): void {
	expect(`${location.origin}${location.pathname}`).toBe(CALLBACK);
	expect([...location.searchParams.keys()].sort()).toEqual(["client_id", "code", "state"]);
	expect(location.searchParams.get("state")).toBe(STATE);
	expect(location.searchParams.get("code")).toMatch(/^DYTEST-auth-code-\d{6}$/);
	expect(location.searchParams.get("client_id")).toBe(clientId);
}

const post = (
	fake: SiwcAuthFake,
	target: string,
	body: BodyInit,
	headers: HeadersInit = FORM,
): Promise<Response> => fake.fetch(target, { method: "POST", headers, body });

const exchangeForm = (clientId: string, code: string, overrides: Fields = {}): string =>
	encode({
		grant_type: "authorization_code",
		client_id: clientId,
		code,
		code_verifier: VERIFIER,
		redirect_uri: CALLBACK,
		resource: SIWC_AUTH_RESOURCE,
		...overrides,
	});
const refreshForm = (clientId: string, token: string, overrides: Fields = {}): string =>
	encode({
		grant_type: "refresh_token",
		client_id: clientId,
		refresh_token: token,
		resource: SIWC_AUTH_RESOURCE,
		...overrides,
	});
const revokeForm = (clientId: string, token: string, overrides: Fields = {}): string =>
	encode({ token, token_type_hint: "refresh_token", client_id: clientId, ...overrides });

const exchange = (fake: SiwcAuthFake, clientId: string, code: string, overrides: Fields = {}) =>
	post(fake, TOKEN, exchangeForm(clientId, code, overrides));
const refresh = (fake: SiwcAuthFake, clientId: string, token: string, overrides: Fields = {}) =>
	post(fake, TOKEN, refreshForm(clientId, token, overrides));
const revoke = (fake: SiwcAuthFake, clientId: string, token: string, overrides: Fields = {}) =>
	post(fake, REVOKE, revokeForm(clientId, token, overrides));

async function signIn(fake: SiwcAuthFake, url: string = authorizeUrl()): Promise<Session> {
	const { code, clientId } = await callback(fake, url);
	const response = await exchange(fake, present(clientId), code);
	expect(response.status).toBe(200);
	const body = await json<TokenBody>(response);
	return {
		clientId: present(clientId),
		access: present(body.access_token),
		refresh: present(body.refresh_token),
		idToken: present(body.id_token),
		body,
	};
}

const live = (error: string) => ({
	error,
	error_description: "DYTEST synthetic refusal",
	error_reason: error,
});

interface Decoded {
	readonly header: Record<string, unknown>;
	readonly claims: Record<string, unknown>;
	readonly parts: readonly string[];
}

function decode(token: string): Decoded {
	const parts = token.split(".");
	const part = (at: number): Record<string, unknown> =>
		JSON.parse(Buffer.from(present(parts[at]), "base64url").toString("utf8")) as Record<
			string,
			unknown
		>;
	return { header: part(0), claims: part(1), parts };
}

type PublicKey = webcrypto.JsonWebKey & { readonly kid: string };

async function servedKeys(fake: SiwcAuthFake): Promise<PublicKey[]> {
	return (await json<{ keys: PublicKey[] }>(fake.fetch(SIWC_AUTH_PATHS.jwks))).keys;
}

// The kids of every served JWKS key an ID token's signature verifies under, checked independently.
async function verifyingKids(fake: SiwcAuthFake, token: string): Promise<string[]> {
	const [header = "", payload = "", signature = ""] = token.split(".");
	if (signature === "") return [];
	const kids: string[] = [];
	for (const jwk of await servedKeys(fake)) {
		const key = await webcrypto.subtle.importKey(
			"jwk",
			jwk,
			{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
			false,
			["verify"],
		);
		const signed = new TextEncoder().encode(`${header}.${payload}`);
		const bytes = Buffer.from(signature, "base64url");
		if (await webcrypto.subtle.verify("RSASSA-PKCS1-v1_5", key, bytes, signed)) kids.push(jwk.kid);
	}
	return kids;
}

// Whether an ID token verifies under the served key its kid names.
async function verifies(fake: SiwcAuthFake, token: string): Promise<boolean> {
	return (await verifyingKids(fake, token)).includes(String(decode(token).header.kid));
}

// Why a relying party would refuse an ID token at START, checked independently of the fake.
async function refusals(
	fake: SiwcAuthFake,
	token: string,
	clientId: string,
	nonce: string | undefined,
): Promise<string[]> {
	const { header, claims } = decode(token);
	const aud: unknown[] = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
	const now = START / 1_000;
	const checks: [boolean, string][] = [
		[header.alg === "RS256", "alg"],
		[await verifies(fake, token), "signature"],
		[claims.iss === SIWC_AUTH_ISSUER, "iss"],
		[aud.includes(clientId), "aud"],
		[claims.azp === undefined ? aud.length === 1 : claims.azp === clientId, "azp"],
		[typeof claims.exp === "number" && claims.exp > now, "exp"],
		[typeof claims.iat === "number" && claims.iat <= now, "iat"],
		[claims.nonce === nonce, "nonce"],
	];
	return checks.filter(([ok]) => !ok).map(([, reason]) => reason);
}

// The names two decoded parts disagree on, jti aside, since every ID token has its own.
function changed(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
	const names = new Set([...Object.keys(a), ...Object.keys(b)]);
	names.delete("jti");
	return [...names].filter((name) => JSON.stringify(a[name]) !== JSON.stringify(b[name])).sort();
}

// The length of the longest run of a's characters that b also holds.
function sharedRun(a: string, b: string): number {
	let longest = 0;
	for (let start = 0; start < a.length; start++)
		for (let end = start + longest + 1; end <= a.length && b.includes(a.slice(start, end)); end++)
			longest = end - start;
	return longest;
}

const trap = () =>
	vi.fn((): never => {
		throw new Error("DYTEST trap called");
	});

function proxyTraps() {
	return {
		get: trap(),
		has: trap(),
		ownKeys: trap(),
		getOwnPropertyDescriptor: trap(),
		getPrototypeOf: trap(),
		set: trap(),
		defineProperty: trap(),
	};
}

interface Hostile {
	readonly name: string;
	readonly value: unknown;
	readonly spies: readonly unknown[];
}

// Arrays a caller could hand in, each with throwing spies where the fake must never reach.
function hostileArrays(valid: readonly string[]): Hostile[] {
	const iterator = trap();
	const some = trap();
	const getter = trap();
	const traps = proxyTraps();
	const own = (key: PropertyKey, value: unknown): string[] => {
		const values = [...valid];
		Object.defineProperty(values, key, { value });
		return values;
	};
	const accessor = [...valid];
	Object.defineProperty(accessor, 0, { get: getter, enumerable: true });
	class Subclass extends Array<string> {}
	const subclass = new Subclass();
	subclass.push(...valid);
	return [
		{ name: "an own iterator", value: own(Symbol.iterator, iterator), spies: [iterator] },
		{ name: "an own some", value: own("some", some), spies: [some] },
		{ name: "a hole", value: new Array<string>(1), spies: [] },
		{ name: "an accessor element", value: accessor, spies: [getter] },
		{ name: "a subclass instance", value: subclass, spies: [] },
		{ name: "a Proxy", value: new Proxy([...valid], traps), spies: Object.values(traps) },
	];
}

const EMPTY_QUEUES = {
	consent: 0,
	callback: 0,
	idToken: 0,
	discovery: 0,
	redirect: 0,
	tokenError: 0,
	tokenAnswer: 0,
	revocation: 0,
};

function cleanup(): void {
	const open = listeners();
	afterEach(open.closeAll);
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});
}

describe("siwc-auth acceptance", () => {
	cleanup();

	it("serves discovery with the issuer, endpoints and lists recorded live", async () => {
		const fake = createSiwcAuthFake({ clock: manualClock(START) });
		const response = await fake.fetch(SIWC_AUTH_PATHS.discovery);
		expect(response.status).toBe(200);
		expect(response.headers.get("x-request-id")).toMatch(REQUEST_ID);
		expect(response.headers.get("date")).toBe(new Date(START).toUTCString());
		const document = await json<Record<string, unknown>>(response);
		expect(document).toEqual(DOCUMENT);
		for (const field of FIELDS)
			expect(new URL(String(document[field])).origin).toBe(SIWC_AUTH_ISSUER);
		expect(fake.endpoints).toBe(SIWC_AUTH_ENDPOINTS);
		expect(SIWC_AUTH_ENDPOINTS).toEqual({
			discovery: "https://auth.openai.com/.well-known/openid-configuration",
			jwks: "https://auth.openai.com/.well-known/jwks.json",
			authorization: "https://auth.openai.com/api/accounts/authorize",
			token: "https://auth.openai.com/api/accounts/oauth/token",
			revocation: "https://auth.openai.com/api/accounts/oauth/revoke",
		});
	});

	it("serves four public RS256 keys without a request id", async () => {
		const fake = createSiwcAuthFake();
		const response = await fake.fetch(SIWC_AUTH_PATHS.jwks);
		expect(response.status).toBe(200);
		expect(response.headers.has("x-request-id")).toBe(false);
		const { keys } = await json<{ keys: Record<string, unknown>[] }>(response);
		expect(keys).toHaveLength(4);
		expect(new Set(keys.map((key) => key.kid)).size).toBe(4);
		for (const key of keys) {
			expect(Object.keys(key).sort()).toEqual(["alg", "e", "kid", "kty", "n", "use"]);
			expect(key).toMatchObject({ kty: "RSA", use: "sig", alg: "RS256" });
		}
	});

	it("completes a full sign-in whose ID token verifies against the JWKS", async () => {
		const fake = createSiwcAuthFake({ clock: manualClock(START) });
		const sent = new URLSearchParams(queryOf(authorizeUrl()));
		expect(sent.get("client_id")).toBe("dynamic_agent_client");
		expect(sent.get("agent_name_hint")).toBe("DraftYak");
		expect(sent.get("code_challenge_method")).toBe("S256");
		expect(sent.get("scope")).toBe(ALL);
		expect(sent.has("prompt")).toBe(false);
		const authorized = await fake.fetch(authorizeUrl(), { redirect: "manual" });
		expect(authorized.status).toBe(302);
		expect(authorized.headers.get("cache-control")).toBe("no-store");
		const location = new URL(present(authorized.headers.get("location")));
		expect(`${location.origin}${location.pathname}`).toBe(CALLBACK);
		expect([...location.searchParams.keys()].sort()).toEqual(["client_id", "code", "state"]);
		expect(location.searchParams.get("state")).toBe(STATE);
		const clientId = present(location.searchParams.get("client_id"));
		expect(clientId).toMatch(/^oaiapp_.{25}$/);
		const response = await exchange(fake, clientId, present(location.searchParams.get("code")));
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(response.headers.get("pragma")).toBe("no-cache");
		expect(response.headers.get("x-request-id")).toMatch(REQUEST_ID);
		const body = await json<TokenBody>(response);
		expect(Object.keys(body).sort()).toEqual([
			"access_token",
			"earliest_refresh_at",
			"expires_in",
			"id_token",
			"refresh_token",
			"scope",
			"token_type",
		]);
		expect(body).toMatchObject({
			token_type: "Bearer",
			expires_in: 3_600,
			scope: ALL,
			earliest_refresh_at: START / 1_000 + 3_240,
		});
		const idToken = present(body.id_token);
		const { header, claims } = decode(idToken);
		expect(header).toEqual({ alg: "RS256", kid: (await servedKeys(fake))[1]?.kid, typ: "JWT" });
		expect(claims).toMatchObject({
			iss: SIWC_AUTH_ISSUER,
			aud: [clientId],
			sub: SIWC_AUTH_ACCOUNT.subject,
			email: SIWC_AUTH_ACCOUNT.email,
			email_verified: true,
			nonce: NONCE,
			auth_time: START / 1_000,
			iat: START / 1_000,
			exp: START / 1_000 + 3_600,
		});
		expect(claims).not.toHaveProperty("azp");
		expect(await verifies(fake, idToken)).toBe(true);
		expect(fake.problems()).toEqual([]);
		expect(fake.clients()).toEqual([
			{
				clientId,
				hostId: HOST_ID,
				nameHint: "DraftYak",
				subject: SIWC_AUTH_ACCOUNT.subject,
				email: SIWC_AUTH_ACCOUNT.email,
				withheld: [],
				removed: false,
			},
		]);
	});

	it("refreshes with rotation and an ID token that keeps the claims less nonce", async () => {
		const clock = manualClock(START);
		const fake = createSiwcAuthFake({ clock });
		const first = await signIn(fake);
		clock.advance(60_000);
		const response = await refresh(fake, first.clientId, first.refresh);
		expect(response.status).toBe(200);
		const body = await json<TokenBody>(response);
		expect(body.access_token).not.toBe(first.access);
		expect(body.refresh_token).not.toBe(first.refresh);
		expect(fake.refreshGrant(first.refresh)?.state).toBe("used");
		expect(body.scope).toBe(ALL);
		expect(body.earliest_refresh_at).toBe((START + 60_000) / 1_000 + 3_240);
		const signedIn = decode(first.idToken).claims;
		const refreshed = decode(present(body.id_token)).claims;
		for (const claim of ["iss", "aud", "sub", "email", "email_verified", "auth_time"])
			expect(refreshed[claim]).toEqual(signedIn[claim]);
		expect(Object.keys(refreshed).sort()).toEqual(
			Object.keys(signedIn)
				.filter((name) => name !== "nonce")
				.sort(),
		);
		expect(refreshed.iat).toBe((START + 60_000) / 1_000);
		expect(await verifies(fake, present(body.id_token))).toBe(true);
		expect(fake.accessGrant(present(body.access_token))?.state).toBe("active");
		expect(fake.accessGrant(first.access)?.state).toBe("active");
		const early = await refresh(fake, first.clientId, present(body.refresh_token));
		expect(early.status).toBe(200);
	});

	it("stamps auth_time with the authorization's second, which a refresh keeps", async () => {
		const clock = manualClock(START);
		const fake = createSiwcAuthFake({ clock });
		const first = await signIn(fake);
		expect(decode(first.idToken).claims.auth_time).toBe(START / 1_000);
		clock.advance(300_000);
		const later = await callback(fake, reauthorizeUrl(first.clientId));
		const reauthorized = await json<TokenBody>(exchange(fake, first.clientId, later.code));
		expect(decode(present(reauthorized.id_token)).claims.auth_time).toBe(START / 1_000 + 300);
		const refreshed = await json<TokenBody>(refresh(fake, first.clientId, first.refresh));
		expect(decode(present(refreshed.id_token)).claims).toMatchObject({
			auth_time: START / 1_000,
			iat: START / 1_000 + 300,
		});
	});

	it("reauthorizes with the saved client: no consent, no new client, no client_id back", async () => {
		const fake = createSiwcAuthFake();
		const first = await signIn(fake);
		fake.enqueueConsent({ kind: "decline" });
		const location = await authorizeAt(
			fake,
			reauthorizeUrl(first.clientId, {
				id_token_hint: first.idToken,
				login_hint: SIWC_AUTH_ACCOUNT.email,
			}),
		);
		expect(location.searchParams.has("client_id")).toBe(false);
		expect(fake.queued().consent).toBe(1);
		expect(fake.clients()).toHaveLength(1);
		expect(fake.authorizations().at(-1)).toMatchObject({
			outcome: "code",
			consentShown: false,
			registered: false,
			clientId: first.clientId,
		});
		const code = present(location.searchParams.get("code"));
		expect((await exchange(fake, first.clientId, code)).status).toBe(200);
	});

	it("mints a new client for every registration, even with the same host ID", async () => {
		const fake = createSiwcAuthFake();
		const first = await signIn(fake);
		const second = await signIn(fake);
		expect(second.clientId).not.toBe(first.clientId);
		expect(fake.clients().map(({ hostId }) => hostId)).toEqual([HOST_ID, HOST_ID]);
	});

	it("revokes a family, and answers any other token with the same empty 200", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		const response = await revoke(fake, session.clientId, session.refresh);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("");
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(response.headers.get("x-request-id")).toMatch(REQUEST_ID);
		expect(fake.accessGrant(session.access)?.state).toBe("revoked");
		const refused = await refresh(fake, session.clientId, session.refresh);
		expect(refused.status).toBe(400);
		expect(await refused.json()).toEqual(live("invalid_grant"));
		for (const token of ["DYTEST-unknown-token", session.access, session.refresh]) {
			const answer = await revoke(fake, session.clientId, token);
			expect(answer.status).toBe(200);
			expect(await answer.text()).toBe("");
		}
		expect(fake.revocations().map(({ revoked }) => revoked)).toEqual([true, false, false, false]);
	});

	it("revokes only with a refresh token, sent with its own client", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		const other = await signIn(fake);
		for (const [clientId, token] of [
			[session.clientId, session.access],
			[other.clientId, session.refresh],
		] as const) {
			const answer = await revoke(fake, clientId, token);
			expect(answer.status).toBe(200);
			expect(await answer.text()).toBe("");
		}
		expect(fake.revocations().map(({ revoked }) => revoked)).toEqual([false, false]);
		expect(fake.accessGrant(session.access)?.state).toBe("active");
		expect(fake.refreshGrant(session.refresh)?.state).toBe("current");
		expect((await refresh(fake, session.clientId, session.refresh)).status).toBe(200);
	});

	it("refuses a replayed code, which burns on first use", async () => {
		const fake = createSiwcAuthFake();
		const { code, clientId } = await callback(fake);
		expect((await exchange(fake, present(clientId), code)).status).toBe(200);
		const replay = await exchange(fake, present(clientId), code);
		expect(replay.status).toBe(400);
		expect(await replay.json()).toEqual(live("invalid_grant"));
	});

	it("revokes the tokens a replayed code issued, and no other family of its client", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		const { code } = await callback(fake, reauthorizeUrl(session.clientId));
		const exchanged = await exchange(fake, session.clientId, code);
		expect(exchanged.status).toBe(200);
		const first = await json<TokenBody>(exchanged);
		const replay = await exchange(fake, session.clientId, code);
		expect(replay.status).toBe(400);
		expect(await replay.json()).toEqual(live("invalid_grant"));
		expect(fake.accessGrant(present(first.access_token))?.state).toBe("revoked");
		expect(fake.refreshGrant(present(first.refresh_token))?.state).toBe("revoked");
		expect(await json(refresh(fake, session.clientId, present(first.refresh_token)))).toEqual(
			live("invalid_grant"),
		);
		expect(fake.accessGrant(session.access)?.state).toBe("active");
		expect(fake.refreshGrant(session.refresh)?.state).toBe("current");
	});

	it("refuses a wrong verifier, or the challenge sent as one, and burns the code", async () => {
		const fake = createSiwcAuthFake();
		// The challenge is itself a well-formed verifier, so only the S256 check refuses it.
		for (const verifier of ["DYTEST-wrong-".padEnd(43, "w"), CHALLENGE]) {
			const { code, clientId } = await callback(fake);
			const wrong = await exchange(fake, present(clientId), code, { code_verifier: verifier });
			expect(wrong.status, verifier).toBe(400);
			expect(await wrong.json(), verifier).toEqual(live("invalid_grant"));
			expect(await json(exchange(fake, present(clientId), code)), verifier).toEqual(
				live("invalid_grant"),
			);
		}
	});

	it("refuses an exchange whose redirect_uri differs from the authorization's, and burns the code", async () => {
		const fake = createSiwcAuthFake();
		// A prefix match would let through the forms that extend the bound URI, and a comparison
		// without case, or of parsed URLs, the forms that spell it differently.
		for (const uri of [
			"http://127.0.0.1:1456/auth/callback",
			`${CALLBACK}/`,
			`${CALLBACK}/x`,
			`${CALLBACK}?x=1`,
			`${CALLBACK}#x`,
			`${CALLBACK} `,
			"http://localhost:1455/auth/callback",
			"https://127.0.0.1:1455/auth/callback",
			"HTTP://127.0.0.1:1455/auth/callback",
			"http://127.0.0.1:1455/AUTH/callback",
			"http://127.0.0.1:01455/auth/callback",
		]) {
			const { code, clientId } = await callback(fake);
			const response = await exchange(fake, present(clientId), code, { redirect_uri: uri });
			expect(response.status, uri).toBe(400);
			expect(await response.json(), uri).toEqual(live("invalid_grant"));
			const again = await exchange(fake, present(clientId), code);
			expect(await again.json(), uri).toEqual(live("invalid_grant"));
		}
	});

	it("refuses an unknown client and dynamic_agent_client at the token endpoint", async () => {
		const fake = createSiwcAuthFake();
		const { code } = await callback(fake);
		for (const clientId of [UNKNOWN_CLIENT, SIWC_AUTH_REGISTRATION_CLIENT]) {
			const response = await exchange(fake, clientId, code);
			expect(response.status).toBe(401);
			expect(await response.json()).toEqual(live("invalid_client"));
		}
	});

	it("refuses a reused refresh token and revokes the whole family", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		const rotated = await json<TokenBody>(refresh(fake, session.clientId, session.refresh));
		const reused = await refresh(fake, session.clientId, session.refresh);
		expect(reused.status).toBe(400);
		expect(await reused.json()).toEqual(live("refresh_token_reused"));
		const after = await refresh(fake, session.clientId, present(rotated.refresh_token));
		expect(await after.json()).toEqual(live("invalid_grant"));
		expect(fake.accessGrant(present(rotated.access_token))?.state).toBe("revoked");
	});

	it("refuses a revoked refresh token with the live error body", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		await revoke(fake, session.clientId, session.refresh);
		const refused = await refresh(fake, session.clientId, session.refresh);
		expect(refused.status).toBe(400);
		const body = await json<Record<string, unknown>>(refused);
		expect(body).toEqual(live("invalid_grant"));
		for (const field of ["error", "error_description", "error_reason"])
			expect(typeof body[field]).toBe("string");
	});

	it("refuses another client's code and refresh token, and an expired code", async () => {
		const clock = manualClock(START);
		const fake = createSiwcAuthFake({ clock });
		const first = await signIn(fake);
		const second = await signIn(fake);
		const pending = await callback(fake, reauthorizeUrl(first.clientId));
		expect(await json(exchange(fake, second.clientId, pending.code))).toEqual(
			live("invalid_grant"),
		);
		// Another client's attempt burns the code for its own client too.
		expect(await json(exchange(fake, first.clientId, pending.code))).toEqual(live("invalid_grant"));
		expect(await json(refresh(fake, second.clientId, first.refresh))).toEqual(
			live("invalid_grant"),
		);
		const expiring = await callback(fake, reauthorizeUrl(first.clientId));
		clock.advance(600_000);
		expect(await json(exchange(fake, first.clientId, expiring.code))).toEqual(
			live("invalid_grant"),
		);
	});

	it("refuses an access token sent as the refresh token", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		const refused = await refresh(fake, session.clientId, session.access);
		expect(refused.status).toBe(400);
		expect(await refused.json()).toEqual(live("invalid_grant"));
		expect(fake.accessGrant(session.access)?.state).toBe("active");
		expect(fake.refreshGrant(session.refresh)?.state).toBe("current");
		expect((await refresh(fake, session.clientId, session.refresh)).status).toBe(200);
	});
});

describe("siwc-auth request checks", () => {
	cleanup();

	it("refuses malformed token requests without burning the code", async () => {
		const fake = createSiwcAuthFake();
		const { code, clientId: issued } = await callback(fake);
		const clientId = present(issued);
		const rows: [Promise<Response>, number, unknown][] = [
			[
				post(fake, TOKEN, exchangeForm(clientId, code, { grant_type: "password" })),
				400,
				live("unsupported_grant_type"),
			],
			[
				post(fake, TOKEN, exchangeForm(clientId, code, { extra: "x" })),
				400,
				live("invalid_request"),
			],
			[
				post(fake, TOKEN, exchangeForm(clientId, code, { code_verifier: undefined })),
				400,
				live("invalid_request"),
			],
			[
				post(fake, TOKEN, exchangeForm(clientId, code, { resource: "https://api.openai.com/v2" })),
				400,
				live("invalid_request"),
			],
			[
				post(fake, TOKEN, exchangeForm(clientId, code), { "content-type": "text/plain" }),
				415,
				live("invalid_request"),
			],
			[post(fake, `${TOKEN}?x=1`, exchangeForm(clientId, code)), 400, live("invalid_request")],
			[
				post(fake, TOKEN, `${exchangeForm(clientId, code)}&code=${code}`),
				400,
				live("invalid_request"),
			],
			// The bad escapes sit in a bound field, so a parser that let one through would burn the code.
			[
				post(
					fake,
					TOKEN,
					`${exchangeForm(clientId, code, { redirect_uri: undefined })}&redirect_uri=${encodeURIComponent(CALLBACK)}%ZZ`,
				),
				400,
				live("invalid_request"),
			],
			// A well-formed escape of malformed UTF-8, which URLSearchParams alone reads as U+FFFD.
			[
				post(
					fake,
					TOKEN,
					`${exchangeForm(clientId, code, { redirect_uri: undefined })}&redirect_uri=${encodeURIComponent(CALLBACK)}%FF`,
				),
				400,
				live("invalid_request"),
			],
			[post(fake, TOKEN, new Uint8Array([0x78, 0x3d, 0xff])), 400, live("invalid_request")],
			[
				post(fake, TOKEN, `${exchangeForm(clientId, code)}&x=${"x".repeat(16_384)}`),
				413,
				{ error: "request_body_too_large" },
			],
			// A strict form parser keeps a leading ? or byte-order mark in the first name.
			[post(fake, TOKEN, `?${exchangeForm(clientId, code)}`), 400, live("invalid_request")],
			[
				post(fake, TOKEN, `${BOM}${exchangeForm(clientId, code)}`),
				400,
				live("unsupported_grant_type"),
			],
		];
		for (const [response, status, body] of rows) {
			const answer = await response;
			expect(answer.status).toBe(status);
			expect(await answer.json()).toEqual(body);
		}
		expect((await exchange(fake, clientId, code)).status).toBe(200);
	});

	it("refuses revoke forms that start with ? or a byte-order mark, or hold a bad escape, and revokes nothing", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		const form = revokeForm(session.clientId, session.refresh);
		// The bad escapes land in client_id.
		for (const body of [`?${form}`, `${BOM}${form}`, `${form}%ZZ`, `${form}%FF`]) {
			const answer = await post(fake, REVOKE, body);
			expect(answer.status).toBe(400);
			expect(await answer.json()).toEqual(live("invalid_request"));
		}
		expect(fake.problems()).toEqual([
			"revoke: body",
			"revoke: form",
			"revoke: body",
			"revoke: body",
		]);
		expect(fake.revocations().map(({ revoked }) => revoked)).toEqual([false, false, false, false]);
		expect(fake.refreshGrant(session.refresh)?.state).toBe("current");
	});

	interface AuthorizeRow {
		readonly name: string;
		readonly url: (clientId: string) => string;
		// The check that must refuse the row, as problems() names it.
		readonly problem: string;
	}
	const AUTHORIZE_REFUSALS: AuthorizeRow[] = [
		...REQUIRED.map((name) => ({
			name: `no ${name}`,
			url: () => authorizeUrl({ [name]: undefined }),
			problem: `authorize: ${name}`,
		})),
		{
			name: "force_reconsent",
			url: () => authorizeUrl({ force_reconsent: "true" }),
			problem: "authorize: parameter",
		},
		{
			name: "a repeated parameter",
			url: () => `${authorizeUrl()}&state=${STATE}`,
			problem: "authorize: query",
		},
		{
			name: "a query that starts with ?",
			url: () => `${SIWC_AUTH_PATHS.authorization}??${queryOf(authorizeUrl())}`,
			problem: "authorize: query",
		},
		{
			name: "a malformed percent escape",
			url: () => `${authorizeUrl({ state: undefined })}&state=${STATE}%ZZ`,
			problem: "authorize: query",
		},
		{
			name: "a percent escape of malformed UTF-8",
			url: () => `${authorizeUrl({ state: undefined })}&state=${STATE}%FF`,
			problem: "authorize: query",
		},
		{
			name: "an upper-case host ID",
			url: () => authorizeUrl({ ext_agent_host_id: HOST_ID.toUpperCase() }),
			problem: "authorize: ext_agent_host_id",
		},
		{
			name: "a host ID that isn't a UUIDv4",
			url: () =>
				authorizeUrl({ ext_agent_host_id: "urn:uuid:5f0c6f9e-1d2b-1c3a-8e4f-0a1b2c3d4e5f" }),
			problem: "authorize: ext_agent_host_id",
		},
		{
			name: "response_type token",
			url: () => authorizeUrl({ response_type: "token" }),
			problem: "authorize: response_type",
		},
		...[
			"http://localhost:1455/auth/callback",
			"https://127.0.0.1:1455/auth/callback",
			"http://127.0.0.1:1455/callback",
			"http://127.0.0.1:1455/auth/callback?x=1",
			"http://127.0.0.1:0/auth/callback",
			"http://127.0.0.1:65536/auth/callback",
			"http://127.0.0.1:01/auth/callback",
		].map((uri) => ({
			name: `redirect_uri ${uri}`,
			url: () => authorizeUrl({ redirect_uri: uri }),
			problem: "authorize: redirect_uri",
		})),
		{
			name: "another resource",
			url: () => authorizeUrl({ resource: "https://api.openai.com/v2" }),
			problem: "authorize: resource",
		},
		...["openid", "profile", "email"].map((scope) => ({
			name: `a scope without ${scope}`,
			url: () =>
				authorizeUrl({ scope: SIWC_AUTH_SCOPES.filter((entry) => entry !== scope).join(" ") }),
			problem: "authorize: scope",
		})),
		{
			name: "an unknown scope",
			url: () => authorizeUrl({ scope: `${ALL} DYTEST-scope` }),
			problem: "authorize: scope",
		},
		{
			name: "a repeated scope",
			url: () => authorizeUrl({ scope: `${ALL} openid` }),
			problem: "authorize: scope",
		},
		{
			name: "an empty scope entry",
			url: () => authorizeUrl({ scope: ` ${ALL}` }),
			problem: "authorize: scope",
		},
		{
			name: "a 21-character state",
			url: () => authorizeUrl({ state: "s".repeat(21) }),
			problem: "authorize: state",
		},
		{
			name: "a 21-character nonce",
			url: () => authorizeUrl({ nonce: "n".repeat(21) }),
			problem: "authorize: nonce",
		},
		{
			name: "the plain method",
			url: () => authorizeUrl({ code_challenge_method: "plain" }),
			problem: "authorize: code_challenge_method",
		},
		// A base64 encoder that isn't base64url, or that pads, makes these.
		...[
			["a 42-character challenge", CHALLENGE.slice(1)],
			["a challenge with a plus sign", `${CHALLENGE.slice(1)}+`],
			["a challenge with a slash", `${CHALLENGE.slice(1)}/`],
			["a challenge padded to 44 characters", `${CHALLENGE}=`],
			["the challenge in standard base64", createHash("sha256").update(VERIFIER).digest("base64")],
		].map(([name, challenge]) => ({
			name: String(name),
			url: () => authorizeUrl({ code_challenge: challenge }),
			problem: "authorize: code_challenge",
		})),
		{
			name: "a registration without agent_name_hint",
			url: () => authorizeUrl({ agent_name_hint: undefined }),
			problem: "authorize: agent_name_hint",
		},
		{
			name: "a reauthorization with agent_name_hint",
			url: (clientId) => reauthorizeUrl(clientId, { agent_name_hint: "DraftYak" }),
			problem: "authorize: agent_name_hint",
		},
		{
			name: "a registration with id_token_hint",
			url: () => authorizeUrl({ id_token_hint: "DYTEST.hint.value" }),
			problem: "authorize: id_token_hint",
		},
		{
			name: "a registration with login_hint",
			url: () => authorizeUrl({ login_hint: "dytest-owner@auth.draftyak.example" }),
			problem: "authorize: login_hint",
		},
		{
			name: "an id_token_hint the fake didn't issue",
			url: (clientId) => reauthorizeUrl(clientId, { id_token_hint: "DYTEST.hint.value" }),
			problem: "authorize: id_token_hint",
		},
		{
			name: "prompt=login",
			url: () => authorizeUrl({ prompt: "login" }),
			problem: "authorize: prompt",
		},
		{
			name: "an unknown client",
			url: () => reauthorizeUrl(UNKNOWN_CLIENT),
			problem: "authorize: client_id",
		},
		{
			name: "a saved client with another host ID",
			url: (clientId) => reauthorizeUrl(clientId, { ext_agent_host_id: OTHER_HOST_ID }),
			problem: "authorize: ext_agent_host_id",
		},
		{
			name: "a fragment",
			url: () => `${authorizeUrl()}#fragment`,
			problem: "authorize: target",
		},
	];

	it.each(AUTHORIZE_REFUSALS)("refuses an authorization with $name", async ({ url, problem }) => {
		const fake = createSiwcAuthFake();
		const clientId = fake.registerClient({ hostId: HOST_ID });
		const response = await fake.fetch(url(clientId), { redirect: "manual" });
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual(live("invalid_request"));
		expect(response.headers.has("location")).toBe(false);
		expect(response.headers.has("x-request-id")).toBe(false);
		expect(fake.problems()).toEqual([problem]);
		expect(fake.issued().codes).toEqual([]);
		expect(fake.clients()).toHaveLength(1);
		expect(fake.authorizations()).toMatchObject([{ outcome: "refused", registered: false }]);
	});

	it("refuses a registration that carries an ID token the fake issued", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		const hint = { id_token_hint: session.idToken };
		const response = await fake.fetch(authorizeUrl(hint), { redirect: "manual" });
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual(live("invalid_request"));
		expect(response.headers.has("location")).toBe(false);
		expect(fake.problems()).toEqual(["authorize: id_token_hint"]);
		expect(fake.clients()).toHaveLength(1);
		expect(fake.issued().codes).toHaveLength(1);
		// The same hint passes on a reauthorization of the client it was issued to.
		await authorizeAt(fake, reauthorizeUrl(session.clientId, hint));
	});

	it("answers an unknown path, another method and a query in the live form", async () => {
		const fake = createSiwcAuthFake();
		const unknown = await fake.fetch("/api/accounts/unknown");
		expect(unknown.status).toBe(404);
		expect(await unknown.json()).toEqual(live("not_found"));
		expect(unknown.headers.has("x-request-id")).toBe(false);
		const methods = [
			[SIWC_AUTH_PATHS.discovery, "POST", "GET"],
			[SIWC_AUTH_PATHS.jwks, "DELETE", "GET"],
			[SIWC_AUTH_PATHS.authorization, "POST", "GET"],
			[TOKEN, "GET", "POST"],
			[REVOKE, "PUT", "POST"],
		] as const;
		for (const [target, method, allow] of methods) {
			const response = await fake.fetch(target, { method });
			expect(response.status).toBe(405);
			expect(response.headers.get("allow")).toBe(allow);
			expect(response.headers.has("x-request-id")).toBe(false);
			expect(await response.json()).toEqual(live("method_not_allowed"));
		}
		const discovery = await fake.fetch(`${SIWC_AUTH_PATHS.discovery}?x=1`);
		expect(discovery.status).toBe(400);
		expect(discovery.headers.get("x-request-id")).toMatch(REQUEST_ID);
		const jwks = await fake.fetch(`${SIWC_AUTH_PATHS.jwks}?x=1`);
		expect(jwks.status).toBe(400);
		expect(jwks.headers.has("x-request-id")).toBe(false);
		expect(fake.problems()).toEqual([
			"route",
			...methods.map(() => "method"),
			"discovery: query",
			"jwks: query",
		]);
	});
});

describe("siwc-auth consent", () => {
	cleanup();

	it("serves a no-plan grant with a refresh token, and keeps it narrowed on refresh", async () => {
		const fake = createSiwcAuthFake();
		fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_NO_PLAN });
		const session = await signIn(fake);
		expect(session.body.scope).toBe(NO_PLAN);
		expect(fake.accessGrant(session.access)?.scopes).not.toContain(PLAN);
		const refreshed = await json<TokenBody>(refresh(fake, session.clientId, session.refresh));
		expect(refreshed.scope).toBe(NO_PLAN);
		expect(fake.accessGrant(present(refreshed.access_token))?.scopes).toEqual(NO_PLAN.split(" "));
	});

	it("serves an identity-only grant: no refresh token, an ID token still", async () => {
		const fake = createSiwcAuthFake();
		fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_IDENTITY_ONLY });
		const { code, clientId } = await callback(fake);
		const body = await json<TokenBody>(exchange(fake, present(clientId), code));
		expect(body).not.toHaveProperty("refresh_token");
		expect(body.scope).toBe("openid profile email");
		expect(body.id_token).toEqual(expect.any(String));
	});

	it("declines consent with the state, and mints nothing", async () => {
		const fake = createSiwcAuthFake();
		fake.enqueueConsent({ kind: "decline" });
		const denied = await fake.fetch(authorizeUrl(), { redirect: "manual" });
		expect(denied.status).toBe(302);
		expect(denied.headers.get("cache-control")).toBe("no-store");
		const location = new URL(present(denied.headers.get("location")));
		expect([...location.searchParams.keys()].sort()).toEqual(["error", "state"]);
		expect(location.searchParams.get("state")).toBe(STATE);
		expect(location.searchParams.get("error")).toBe("access_denied");
		expect(fake.clients()).toEqual([]);
		expect(fake.issued().codes).toEqual([]);
		expect(fake.authorizations()).toMatchObject([
			{ outcome: "access_denied", consentShown: true, registered: false },
		]);
	});

	it("shows consent only on a registration or with prompt=consent", async () => {
		const fake = createSiwcAuthFake();
		fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_NO_PLAN });
		const first = await signIn(fake);
		fake.enqueueConsent({ kind: "allow" });
		const routine = await callback(fake, reauthorizeUrl(first.clientId));
		expect(fake.queued().consent).toBe(1);
		expect((await json<TokenBody>(exchange(fake, first.clientId, routine.code))).scope).toBe(
			NO_PLAN,
		);
		const url = reauthorizeUrl(first.clientId, { prompt: "consent" });
		const enabled = await callback(fake, url);
		expect(fake.queued().consent).toBe(0);
		expect((await json<TokenBody>(exchange(fake, first.clientId, enabled.code))).scope).toBe(ALL);
		expect(fake.clients()[0]?.withheld).toEqual([]);
		const records = fake.authorizations();
		expect(records.map(({ consentShown }) => consentShown)).toEqual([true, false, true]);
		expect(records[2]?.query).toBe(queryOf(url));
		expect(new URLSearchParams(records[2]?.query).get("prompt")).toBe("consent");
	});

	it("changes nothing when the owner declines a prompt=consent reauthorization", async () => {
		const fake = createSiwcAuthFake();
		fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_NO_PLAN });
		const first = await signIn(fake);
		const before = fake.clients();
		fake.enqueueConsent({ kind: "decline" });
		const location = await authorizeAt(fake, reauthorizeUrl(first.clientId, { prompt: "consent" }));
		expect(location.searchParams.get("error")).toBe("access_denied");
		expect(location.searchParams.has("code")).toBe(false);
		expect(fake.clients()).toEqual(before);
		expect((await refresh(fake, first.clientId, first.refresh)).status).toBe(200);
		const routine = await callback(fake, reauthorizeUrl(first.clientId));
		expect((await json<TokenBody>(exchange(fake, first.clientId, routine.code))).scope).toBe(
			NO_PLAN,
		);
	});

	it("withholds only subsets of offline_access, resource.invoke and the plan scope", () => {
		const fake = createSiwcAuthFake();
		for (const scopes of [["openid"], ["profile"], [], ["offline_access", "offline_access"], ["x"]])
			expect(() => fake.enqueueConsent({ kind: "withhold", scopes })).toThrow(TypeError);
		fake.enqueueConsent(
			{ kind: "withhold", scopes: ["resource.invoke"] },
			{ kind: "withhold", scopes: ["offline_access", PLAN] },
		);
		expect(fake.queued().consent).toBe(2);
	});
});

describe("siwc-auth ID-token faults", () => {
	cleanup();

	it("signs a bad-signature ID token with a key outside the JWKS, under the signing kid", async () => {
		const fake = createSiwcAuthFake();
		fake.enqueueIdToken({ kind: "bad-signature" });
		const session = await signIn(fake);
		expect(decode(session.idToken).header.kid).toBe((await servedKeys(fake))[1]?.kid);
		expect(await verifyingKids(fake, session.idToken)).toEqual([]);
		expect(await verifies(fake, (await signIn(fake)).idToken)).toBe(true);
	});

	it("leaves the signature out, under RS256 or alg none", async () => {
		const fake = createSiwcAuthFake();
		fake.enqueueIdToken({ kind: "missing-signature" }, { kind: "missing-signature", alg: "none" });
		for (const alg of ["RS256", "none"]) {
			const { idToken } = await signIn(fake);
			const { header, parts } = decode(idToken);
			expect(parts).toHaveLength(3);
			expect(parts[2]).toBe("");
			expect(header.alg).toBe(alg);
			expect(await verifies(fake, idToken)).toBe(false);
		}
	});

	it("rewrites iss, with a verifying signature", async () => {
		const fake = createSiwcAuthFake();
		fake.enqueueIdToken({ kind: "issuer" }, { kind: "issuer", iss: "https://auth.openai.com/" });
		for (const iss of ["https://issuer.draftyak.example", "https://auth.openai.com/"]) {
			const { idToken } = await signIn(fake);
			expect(decode(idToken).claims.iss).toBe(iss);
			expect(await verifies(fake, idToken)).toBe(true);
		}
	});

	it("rewrites aud, by default to another client, or to a given string", async () => {
		const fake = createSiwcAuthFake();
		fake.enqueueIdToken({ kind: "audience" }, { kind: "audience", aud: "DYTEST-audience" });
		const first = await signIn(fake);
		const { aud } = decode(first.idToken).claims;
		expect(aud).toEqual([expect.stringMatching(/^oaiapp_/)]);
		expect(aud).not.toContain(first.clientId);
		expect(await verifies(fake, first.idToken)).toBe(true);
		const second = await signIn(fake);
		expect(decode(second.idToken).claims.aud).toBe("DYTEST-audience");
		expect(await verifies(fake, second.idToken)).toBe(true);
	});

	it("serves an expired ID token, with a verifying signature", async () => {
		const fake = createSiwcAuthFake({ clock: manualClock(START) });
		fake.enqueueIdToken({ kind: "expired" });
		const { idToken } = await signIn(fake);
		const { claims } = decode(idToken);
		expect(claims.iat).toBe(START / 1_000);
		expect(claims.exp).toBe(START / 1_000 - 3_600);
		expect(await verifies(fake, idToken)).toBe(true);
	});

	it("serves another nonce, with a verifying signature", async () => {
		const fake = createSiwcAuthFake();
		fake.enqueueIdToken({ kind: "nonce" });
		const { idToken } = await signIn(fake);
		const { claims } = decode(idToken);
		expect(claims.nonce).toBe("DYTEST-replayed-nonce");
		expect(claims.nonce).not.toBe(NONCE);
		expect(await verifies(fake, idToken)).toBe(true);
	});

	it.each(["other", "absent", "issued"] as const)(
		"serves several audiences with azp %s",
		async (azp) => {
			const fake = createSiwcAuthFake();
			fake.enqueueIdToken({ kind: "several-audiences", azp });
			const session = await signIn(fake);
			const { claims } = decode(session.idToken);
			expect(claims.aud).toEqual([session.clientId, expect.stringMatching(/^oaiapp_/)]);
			expect((claims.aud as string[])[1]).not.toBe(session.clientId);
			if (azp === "absent") expect(claims).not.toHaveProperty("azp");
			if (azp === "issued") expect(claims.azp).toBe(session.clientId);
			if (azp === "other") {
				expect(claims.azp).toMatch(/^oaiapp_/);
				expect(claims.azp).not.toBe(session.clientId);
			}
			expect(await verifies(fake, session.idToken)).toBe(true);
		},
	);

	it("serves an iat an hour in the future, its one form, with a verifying signature", async () => {
		const fake = createSiwcAuthFake({ clock: manualClock(START) });
		// @ts-expect-error The fault has no form without an iat.
		fake.enqueueIdToken({ kind: "future-iat" }, { kind: "future-iat", iat: "absent" });
		for (let index = 0; index < 2; index++) {
			const { idToken } = await signIn(fake);
			expect(decode(idToken).claims.iat).toBe(START / 1_000 + 3_600);
			expect(await verifies(fake, idToken)).toBe(true);
		}
	});

	interface FaultRow {
		readonly name: string;
		readonly fault: SiwcAuthIdTokenFault;
		/** The claims it changes, against a clean ID token from the same client at the same instant. */
		readonly claims: readonly string[];
		readonly header?: readonly string[];
		readonly signed: boolean;
		/** Why a relying party refuses it; nothing for the positive control. */
		readonly refused: readonly string[];
	}
	const FAULT_ROWS: FaultRow[] = [
		{
			name: "bad-signature",
			fault: { kind: "bad-signature" },
			claims: [],
			signed: false,
			refused: ["signature"],
		},
		{
			name: "missing-signature",
			fault: { kind: "missing-signature" },
			claims: [],
			signed: false,
			refused: ["signature"],
		},
		{
			name: "missing-signature alg none",
			fault: { kind: "missing-signature", alg: "none" },
			claims: [],
			header: ["alg"],
			signed: false,
			refused: ["alg", "signature"],
		},
		{ name: "issuer", fault: { kind: "issuer" }, claims: ["iss"], signed: true, refused: ["iss"] },
		{
			name: "issuer with a trailing slash",
			fault: { kind: "issuer", iss: "https://auth.openai.com/" },
			claims: ["iss"],
			signed: true,
			refused: ["iss"],
		},
		{
			name: "audience",
			fault: { kind: "audience" },
			claims: ["aud"],
			signed: true,
			refused: ["aud"],
		},
		{
			name: "audience as a string",
			fault: { kind: "audience", aud: "DYTEST-audience" },
			claims: ["aud"],
			signed: true,
			refused: ["aud"],
		},
		{
			name: "audience as two other values",
			fault: { kind: "audience", aud: ["DYTEST-audience-1", "DYTEST-audience-2"] },
			claims: ["aud"],
			signed: true,
			refused: ["aud", "azp"],
		},
		{
			name: "expired",
			fault: { kind: "expired" },
			claims: ["exp"],
			signed: true,
			refused: ["exp"],
		},
		{
			name: "nonce",
			fault: { kind: "nonce" },
			claims: ["nonce"],
			signed: true,
			refused: ["nonce"],
		},
		{
			name: "several-audiences azp other",
			fault: { kind: "several-audiences", azp: "other" },
			claims: ["aud", "azp"],
			signed: true,
			refused: ["azp"],
		},
		{
			name: "several-audiences azp absent",
			fault: { kind: "several-audiences", azp: "absent" },
			claims: ["aud"],
			signed: true,
			refused: ["azp"],
		},
		{
			name: "several-audiences azp issued",
			fault: { kind: "several-audiences", azp: "issued" },
			claims: ["aud", "azp"],
			signed: true,
			refused: [],
		},
		{
			name: "future-iat",
			fault: { kind: "future-iat" },
			claims: ["iat"],
			signed: true,
			refused: ["iat"],
		},
	];

	it.each(
		FAULT_ROWS.flatMap((row) =>
			(["authorization_code", "refresh_token"] as const).map((grantType) => ({
				...row,
				grantType,
			})),
		),
	)("serves $name on $grantType as scripted and changes nothing else", async (row) => {
		const fake = createSiwcAuthFake({ clock: manualClock(START) });
		const session = await signIn(fake);
		const { clientId } = session;
		let held = session.refresh;
		// Every ID token here comes from one client at one instant, so only the fault sets one apart.
		const next = async (): Promise<string> => {
			if (row.grantType === "authorization_code") {
				const { code } = await callback(fake, reauthorizeUrl(clientId));
				return present((await json<TokenBody>(exchange(fake, clientId, code))).id_token);
			}
			const body = await json<TokenBody>(refresh(fake, clientId, held));
			held = present(body.refresh_token);
			return present(body.id_token);
		};
		const nonce = row.grantType === "authorization_code" ? NONCE : undefined;
		const clean = await next();
		expect(await refusals(fake, clean, clientId, nonce)).toEqual([]);
		fake.enqueueIdToken({ ...row.fault, grantType: row.grantType });
		const faulted = await next();
		const after = await next();
		const reference = decode(clean);
		const served = decode(faulted);
		expect(changed(served.claims, reference.claims)).toEqual(row.claims);
		expect(changed(served.header, reference.header)).toEqual(row.header ?? []);
		const kid = String(reference.header.kid);
		expect(await verifyingKids(fake, faulted)).toEqual(row.signed ? [kid] : []);
		expect(await refusals(fake, faulted, clientId, nonce)).toEqual(row.refused);
		expect(changed(decode(after).claims, reference.claims)).toEqual([]);
		expect(decode(after).header).toEqual(reference.header);
		expect(await verifyingKids(fake, after)).toEqual([kid]);
		expect(fake.queued().idToken).toBe(0);
	});

	it("applies each fault once, to the next ID token of its grant", async () => {
		const fake = createSiwcAuthFake();
		fake.enqueueIdToken({ kind: "nonce", grantType: "refresh_token" }, { kind: "issuer" });
		const { code, clientId: issued } = await callback(fake);
		const clientId = present(issued);
		expect((await exchange(fake, clientId, "DYTEST-unknown-code")).status).toBe(400);
		expect(fake.queued().idToken).toBe(2);
		const signedIn = await json<TokenBody>(exchange(fake, clientId, code));
		expect(decode(present(signedIn.id_token)).claims).toMatchObject({
			iss: "https://issuer.draftyak.example",
			nonce: NONCE,
		});
		const refreshed = await json<TokenBody>(
			refresh(fake, clientId, present(signedIn.refresh_token)),
		);
		expect(decode(present(refreshed.id_token)).claims).toMatchObject({
			iss: SIWC_AUTH_ISSUER,
			nonce: "DYTEST-replayed-nonce",
		});
		const again = await json<TokenBody>(refresh(fake, clientId, present(refreshed.refresh_token)));
		expect(decode(present(again.id_token)).claims).not.toHaveProperty("nonce");
		expect(fake.queued().idToken).toBe(0);
	});

	it.each([
		{ change: "no-id-token", grantType: "authorization_code" },
		{ change: "no-id-token", grantType: "refresh_token" },
		{ change: "no-tokens", grantType: "authorization_code" },
		{ change: "no-tokens", grantType: "refresh_token" },
	] as const)(
		"keeps a fault queued past $change on $grantType, for the next ID token served",
		async ({ change, grantType }) => {
			const fake = createSiwcAuthFake();
			const session = await signIn(fake);
			const pending = await callback(fake, reauthorizeUrl(session.clientId));
			fake.enqueueIdToken({ kind: "issuer", grantType });
			fake.enqueueTokenAnswer({ change, grantType });
			const before = fake.issued().idTokens;
			const answer = await json<TokenBody>(
				grantType === "authorization_code"
					? exchange(fake, session.clientId, pending.code)
					: refresh(fake, session.clientId, session.refresh),
			);
			expect(answer).not.toHaveProperty("id_token");
			expect(fake.issued().idTokens).toEqual(before);
			expect(fake.queued()).toMatchObject({ idToken: 1, tokenAnswer: 0 });
			const next = await signIn(fake);
			const served =
				grantType === "authorization_code"
					? next.idToken
					: present((await json<TokenBody>(refresh(fake, next.clientId, next.refresh))).id_token);
			expect(decode(served).claims.iss).toBe("https://issuer.draftyak.example");
			expect(await verifies(fake, served)).toBe(true);
			expect(fake.issued().idTokens.at(-1)).toBe(served);
			expect(fake.queued().idToken).toBe(0);
		},
	);
});

describe("siwc-auth accounts and clients", () => {
	cleanup();

	it("completes later authorizations as another account", async () => {
		const fake = createSiwcAuthFake();
		const first = await signIn(fake);
		fake.useAccount(OTHER);
		const second = await signIn(fake);
		expect(fake.clients()[1]).toMatchObject({ subject: OTHER.subject, email: OTHER.email });
		expect(decode(second.idToken).claims).toMatchObject({ sub: OTHER.subject, email: OTHER.email });
		expect(fake.accessGrant(second.access)).toMatchObject({
			subject: OTHER.subject,
			email: OTHER.email,
		});
		const again = await callback(fake, reauthorizeUrl(first.clientId));
		const body = await json<TokenBody>(exchange(fake, first.clientId, again.code));
		expect(decode(present(body.id_token)).claims.sub).toBe(OTHER.subject);
		expect(fake.clients()[0]?.subject).toBe(SIWC_AUTH_ACCOUNT.subject);
	});

	it("keeps the agent_name_hint each registration sends, which a reauthorization leaves", async () => {
		const fake = createSiwcAuthFake();
		const hints = ["DYTEST desk ~ 1", "DraftYak", "DYTEST-desk-3"];
		const sessions: Session[] = [];
		for (const hint of hints)
			sessions.push(await signIn(fake, authorizeUrl({ agent_name_hint: hint })));
		const { code } = await callback(fake, reauthorizeUrl(present(sessions[0]).clientId));
		expect((await exchange(fake, present(sessions[0]).clientId, code)).status).toBe(200);
		expect(fake.clients().map(({ nameHint }) => nameHint)).toEqual(hints);
	});

	it("treats a removed client as the owner removing DraftYak in ChatGPT's settings", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		const pending = await callback(fake, reauthorizeUrl(session.clientId));
		expect(fake.removeClient(session.clientId)).toBe(true);
		const exchanged = await exchange(fake, session.clientId, pending.code);
		expect(exchanged.status).toBe(401);
		expect(await exchanged.json()).toEqual(live("invalid_client"));
		const refreshed = await refresh(fake, session.clientId, session.refresh);
		expect(refreshed.status).toBe(401);
		expect(await refreshed.json()).toEqual(live("invalid_client"));
		expect(fake.accessGrant(session.access)?.state).toBe("revoked");
		expect((await callback(fake, reauthorizeUrl(session.clientId))).code).toMatch(
			/^DYTEST-auth-code-/,
		);
		expect((await revoke(fake, session.clientId, session.refresh)).status).toBe(200);
		expect(fake.revocations().at(-1)?.revoked).toBe(false);
		const fresh = await signIn(fake);
		expect(fresh.clientId).not.toBe(session.clientId);
		expect((await refresh(fake, fresh.clientId, fresh.refresh)).status).toBe(200);
		expect(fake.clients().map(({ removed }) => removed)).toEqual([true, false]);
	});

	it("scripts invalid_client on the exchange and the refresh, consuming neither", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		const pending = await callback(fake, reauthorizeUrl(session.clientId));
		fake.enqueueTokenError(
			{ error: "invalid_client", grantType: "authorization_code" },
			{ error: "invalid_client", grantType: "refresh_token" },
		);
		const exchanged = await exchange(fake, session.clientId, pending.code);
		expect(exchanged.status).toBe(401);
		expect(await exchanged.json()).toEqual(live("invalid_client"));
		const refreshed = await refresh(fake, session.clientId, session.refresh);
		expect(refreshed.status).toBe(401);
		expect(await refreshed.json()).toEqual(live("invalid_client"));
		expect((await exchange(fake, session.clientId, pending.code)).status).toBe(200);
		expect((await refresh(fake, session.clientId, session.refresh)).status).toBe(200);
	});

	it("names another client of the same host ID on a reauthorization's callback", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		const other = fake.registerClient({ hostId: HOST_ID });
		fake.enqueueCallback(
			{ kind: "name-client", clientId: other },
			{ kind: "name-client", clientId: other },
		);
		const first = await callback(fake, reauthorizeUrl(session.clientId));
		expectNamed(first.location, other);
		expect(await json(exchange(fake, other, first.code))).toEqual(live("invalid_grant"));
		const second = await callback(fake, reauthorizeUrl(session.clientId));
		expectNamed(second.location, other);
		expect((await exchange(fake, session.clientId, second.code)).status).toBe(200);
	});

	it("names a client registered to another host ID on a registration's callback", async () => {
		const fake = createSiwcAuthFake();
		const foreign = fake.registerClient({ hostId: OTHER_HOST_ID });
		fake.enqueueCallback({ kind: "name-client", clientId: foreign });
		const { code, location } = await callback(fake, authorizeUrl());
		expectNamed(location, foreign);
		expect(await json(exchange(fake, foreign, code))).toEqual(live("invalid_grant"));
		const minted = fake.clients().filter((client) => client.clientId !== foreign);
		expect(minted).toMatchObject([{ hostId: HOST_ID, removed: false }]);
	});

	it("leaves client_id out of a reauthorization's callback unless a step names one", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		const plain = await authorizeAt(fake, reauthorizeUrl(session.clientId));
		expect([...plain.searchParams.keys()].sort()).toEqual(["code", "state"]);
		expect(plain.searchParams.get("state")).toBe(STATE);
		fake.enqueueCallback({ kind: "name-client", clientId: session.clientId });
		const same = await callback(fake, reauthorizeUrl(session.clientId));
		expectNamed(same.location, session.clientId);
		expect((await exchange(fake, session.clientId, same.code)).status).toBe(200);
		fake.enqueueCallback({ kind: "name-client", clientId: "DYTEST-never-issued" });
		const never = await callback(fake, reauthorizeUrl(session.clientId));
		expectNamed(never.location, "DYTEST-never-issued");
		const refused = await exchange(fake, "DYTEST-never-issued", never.code);
		expect(refused.status).toBe(401);
		expect(await refused.json()).toEqual(live("invalid_client"));
	});
});

describe("siwc-auth bindings", () => {
	cleanup();

	interface Pending {
		readonly code: string;
		readonly verifier: string;
		readonly uri: string;
		readonly nonce: string;
	}

	// Two pending authorizations of one client, each with its own verifier, redirect_uri and nonce.
	async function pair(fake: SiwcAuthFake, clientId: string): Promise<[Pending, Pending]> {
		const pending = async (name: string, port: number): Promise<Pending> => {
			const verifier = `DYTEST-verifier-${name}-`.padEnd(43, name);
			const uri = `http://127.0.0.1:${port}/auth/callback`;
			const nonce = `DYTEST-nonce-${name}-`.padEnd(43, name);
			const challenge = createHash("sha256").update(verifier).digest("base64url");
			const url = reauthorizeUrl(clientId, { code_challenge: challenge, redirect_uri: uri, nonce });
			return { code: (await callback(fake, url)).code, verifier, uri, nonce };
		};
		return [await pending("a", 1455), await pending("b", 1456)];
	}

	// Two families of one client: a sign-in, then a reauthorization's exchange.
	async function families(fake: SiwcAuthFake) {
		const first = await signIn(fake);
		const { code } = await callback(fake, reauthorizeUrl(first.clientId));
		const body = await json<TokenBody>(exchange(fake, first.clientId, code));
		const second = { access: present(body.access_token), refresh: present(body.refresh_token) };
		return { clientId: first.clientId, first, second };
	}

	it("binds each code to its own authorization's verifier, redirect_uri and nonce", async () => {
		const fake = createSiwcAuthFake();
		const { clientId } = await signIn(fake);
		const send = (code: string, values: Pending) =>
			exchange(fake, clientId, code, { code_verifier: values.verifier, redirect_uri: values.uri });
		// The first code with the second one's verifier, or its redirect_uri, is refused and burns.
		for (const mixed of ["verifier", "uri"] as const) {
			const [a, b] = await pair(fake, clientId);
			const refused = await send(a.code, { ...a, [mixed]: b[mixed] });
			expect(refused.status, mixed).toBe(400);
			expect(await refused.json(), mixed).toEqual(live("invalid_grant"));
			expect(await json(send(a.code, a)), mixed).toEqual(live("invalid_grant"));
			expect((await send(b.code, b)).status, mixed).toBe(200);
		}
		// Each code with its own values gets an ID token with its own nonce, for its client.
		for (const values of await pair(fake, clientId)) {
			const body = await json<TokenBody>(send(values.code, values));
			expect(decode(present(body.id_token)).claims).toMatchObject({
				nonce: values.nonce,
				aud: [clientId],
			});
		}
	});

	it("revokes only the reused token's own family", async () => {
		const fake = createSiwcAuthFake();
		const { clientId, first, second } = await families(fake);
		const rotated = await json<TokenBody>(refresh(fake, clientId, first.refresh));
		expect(await json(refresh(fake, clientId, first.refresh))).toEqual(
			live("refresh_token_reused"),
		);
		expect(fake.refreshGrant(present(rotated.refresh_token))?.state).toBe("revoked");
		expect(fake.accessGrant(present(rotated.access_token))?.state).toBe("revoked");
		expect(fake.accessGrant(second.access)?.state).toBe("active");
		expect(fake.refreshGrant(second.refresh)?.state).toBe("current");
		expect((await refresh(fake, clientId, second.refresh)).status).toBe(200);
	});

	it("revokes only the revoked token's own family", async () => {
		const fake = createSiwcAuthFake();
		const { clientId, first, second } = await families(fake);
		expect((await revoke(fake, clientId, first.refresh)).status).toBe(200);
		expect(fake.revocations().map(({ revoked }) => revoked)).toEqual([true]);
		expect(fake.accessGrant(first.access)?.state).toBe("revoked");
		expect(await json(refresh(fake, clientId, first.refresh))).toEqual(live("invalid_grant"));
		expect(fake.accessGrant(second.access)?.state).toBe("active");
		expect((await refresh(fake, clientId, second.refresh)).status).toBe(200);
	});

	it("names a grant's own client in its ID tokens, after another client is registered", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		const pending = await callback(fake, reauthorizeUrl(session.clientId));
		expect(fake.registerClient({ hostId: HOST_ID })).not.toBe(session.clientId);
		const exchanged = await json<TokenBody>(exchange(fake, session.clientId, pending.code));
		const refreshed = await json<TokenBody>(refresh(fake, session.clientId, session.refresh));
		for (const body of [exchanged, refreshed]) {
			expect(decode(present(body.id_token)).claims.aud).toEqual([session.clientId]);
			expect(fake.accessGrant(present(body.access_token))?.clientId).toBe(session.clientId);
		}
	});

	it("keeps the account a grant was authorized as, after useAccount", async () => {
		const fake = createSiwcAuthFake();
		const { subject, email } = SIWC_AUTH_ACCOUNT;
		const session = await signIn(fake);
		const pending = await callback(fake, reauthorizeUrl(session.clientId));
		const registration = await callback(fake);
		fake.useAccount(OTHER);
		// A code authorized before, and a family signed in before, keep the earlier account.
		const answers = [
			await json<TokenBody>(exchange(fake, session.clientId, pending.code)),
			await json<TokenBody>(exchange(fake, present(registration.clientId), registration.code)),
			await json<TokenBody>(refresh(fake, session.clientId, session.refresh)),
		];
		for (const body of answers) {
			expect(decode(present(body.id_token)).claims).toMatchObject({ sub: subject, email });
			expect(fake.accessGrant(present(body.access_token))).toMatchObject({ subject, email });
			expect(fake.refreshGrant(present(body.refresh_token))?.subject).toBe(subject);
		}
		// An authorization made after useAccount completes as the other account.
		const later = await callback(fake, reauthorizeUrl(session.clientId));
		const body = await json<TokenBody>(exchange(fake, session.clientId, later.code));
		expect(decode(present(body.id_token)).claims).toMatchObject({
			sub: OTHER.subject,
			email: OTHER.email,
		});
	});
});

describe("siwc-auth discovery faults", () => {
	cleanup();
	const documentOf = (fake: SiwcAuthFake) =>
		json<Record<string, unknown>>(fake.fetch(SIWC_AUTH_PATHS.discovery));
	// The clean document, less the field a remove step drops.
	const { revocation_endpoint: _, ...WITHOUT_REVOCATION } = DOCUMENT;

	// Each step changes only its own field: every other field is served as usual.
	it("serves another issuer and a trailing-slash issuer once each", async () => {
		const fake = createSiwcAuthFake();
		fake.enqueueDiscovery(
			{ kind: "issuer", issuer: "https://issuer.draftyak.example" },
			{ kind: "issuer", issuer: "https://auth.openai.com/" },
		);
		const documents: unknown[] = [];
		for (let index = 0; index < 3; index++) documents.push(await documentOf(fake));
		expect(documents).toEqual([
			{ ...DOCUMENT, issuer: "https://issuer.draftyak.example" },
			{ ...DOCUMENT, issuer: "https://auth.openai.com/" },
			DOCUMENT,
		]);
	});

	it("serves an endpoint on another origin or on http, for each endpoint field", async () => {
		const fake = createSiwcAuthFake();
		fake.enqueueDiscovery(
			{ kind: "endpoint", field: "token_endpoint", url: `${ELSEWHERE}/api/accounts/oauth/token` },
			{
				kind: "endpoint",
				field: "token_endpoint",
				url: "http://auth.openai.com/api/accounts/oauth/token",
			},
		);
		expect(await documentOf(fake)).toEqual({
			...DOCUMENT,
			token_endpoint: `${ELSEWHERE}/api/accounts/oauth/token`,
		});
		expect(await documentOf(fake)).toEqual({
			...DOCUMENT,
			token_endpoint: "http://auth.openai.com/api/accounts/oauth/token",
		});
		expect(await documentOf(fake)).toEqual(DOCUMENT);
		for (const field of FIELDS) {
			fake.enqueueDiscovery({ kind: "endpoint", field, url: `${ELSEWHERE}/${field}` });
			const document = await documentOf(fake);
			expect(document).toEqual({ ...DOCUMENT, [field]: `${ELSEWHERE}/${field}` });
		}
	});

	it("leaves the revocation endpoint out, once or for every later document", async () => {
		const fake = createSiwcAuthFake();
		fake.enqueueDiscovery({ kind: "remove", field: "revocation_endpoint" });
		expect(await documentOf(fake)).toEqual(WITHOUT_REVOCATION);
		expect(await documentOf(fake)).toEqual(DOCUMENT);
		fake.enqueueDiscovery({
			kind: "remove",
			field: "revocation_endpoint",
			times: Number.POSITIVE_INFINITY,
		});
		for (let index = 0; index < 3; index++)
			expect(await documentOf(fake)).toEqual(WITHOUT_REVOCATION);
		expect(fake.queued().discovery).toBe(1);
		// The revocation endpoint is the only field a step removes.
		const another = createSiwcAuthFake();
		for (const field of ["issuer", "authorization_endpoint", "token_endpoint", "jwks_uri"])
			expect(() => another.enqueueDiscovery({ kind: "remove", field } as never), field).toThrow(
				TypeError,
			);
		expect(another.queued().discovery).toBe(0);
	});

	it("keeps a discovery step queued past a scripted redirect, for the next document", async () => {
		const fake = createSiwcAuthFake();
		fake.enqueueRedirect({ path: SIWC_AUTH_PATHS.discovery, status: 302 });
		fake.enqueueDiscovery({ kind: "issuer", issuer: "https://issuer.draftyak.example" });
		const moved = await fake.fetch(SIWC_AUTH_PATHS.discovery, { redirect: "manual" });
		expect(moved.status).toBe(302);
		expect(fake.queued()).toMatchObject({ redirect: 0, discovery: 1 });
		expect(await documentOf(fake)).toEqual({
			...DOCUMENT,
			issuer: "https://issuer.draftyak.example",
		});
		expect(fake.queued().discovery).toBe(0);
	});
});

describe("siwc-auth token and revocation faults", () => {
	cleanup();

	it("serves the shared 429, 5xx and dropped answers on the token path", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		fake.faults.add({ kind: "rate-limit", retryAfter: 30, path: TOKEN });
		const limited = await refresh(fake, session.clientId, session.refresh);
		expect(limited.status).toBe(429);
		expect(limited.headers.get("retry-after")).toBe("30");
		fake.faults.add(
			{ kind: "server-error", path: TOKEN },
			{ kind: "server-error", status: 502, path: TOKEN },
		);
		expect((await refresh(fake, session.clientId, session.refresh)).status).toBe(503);
		expect((await refresh(fake, session.clientId, session.refresh)).status).toBe(502);
		fake.faults.add({ kind: "drop", path: TOKEN });
		await expect(refresh(fake, session.clientId, session.refresh)).rejects.toThrow(TypeError);
		expect(fake.refreshGrant(session.refresh)?.state).toBe("current");
		fake.faults.add({ kind: "drop", path: TOKEN, after: true });
		await expect(refresh(fake, session.clientId, session.refresh)).rejects.toThrow(TypeError);
		expect(fake.refreshGrant(session.refresh)?.state).toBe("used");
		expect(fake.issued().refreshTokens).toHaveLength(2);
	});

	it("serves the shared 429, 5xx and dropped answers on the revocation path", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		fake.faults.add({ kind: "rate-limit", retryAfter: 5, path: REVOKE });
		expect((await revoke(fake, session.clientId, session.refresh)).status).toBe(429);
		fake.faults.add({ kind: "server-error", path: REVOKE });
		expect((await revoke(fake, session.clientId, session.refresh)).status).toBe(503);
		fake.faults.add({ kind: "drop", path: REVOKE });
		await expect(revoke(fake, session.clientId, session.refresh)).rejects.toThrow(TypeError);
		expect(fake.refreshGrant(session.refresh)?.state).toBe("current");
		fake.faults.add({ kind: "drop", path: REVOKE, after: true });
		await expect(revoke(fake, session.clientId, session.refresh)).rejects.toThrow(TypeError);
		expect(fake.refreshGrant(session.refresh)?.state).toBe("revoked");
	});

	it("rotates once when two refreshes of one token overlap, and revokes the family", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		fake.faults.add({ kind: "latency", ms: 50, path: TOKEN, times: 2 });
		const answers = await Promise.all([
			refresh(fake, session.clientId, session.refresh),
			refresh(fake, session.clientId, session.refresh),
		]);
		expect(answers.map(({ status }) => status).sort()).toEqual([200, 400]);
		const rotated = await json<TokenBody>(present(answers.find(({ status }) => status === 200)));
		const reused = present(answers.find(({ status }) => status === 400));
		expect(await reused.json()).toEqual(live("refresh_token_reused"));
		expect(fake.refreshGrant(present(rotated.refresh_token))?.state).toBe("revoked");
	});

	const REDIRECT_ROWS = REDIRECT_PATHS.flatMap((path) =>
		([301, 302, 303, 307, 308] as const).map((status) => ({ path, status })),
	);

	it.each(REDIRECT_ROWS)(
		"redirects $path with $status, changing nothing",
		async ({ path, status }) => {
			const fake = createSiwcAuthFake();
			const session = await signIn(fake);
			const pending = await callback(fake, reauthorizeUrl(session.clientId));
			const send = (redirect: RequestRedirect): Promise<Response> => {
				if (path === TOKEN)
					return fake.fetch(path, {
						method: "POST",
						headers: FORM,
						body: refreshForm(session.clientId, session.refresh),
						redirect,
					});
				if (path === REVOKE)
					return fake.fetch(path, {
						method: "POST",
						headers: FORM,
						body: revokeForm(session.clientId, session.refresh),
						redirect,
					});
				return fake.fetch(path, { redirect });
			};
			fake.enqueueRedirect({ path, status }, { path, status }, { path, status });
			// The other steps a request on the path could take wait for one that isn't redirected.
			fake.enqueueTokenAnswer({ change: "no-scope", grantType: "refresh_token" });
			fake.enqueueIdToken({ kind: "nonce", grantType: "refresh_token" });
			fake.enqueueRevocation({ kind: "ok-without-revoking" });
			fake.recorder.takeRequests();
			const manual = await send("manual");
			expect(manual.status).toBe(status);
			expect(manual.headers.get("location")).toBe(`${ELSEWHERE}${path}`);
			expect(manual.headers.has("x-request-id")).toBe(false);
			await expect(send("error")).rejects.toThrow(TypeError);
			expect((await send("follow")).status).toBe(421);
			expect(fake.recorder.takeRequests().map(({ host }) => host)).toEqual([
				SIWC_AUTH_HOST,
				SIWC_AUTH_HOST,
				SIWC_AUTH_HOST,
				"elsewhere.draftyak.example",
			]);
			expect(fake.queued()).toMatchObject({
				redirect: 0,
				tokenAnswer: 1,
				idToken: 1,
				revocation: 1,
			});
			expect(fake.refreshGrant(session.refresh)?.state).toBe("current");
			expect((await exchange(fake, session.clientId, pending.code)).status).toBe(200);
			const refreshed = await json<TokenBody>(refresh(fake, session.clientId, session.refresh));
			expect(refreshed).not.toHaveProperty("scope");
			expect(decode(present(refreshed.id_token)).claims.nonce).toBe("DYTEST-replayed-nonce");
			const rotated = present(refreshed.refresh_token);
			expect((await revoke(fake, session.clientId, rotated)).status).toBe(200);
			expect(fake.refreshGrant(rotated)?.state).toBe("current");
			expect(fake.queued()).toEqual(EMPTY_QUEUES);
		},
	);

	it("honours a redirect's location and times, and only valid requests take it", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		const location = `${ELSEWHERE}/DYTEST-moved`;
		fake.enqueueRedirect({ path: TOKEN, status: 307, location, times: 2 });
		const form = refreshForm(session.clientId, session.refresh);
		expect((await post(fake, TOKEN, form, { "content-type": "text/plain" })).status).toBe(415);
		expect((await post(fake, TOKEN, `${form}&extra=x`)).status).toBe(400);
		expect((await post(fake, `${SIWC_AUTH_ENDPOINTS.token}/`, form)).status).toBe(404);
		expect(fake.queued().redirect).toBe(1);
		for (let index = 0; index < 2; index++) {
			const moved = await fake.fetch(TOKEN, {
				method: "POST",
				headers: FORM,
				body: form,
				redirect: "manual",
			});
			expect(moved.status).toBe(307);
			expect(moved.headers.get("location")).toBe(location);
		}
		expect(fake.queued().redirect).toBe(0);
		expect((await refresh(fake, session.clientId, session.refresh)).status).toBe(200);
	});

	it("keeps every path's redirect queued through refused requests, for the next valid one", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		fake.enqueueRedirect(...REDIRECT_PATHS.map((path) => ({ path, status: 307 as const })));
		const form = refreshForm(session.clientId, session.refresh);
		const revocation = revokeForm(session.clientId, session.refresh);
		const text = { "content-type": "text/plain" };
		const { discovery, jwks } = SIWC_AUTH_PATHS;
		const refused: [string, () => Promise<Response>, number][] = [
			["discovery with a query", () => fake.fetch(`${discovery}?x=1`), 400],
			["discovery with a fragment", () => fake.fetch(`${discovery}#x`), 400],
			["discovery by POST", () => fake.fetch(discovery, { method: "POST" }), 405],
			["the JWKS with a query", () => fake.fetch(`${jwks}?x=1`), 400],
			["the JWKS with a fragment", () => fake.fetch(`${jwks}#x`), 400],
			["a token form as text", () => post(fake, TOKEN, form, text), 415],
			["a token request with a query", () => post(fake, `${TOKEN}?x=1`, form), 400],
			["a token request with a fragment", () => post(fake, `${TOKEN}#x`, form), 400],
			["a token form with an extra field", () => post(fake, TOKEN, `${form}&extra=x`), 400],
			["a token request from an unknown client", () => refresh(fake, UNKNOWN_CLIENT, "x"), 401],
			["a revoke form as text", () => post(fake, REVOKE, revocation, text), 415],
			["a revoke with a query", () => post(fake, `${REVOKE}?x=1`, revocation), 400],
			["a revoke with a fragment", () => post(fake, `${REVOKE}#x`, revocation), 400],
			["a revoke form with an extra field", () => post(fake, REVOKE, `${revocation}&extra=x`), 400],
			[
				"a revoke with another hint",
				() => revoke(fake, session.clientId, session.refresh, { token_type_hint: "access_token" }),
				400,
			],
		];
		for (const [name, send, status] of refused) expect((await send()).status, name).toBe(status);
		expect(fake.queued().redirect).toBe(4);
		const valid = (path: string): Promise<Response> => {
			if (path === TOKEN || path === REVOKE) {
				const body = path === TOKEN ? form : revocation;
				return fake.fetch(path, { method: "POST", headers: FORM, body, redirect: "manual" });
			}
			return fake.fetch(path, { redirect: "manual" });
		};
		for (const path of REDIRECT_PATHS) {
			const moved = await valid(path);
			expect(moved.status, path).toBe(307);
			expect(moved.headers.get("location"), path).toBe(`${ELSEWHERE}${path}`);
		}
		expect(fake.queued().redirect).toBe(0);
		expect(fake.refreshGrant(session.refresh)?.state).toBe("current");
	});

	const INCOMPLETE: {
		change: SiwcAuthTokenChange;
		grantType: "authorization_code" | "refresh_token";
	}[] = [
		{ change: "no-access-token", grantType: "authorization_code" },
		{ change: "no-access-token", grantType: "refresh_token" },
		{ change: "wrong-token-type", grantType: "authorization_code" },
		{ change: "wrong-token-type", grantType: "refresh_token" },
		{ change: "no-expires-in", grantType: "authorization_code" },
		{ change: "no-expires-in", grantType: "refresh_token" },
		{ change: "no-id-token", grantType: "authorization_code" },
		{ change: "no-tokens", grantType: "authorization_code" },
		{ change: "no-tokens", grantType: "refresh_token" },
	];
	const ANSWER_FIELDS = [
		"access_token",
		"earliest_refresh_at",
		"expires_in",
		"id_token",
		"refresh_token",
		"scope",
		"token_type",
	];
	// The seven fields of a token answer, less the one a change drops.
	const without = (dropped?: string): string[] => ANSWER_FIELDS.filter((name) => name !== dropped);
	const DROPS: Partial<Record<SiwcAuthTokenChange, string>> = {
		"no-access-token": "access_token",
		"no-expires-in": "expires_in",
		"no-id-token": "id_token",
	};

	it.each(INCOMPLETE)(
		"serves the incomplete 200 $change on $grantType",
		async ({ change, grantType }) => {
			const fake = createSiwcAuthFake();
			const session = await signIn(fake);
			const pending = await callback(fake, reauthorizeUrl(session.clientId));
			fake.enqueueTokenAnswer({ change, grantType });
			const response =
				grantType === "authorization_code"
					? await exchange(fake, session.clientId, pending.code)
					: await refresh(fake, session.clientId, session.refresh);
			expect(response.status).toBe(200);
			const body = await json<Record<string, unknown>>(response);
			if (change === "no-tokens") expect(body).toEqual({ token_type: "Bearer" });
			else {
				// Every field but the one the change targets is served as usual.
				const kept = ANSWER_FIELDS.filter((name) => name !== DROPS[change]);
				expect(Object.keys(body).sort()).toEqual(kept);
				const type = change === "wrong-token-type" ? "mac" : "Bearer";
				expect(body).toMatchObject({ token_type: type, scope: ALL });
				if (change !== "no-expires-in") expect(body.expires_in).toBe(3_600);
			}
			if (grantType === "authorization_code")
				expect((await exchange(fake, session.clientId, pending.code)).status).toBe(400);
			else expect(fake.refreshGrant(session.refresh)?.state).toBe("used");
		},
	);

	it.each([
		"invalid_grant",
		"invalid_refresh_token",
		"refresh_token_invalidated",
		"refresh_token_reused",
		"token_expired",
		"refresh_token_expired",
	] as const)("scripts a refresh refused with %s", async (error) => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		fake.enqueueTokenError({ error, grantType: "refresh_token" });
		// The scripted refusal takes only its own step; the answer and the fault wait for a success.
		fake.enqueueTokenAnswer({ change: "no-scope", grantType: "refresh_token" });
		fake.enqueueIdToken({ kind: "nonce", grantType: "refresh_token" });
		const refused = await refresh(fake, session.clientId, session.refresh);
		expect(refused.status).toBe(400);
		expect(refused.headers.get("x-request-id")).toMatch(REQUEST_ID);
		expect(await refused.json()).toEqual(live(error));
		expect(fake.queued()).toMatchObject({ tokenError: 0, tokenAnswer: 1, idToken: 1 });
		const served = await json<TokenBody>(refresh(fake, session.clientId, session.refresh));
		expect(served).not.toHaveProperty("scope");
		expect(decode(present(served.id_token)).claims.nonce).toBe("DYTEST-replayed-nonce");
		expect(fake.queued()).toEqual(EMPTY_QUEUES);
	});

	it("expires refresh tokens after 30 days, restarted by each refresh", async () => {
		const day = 86_400_000;
		const clock = manualClock(START);
		const fake = createSiwcAuthFake({ clock });
		const session = await signIn(fake);
		expect(fake.refreshGrant(session.refresh)?.expiresAt).toBe(START + 30 * day);
		clock.advance(10 * day);
		const rotated = present(
			(await json<TokenBody>(refresh(fake, session.clientId, session.refresh))).refresh_token,
		);
		expect(fake.refreshGrant(rotated)?.expiresAt).toBe(START + 40 * day);
		clock.advance(30 * day);
		const expired = await refresh(fake, session.clientId, rotated);
		expect(expired.status).toBe(400);
		expect(await expired.json()).toEqual(live("refresh_token_expired"));
		expect(fake.refreshGrant(rotated)?.state).toBe("expired");
		const other = createSiwcAuthFake({ clock, expiredRefreshError: "token_expired" });
		const later = await signIn(other);
		clock.advance(30 * day);
		expect(await json(refresh(other, later.clientId, later.refresh))).toEqual(
			live("token_expired"),
		);
	});

	it.each(["invalid_grant", "invalid_refresh_token", "refresh_token_invalidated"] as const)(
		"answers a really revoked refresh token with %s",
		async (revokedRefreshError) => {
			const fake = createSiwcAuthFake({ revokedRefreshError });
			const session = await signIn(fake);
			expect((await revoke(fake, session.clientId, session.refresh)).status).toBe(200);
			const refused = await refresh(fake, session.clientId, session.refresh);
			expect(refused.status).toBe(400);
			expect(await refused.json()).toEqual(live(revokedRefreshError));
		},
	);

	it("narrows scopes on a refresh, and the narrowing sticks to the client", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		const another = await json<TokenBody>(
			exchange(
				fake,
				session.clientId,
				(await callback(fake, reauthorizeUrl(session.clientId))).code,
			),
		);
		fake.enqueueTokenAnswer({ change: "narrow-scopes" });
		const narrowed = await json<TokenBody>(refresh(fake, session.clientId, session.refresh));
		expect(Object.keys(narrowed).sort()).toEqual(ANSWER_FIELDS);
		expect(narrowed).toMatchObject({ token_type: "Bearer", expires_in: 3_600, scope: NO_PLAN });
		expect(fake.accessGrant(present(narrowed.access_token))?.scopes).not.toContain(PLAN);
		const next = await json<TokenBody>(
			refresh(fake, session.clientId, present(narrowed.refresh_token)),
		);
		expect(next.scope).toBe(NO_PLAN);
		expect(fake.clients()[0]?.withheld).toEqual([PLAN]);
		const kept = await json<TokenBody>(
			refresh(fake, session.clientId, present(another.refresh_token)),
		);
		expect(kept.scope).toBe(ALL);
		const routine = await callback(fake, reauthorizeUrl(session.clientId));
		expect((await json<TokenBody>(exchange(fake, session.clientId, routine.code))).scope).toBe(
			NO_PLAN,
		);
		fake.enqueueConsent({ kind: "allow" });
		const enabled = await callback(fake, reauthorizeUrl(session.clientId, { prompt: "consent" }));
		expect((await json<TokenBody>(exchange(fake, session.clientId, enabled.code))).scope).toBe(ALL);
		for (const change of ["narrow-scopes", "no-refresh-token"] as const)
			expect(() => fake.enqueueTokenAnswer({ change, grantType: "authorization_code" })).toThrow(
				TypeError,
			);
	});

	it("keeps the presented token on no-refresh-token, and the grant on no-scope", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		fake.enqueueTokenAnswer({ change: "no-refresh-token" });
		const kept = await json<TokenBody>(refresh(fake, session.clientId, session.refresh));
		// Each answer drops its one field and serves every other as usual.
		expect(Object.keys(kept).sort()).toEqual(without("refresh_token"));
		expect(kept).toMatchObject({ token_type: "Bearer", expires_in: 3_600, scope: ALL });
		expect(fake.refreshGrant(session.refresh)?.state).toBe("current");
		const next = await json<TokenBody>(refresh(fake, session.clientId, session.refresh));
		fake.enqueueTokenAnswer({ change: "no-scope" });
		const unscoped = await json<TokenBody>(
			refresh(fake, session.clientId, present(next.refresh_token)),
		);
		expect(Object.keys(unscoped).sort()).toEqual(without("scope"));
		expect(unscoped).toMatchObject({ token_type: "Bearer", expires_in: 3_600 });
		expect(fake.accessGrant(present(unscoped.access_token))?.scopes).toEqual(SIWC_AUTH_SCOPES);
	});

	const OWN_GRANT: { readonly name: string; readonly step: SiwcAuthTokenAnswer }[] = [
		{
			name: "no-scope for a code exchange",
			step: { change: "no-scope", grantType: "authorization_code" },
		},
		{ name: "no-scope for a refresh", step: { change: "no-scope", grantType: "refresh_token" } },
		{ name: "no-refresh-token with no grantType", step: { change: "no-refresh-token" } },
		{ name: "narrow-scopes with no grantType", step: { change: "narrow-scopes" } },
	];

	it.each(OWN_GRANT)("applies the token answer $name only to its own grant", async ({ step }) => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		const pending = await callback(fake, reauthorizeUrl(session.clientId));
		fake.enqueueTokenAnswer(step);
		const exchanged = () => json<TokenBody>(exchange(fake, session.clientId, pending.code));
		const refreshed = () => json<TokenBody>(refresh(fake, session.clientId, session.refresh));
		const [other, own] =
			step.grantType === "authorization_code" ? [refreshed, exchanged] : [exchanged, refreshed];
		expect(await other()).toMatchObject({ scope: ALL, refresh_token: expect.any(String) });
		expect(fake.queued().tokenAnswer).toBe(1);
		const changed = await own();
		expect(fake.queued().tokenAnswer).toBe(0);
		const dropped: Partial<Record<SiwcAuthTokenChange, string>> = {
			"no-scope": "scope",
			"no-refresh-token": "refresh_token",
		};
		expect(Object.keys(changed).sort()).toEqual(without(dropped[step.change]));
		if (step.change === "narrow-scopes") expect(changed.scope).toBe(NO_PLAN);
	});

	it("keeps a token answer queued through refused grants, for the next success", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		const pending = await callback(fake, reauthorizeUrl(session.clientId));
		fake.enqueueTokenAnswer({ change: "no-scope" });
		const wrong = "DYTEST-wrong-".padEnd(43, "w");
		for (const send of [
			() => exchange(fake, session.clientId, "DYTEST-unknown-code"),
			() => exchange(fake, session.clientId, pending.code, { code_verifier: wrong }),
			() => exchange(fake, session.clientId, pending.code),
			() => refresh(fake, session.clientId, session.access),
			() => refresh(fake, session.clientId, "DYTEST-unknown-token"),
		]) {
			const answer = await send();
			expect(answer.status).toBe(400);
			expect(await answer.json()).toEqual(live("invalid_grant"));
		}
		expect(fake.queued().tokenAnswer).toBe(1);
		const served = await json<TokenBody>(refresh(fake, session.clientId, session.refresh));
		expect(served).not.toHaveProperty("scope");
		expect(served.access_token).toEqual(expect.any(String));
		expect(fake.queued().tokenAnswer).toBe(0);
	});

	it("answers a revoke with 200 without revoking, once", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		fake.enqueueRevocation({ kind: "ok-without-revoking" });
		const answer = await revoke(fake, session.clientId, session.refresh);
		expect(answer.status).toBe(200);
		expect(await answer.text()).toBe("");
		const rotated = present(
			(await json<TokenBody>(refresh(fake, session.clientId, session.refresh))).refresh_token,
		);
		expect((await revoke(fake, session.clientId, rotated)).status).toBe(200);
		expect(fake.revocations().map(({ revoked }) => revoked)).toEqual([false, true]);
		expect(await json(refresh(fake, session.clientId, rotated))).toEqual(live("invalid_grant"));
	});

	it("ends the refresh token but not the access token on a refresh-only revoke, once", async () => {
		const clock = manualClock(START);
		const fake = createSiwcAuthFake({ clock });
		const session = await signIn(fake);
		fake.enqueueRevocation({ kind: "refresh-only" });
		const answer = await revoke(fake, session.clientId, session.refresh);
		expect(answer.status).toBe(200);
		expect(await answer.text()).toBe("");
		expect(fake.queued().revocation).toBe(0);
		expect(fake.refreshGrant(session.refresh)?.state).toBe("revoked");
		expect(await json(refresh(fake, session.clientId, session.refresh))).toEqual(
			live("invalid_grant"),
		);
		expect(fake.accessGrant(session.access)?.state).toBe("active");
		// The refresh token is already revoked, so revoking it again ends nothing more.
		expect((await revoke(fake, session.clientId, session.refresh)).status).toBe(200);
		expect(fake.accessGrant(session.access)?.state).toBe("active");
		const other = await signIn(fake);
		expect((await revoke(fake, other.clientId, other.refresh)).status).toBe(200);
		expect(fake.accessGrant(other.access)?.state).toBe("revoked");
		expect(fake.revocations().map(({ revoked }) => revoked)).toEqual([true, false, true]);
		clock.advance(3_600_000);
		expect(fake.accessGrant(session.access)?.state).toBe("expired");
	});

	it("keeps a refresh-only step queued through revokes that end nothing, for the next that ends a family", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		const other = await signIn(fake);
		const ended = await signIn(fake);
		expect((await revoke(fake, ended.clientId, ended.refresh)).status).toBe(200);
		fake.enqueueRevocation({ kind: "refresh-only" });
		for (const [clientId, token] of [
			[session.clientId, "DYTEST-unknown-token"],
			[session.clientId, session.access],
			[other.clientId, session.refresh],
			[ended.clientId, ended.refresh],
		] as const) {
			const answer = await revoke(fake, clientId, token);
			expect(answer.status).toBe(200);
			expect(await answer.text()).toBe("");
		}
		expect(fake.queued().revocation).toBe(1);
		expect(fake.revocations().filter(({ revoked }) => revoked)).toHaveLength(1);
		expect((await revoke(fake, session.clientId, session.refresh)).status).toBe(200);
		expect(fake.queued().revocation).toBe(0);
		expect(fake.refreshGrant(session.refresh)?.state).toBe("revoked");
		expect(fake.accessGrant(session.access)?.state).toBe("active");
		// ok-without-revoking scripts the answer, so a revoke that ends nothing takes it too.
		fake.enqueueRevocation({ kind: "ok-without-revoking" });
		expect((await revoke(fake, other.clientId, "DYTEST-unknown-token")).status).toBe(200);
		expect(fake.queued().revocation).toBe(0);
		expect((await revoke(fake, other.clientId, other.refresh)).status).toBe(200);
		expect(fake.accessGrant(other.access)?.state).toBe("revoked");
	});

	it("serves earliest_refresh_at in Unix seconds on every token answer", async () => {
		const clock = manualClock(START);
		const fake = createSiwcAuthFake({ clock });
		const session = await signIn(fake);
		expect(session.body.earliest_refresh_at).toBe(START / 1_000 + 3_240);
		clock.advance(1_500);
		const refreshed = await json<TokenBody>(refresh(fake, session.clientId, session.refresh));
		const later = Math.floor((START + 1_500) / 1_000) + 3_240;
		expect(refreshed.earliest_refresh_at).toBe(later);
		// @ts-expect-error No option leaves the field out.
		const other = createSiwcAuthFake({ clock, earliestRefreshAt: "absent" });
		expect((await signIn(other)).body.earliest_refresh_at).toBe(later);
	});
});

describe("siwc-auth controls", () => {
	cleanup();

	it("checks options when the fake is created", () => {
		for (const [key, max] of [
			["accessTtlSeconds", 31_536_000],
			["refreshTtlSeconds", 31_536_000],
			["codeTtlMs", 86_400_000],
		] as const) {
			for (const value of [1, max])
				expect(() => createSiwcAuthFake({ [key]: value })).not.toThrow();
			for (const value of [0, -1, 1.5, max + 1, Number.NaN, Number.POSITIVE_INFINITY])
				expect(() => createSiwcAuthFake({ [key]: value })).toThrow(RangeError);
		}
		expect(() => createSiwcAuthFake({ account: { subject: "x".repeat(255) } })).not.toThrow();
		for (const account of [
			{ subject: "" },
			{ subject: "x".repeat(256) },
			{ subject: "DYTEST-user", email: "dytest@AUTH.draftyak.example" },
			{ subject: "DYTEST-user", email: "dytest@example" },
		])
			expect(() => createSiwcAuthFake({ account })).toThrow(TypeError);
		for (const option of [
			{ revokedRefreshError: "token_expired" },
			{ expiredRefreshError: "invalid_grant" },
		])
			expect(() => createSiwcAuthFake(option as never)).toThrow(TypeError);
		const delegate = createRecorder();
		expect(() =>
			createSiwcAuthFake({
				recorder: {
					record: (request) => delegate.record(request),
					takeRequests: () => delegate.takeRequests(),
				},
			}),
		).toThrow(TypeError);
		const traps = proxyTraps();
		expect(() => createSiwcAuthFake(new Proxy({}, traps))).toThrow(TypeError);
		expect(() =>
			createSiwcAuthFake({ account: new Proxy({ subject: "DYTEST-user" }, traps) }),
		).toThrow(TypeError);
		for (const spy of Object.values(traps)) expect(spy).not.toHaveBeenCalled();
		let reads = 0;
		const options = {
			get codeTtlMs() {
				reads += 1;
				return reads === 1 ? 1_000 : -1;
			},
		};
		expect(() => createSiwcAuthFake(options)).not.toThrow();
		expect(reads).toBe(1);
	});

	it("checks each batch whole before adding any of it", () => {
		const fake = createSiwcAuthFake();
		const jwks = SIWC_AUTH_PATHS.jwks;
		const batches: (() => void)[] = [
			() => fake.enqueueConsent({ kind: "allow" }, { kind: "maybe" } as never),
			() =>
				fake.enqueueCallback(
					{ kind: "name-client", clientId: "DYTEST-a" },
					{ kind: "name-client", clientId: "" },
				),
			() => fake.enqueueIdToken({ kind: "expired" }, { kind: "issuer", iss: "" }),
			() =>
				fake.enqueueDiscovery({ kind: "remove", field: "revocation_endpoint" }, {
					kind: "remove",
					field: "userinfo_endpoint",
				} as never),
			() => fake.enqueueRedirect({ path: jwks, status: 302 }, { path: jwks, status: 304 } as never),
			() =>
				fake.enqueueRedirect(
					{ path: jwks, status: 302 },
					{ path: SIWC_AUTH_PATHS.authorization, status: 302 },
				),
			() => fake.enqueueTokenError({ error: "invalid_grant" }, { error: "server_error" } as never),
			() => fake.enqueueTokenAnswer({ change: "no-scope" }, { change: "no-body" } as never),
			() => fake.enqueueRevocation({ kind: "ok-without-revoking" }, { kind: "fail" } as never),
		];
		for (const batch of batches) expect(batch).toThrow(TypeError);
		expect(() =>
			fake.enqueueDiscovery(
				{ kind: "remove", field: "revocation_endpoint" },
				{ kind: "remove", field: "revocation_endpoint", times: 0 },
			),
		).toThrow(RangeError);
		expect(fake.queued()).toEqual(EMPTY_QUEUES);
	});

	it("reads each step field once and stores the value it read", async () => {
		const fake = createSiwcAuthFake();
		let kindReads = 0;
		fake.enqueueConsent({
			get kind(): "decline" {
				kindReads += 1;
				return (kindReads === 1 ? "decline" : "allow") as "decline";
			},
		});
		expect(kindReads).toBe(1);
		expect((await authorizeAt(fake, authorizeUrl())).searchParams.get("error")).toBe(
			"access_denied",
		);
		let scopeReads = 0;
		fake.enqueueConsent({
			kind: "withhold",
			get scopes() {
				scopeReads += 1;
				return scopeReads === 1 ? [PLAN] : ["openid"];
			},
		});
		expect((await signIn(fake)).body.scope).toBe(NO_PLAN);
		expect(scopeReads).toBe(1);
	});

	it("refuses a control run while another control reads its arguments", () => {
		const fake = createSiwcAuthFake();
		let caught: unknown;
		fake.enqueueConsent({
			get kind(): "allow" {
				try {
					fake.enqueueConsent({ kind: "decline" });
				} catch (error) {
					caught = error;
				}
				return "allow";
			},
		});
		expect(caught).toBeInstanceOf(TypeError);
		expect(fake.queued().consent).toBe(1);
		const step: SiwcAuthTokenError = {
			get error(): "invalid_grant" {
				fake.registerClient({ hostId: HOST_ID });
				return "invalid_grant";
			},
		};
		expect(() => fake.enqueueTokenError(step)).toThrow(TypeError);
		expect(fake.queued().tokenError).toBe(0);
		expect(fake.clients()).toEqual([]);
	});

	it("holds 256 steps in each queue", () => {
		const fake = createSiwcAuthFake();
		const many = <T>(step: T): T[] => Array.from({ length: 256 }, () => step);
		const jwks = SIWC_AUTH_PATHS.jwks;
		const fills: [() => void, () => void][] = [
			[
				() => fake.enqueueConsent(...many<SiwcAuthConsent>({ kind: "allow" })),
				() => fake.enqueueConsent({ kind: "allow" }),
			],
			[
				() => fake.enqueueCallback(...many({ kind: "name-client" as const, clientId: "DYTEST-c" })),
				() => fake.enqueueCallback({ kind: "name-client", clientId: "DYTEST-c" }),
			],
			[
				() => fake.enqueueIdToken(...many({ kind: "expired" as const })),
				() => fake.enqueueIdToken({ kind: "expired" }),
			],
			[
				() =>
					fake.enqueueDiscovery(
						...many({ kind: "remove" as const, field: "revocation_endpoint" as const }),
					),
				() => fake.enqueueDiscovery({ kind: "remove", field: "revocation_endpoint" }),
			],
			[
				() => fake.enqueueRedirect(...many({ path: jwks, status: 302 as const })),
				() => fake.enqueueRedirect({ path: jwks, status: 302 }),
			],
			[
				() => fake.enqueueTokenError(...many({ error: "invalid_grant" as const })),
				() => fake.enqueueTokenError({ error: "invalid_grant" }),
			],
			[
				() => fake.enqueueTokenAnswer(...many({ change: "no-scope" as const })),
				() => fake.enqueueTokenAnswer({ change: "no-scope" }),
			],
			[
				() => fake.enqueueRevocation(...many({ kind: "ok-without-revoking" as const })),
				() => fake.enqueueRevocation({ kind: "ok-without-revoking" }),
			],
		];
		for (const [fill, one] of fills) {
			fill();
			expect(one).toThrow(RangeError);
		}
		expect(fake.queued()).toEqual(
			Object.fromEntries(Object.keys(EMPTY_QUEUES).map((name) => [name, 256])),
		);
		const batch = createSiwcAuthFake();
		batch.enqueueConsent(...Array.from({ length: 255 }, () => ({ kind: "allow" as const })));
		expect(() => batch.enqueueConsent({ kind: "allow" }, { kind: "decline" })).toThrow(RangeError);
		expect(batch.queued().consent).toBe(255);
	});

	interface ArrayRow {
		readonly name: string;
		readonly valid: readonly string[];
		readonly run: (fake: SiwcAuthFake, clientId: string, value: unknown) => unknown;
		readonly count: (fake: SiwcAuthFake) => number;
	}
	const ARRAY_ROWS: ArrayRow[] = [
		{
			name: "a withhold step's scopes",
			valid: [PLAN],
			run: (fake, _clientId, value) =>
				fake.enqueueConsent(
					{ kind: "allow" },
					{ kind: "withhold", scopes: value as readonly string[] },
				),
			count: (fake) => fake.queued().consent,
		},
		{
			name: "an audience fault's aud",
			valid: ["DYTEST-audience"],
			run: (fake, _clientId, value) =>
				fake.enqueueIdToken(
					{ kind: "expired" },
					{ kind: "audience", aud: value as readonly string[] },
				),
			count: (fake) => fake.queued().idToken,
		},
		{
			name: "registerClient's withheld",
			valid: [PLAN],
			run: (fake, _clientId, value) =>
				fake.registerClient({ hostId: HOST_ID, withheld: value as readonly string[] }),
			count: (fake) => fake.clients().length,
		},
		{
			name: "issueTokens' scopes",
			valid: ["openid"],
			run: (fake, clientId, value) => fake.issueTokens(clientId, value as readonly string[]),
			count: (fake) => fake.issued().accessTokens.length,
		},
	];

	it.each(ARRAY_ROWS)(
		"refuses hostile arrays for $name without calling them",
		({ valid, run, count }) => {
			for (const { name, value, spies } of hostileArrays(valid)) {
				const fake = createSiwcAuthFake();
				const clientId = fake.registerClient({ hostId: OTHER_HOST_ID });
				const before = count(fake);
				expect(() => run(fake, clientId, value), name).toThrow(TypeError);
				expect(count(fake), name).toBe(before);
				for (const spy of spies) expect(spy, name).not.toHaveBeenCalled();
			}
		},
	);

	it("copies plain caller arrays, so later changes change nothing", async () => {
		const fake = createSiwcAuthFake();
		const withheld = [PLAN];
		fake.enqueueConsent({ kind: "withhold", scopes: withheld });
		withheld.push("offline_access");
		const aud = ["DYTEST-audience"];
		fake.enqueueIdToken({ kind: "audience", aud });
		aud[0] = "DYTEST-changed";
		const session = await signIn(fake);
		expect(session.body.scope).toBe(NO_PLAN);
		expect(decode(session.idToken).claims.aud).toEqual(["DYTEST-audience"]);
		const kept = [PLAN];
		const clientId = fake.registerClient({ hostId: OTHER_HOST_ID, withheld: kept });
		kept.push("resource.invoke");
		expect(fake.clients().find((client) => client.clientId === clientId)?.withheld).toEqual([PLAN]);
		const scopes = ["openid"];
		const tokens = fake.issueTokens(clientId, scopes);
		scopes.push("profile");
		expect(tokens.scopes).toEqual(["openid"]);
		expect(tokens).not.toHaveProperty("refreshToken");
		expect(fake.accessGrant(tokens.accessToken)?.scopes).toEqual(["openid"]);
	});

	it("refuses Proxy steps and accounts before any trap runs", () => {
		const fake = createSiwcAuthFake();
		const traps = proxyTraps();
		const proxied = <T extends object>(value: T): T => new Proxy(value, traps);
		const account = proxied({ subject: "DYTEST-user" });
		const calls: (() => unknown)[] = [
			() => fake.enqueueConsent(proxied({ kind: "allow" } as const)),
			() => fake.enqueueCallback(proxied({ kind: "name-client", clientId: "DYTEST-c" } as const)),
			() => fake.enqueueIdToken(proxied({ kind: "expired" } as const)),
			() =>
				fake.enqueueDiscovery(proxied({ kind: "remove", field: "revocation_endpoint" } as const)),
			() => fake.enqueueRedirect(proxied({ path: SIWC_AUTH_PATHS.jwks, status: 302 } as const)),
			() => fake.enqueueTokenError(proxied({ error: "invalid_grant" } as const)),
			() => fake.enqueueTokenAnswer(proxied({ change: "no-scope" } as const)),
			() => fake.enqueueRevocation(proxied({ kind: "ok-without-revoking" } as const)),
			() => fake.useAccount(account),
			() => fake.registerClient(proxied({ hostId: HOST_ID })),
			() => fake.registerClient({ hostId: HOST_ID, account }),
		];
		for (const call of calls) expect(call).toThrow(TypeError);
		for (const spy of Object.values(traps)) expect(spy).not.toHaveBeenCalled();
		expect(fake.queued()).toEqual(EMPTY_QUEUES);
		expect(fake.clients()).toEqual([]);
	});

	it("checks registerClient, removeClient and issueTokens", async () => {
		const fake = createSiwcAuthFake();
		for (const registration of [
			{ hostId: "urn:uuid:not-a-uuid" },
			{ hostId: HOST_ID, account: { subject: "" } },
			{ hostId: HOST_ID, withheld: ["openid"] },
			{ hostId: HOST_ID, nameHint: "" },
			{ hostId: HOST_ID, nameHint: "x".repeat(257) },
		])
			expect(() => fake.registerClient(registration)).toThrow(TypeError);
		expect(fake.clients()).toEqual([]);
		const clientId = fake.registerClient({
			hostId: HOST_ID,
			account: OTHER,
			nameHint: "DYTEST hint",
		});
		expect(fake.clients()).toEqual([
			{
				clientId,
				hostId: HOST_ID,
				nameHint: "DYTEST hint",
				subject: OTHER.subject,
				email: OTHER.email,
				withheld: [],
				removed: false,
			},
		]);
		expect(fake.removeClient(UNKNOWN_CLIENT)).toBe(false);
		fake.enqueueIdToken({ kind: "nonce" });
		const tokens = fake.issueTokens(clientId);
		expect(tokens.scopes).toEqual(SIWC_AUTH_SCOPES);
		expect(fake.refreshGrant(present(tokens.refreshToken))?.state).toBe("current");
		expect(fake.issued().idTokens).toEqual([]);
		expect(fake.queued().idToken).toBe(1);
		expect(decode((await signIn(fake)).idToken).claims.nonce).toBe("DYTEST-replayed-nonce");
		expect(fake.removeClient(clientId)).toBe(true);
		expect(fake.removeClient(clientId)).toBe(false);
		expect(fake.refreshGrant(present(tokens.refreshToken))?.state).toBe("revoked");
		const before = fake.issued().accessTokens.length;
		expect(() => fake.issueTokens(clientId)).toThrow(TypeError);
		expect(() => fake.issueTokens(UNKNOWN_CLIENT)).toThrow(TypeError);
		expect(fake.issued().accessTokens).toHaveLength(before);
	});
});

describe("siwc-auth hostile requests", () => {
	const open = listeners();
	afterEach(open.closeAll);
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	interface OddRow {
		readonly name: string;
		readonly status: number;
		readonly error?: string;
		readonly send: (fake: SiwcAuthFake, session: Session) => Promise<Response>;
	}
	const ODD_ROWS: OddRow[] = [
		...["__proto__", "constructor", "Client_ID"].flatMap((name): OddRow[] => [
			{
				name: `${name}=x in the authorize query`,
				status: 400,
				error: "invalid_request",
				send: (fake, session) =>
					fake.fetch(`${reauthorizeUrl(session.clientId)}&${name}=x`, { redirect: "manual" }),
			},
			{
				name: `${name}=x in the token form`,
				status: 400,
				error: "invalid_request",
				send: (fake, session) =>
					post(fake, TOKEN, `${refreshForm(session.clientId, session.refresh)}&${name}=x`),
			},
			{
				name: `${name}=x in the revoke form`,
				status: 400,
				error: "invalid_request",
				send: (fake, session) =>
					post(fake, REVOKE, `${revokeForm(session.clientId, session.refresh)}&${name}=x`),
			},
		]),
		...(
			[
				["code_challenge_method", "s256"],
				["response_type", "CODE"],
				["prompt", "CONSENT"],
			] as const
		).map(
			([field, value]): OddRow => ({
				name: `${field}=${value}`,
				status: 400,
				error: "invalid_request",
				send: (fake, session) =>
					fake.fetch(reauthorizeUrl(session.clientId, { [field]: value }), { redirect: "manual" }),
			}),
		),
		{
			name: "grant_type=AUTHORIZATION_CODE",
			status: 400,
			error: "unsupported_grant_type",
			send: (fake, session) =>
				post(
					fake,
					TOKEN,
					exchangeForm(session.clientId, "DYTEST-code", { grant_type: "AUTHORIZATION_CODE" }),
				),
		},
		{
			name: "token_type_hint=REFRESH_TOKEN",
			status: 400,
			error: "invalid_request",
			send: (fake, session) =>
				revoke(fake, session.clientId, session.refresh, { token_type_hint: "REFRESH_TOKEN" }),
		},
		{
			name: "client_id=__proto__ at authorize",
			status: 400,
			error: "invalid_request",
			send: (fake) => fake.fetch(reauthorizeUrl("__proto__"), { redirect: "manual" }),
		},
		{
			name: "client_id=__proto__ at the token endpoint",
			status: 401,
			error: "invalid_client",
			send: (fake, session) => refresh(fake, "__proto__", session.refresh),
		},
		{
			name: "code=__proto__",
			status: 400,
			error: "invalid_grant",
			send: (fake, session) => exchange(fake, session.clientId, "__proto__"),
		},
		{
			name: "refresh_token=constructor",
			status: 400,
			error: "invalid_grant",
			send: (fake, session) => refresh(fake, session.clientId, "constructor"),
		},
		{
			name: "token=__proto__ at revocation",
			status: 200,
			send: (fake, session) => revoke(fake, session.clientId, "__proto__"),
		},
	];

	it.each(ODD_ROWS)("refuses $name and changes nothing", async ({ status, error, send }) => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		const pending = await callback(fake, reauthorizeUrl(session.clientId));
		fake.enqueueConsent({ kind: "decline" });
		fake.enqueueRedirect({ path: SIWC_AUTH_PATHS.jwks, status: 302 });
		const queued = fake.queued();
		const response = await send(fake, session);
		expect(response.status).toBe(status);
		if (error === undefined) expect(await response.text()).toBe("");
		else expect(await response.json()).toEqual(live(error));
		expect(fake.queued()).toEqual(queued);
		expect(fake.refreshGrant(session.refresh)?.state).toBe("current");
		expect(fake.revocations().filter(({ revoked }) => revoked)).toEqual([]);
		expect((await exchange(fake, session.clientId, pending.code)).status).toBe(200);
	});

	it("answers raw route aliases with 404, records route and takes nothing", async () => {
		const fake = createSiwcAuthFake();
		const server = open.keep(await fake.listen());
		const session = await signIn(fake);
		fake.enqueueRedirect(...REDIRECT_PATHS.map((path) => ({ path, status: 302 as const })));
		fake.enqueueConsent({ kind: "decline" });
		fake.enqueueTokenError({ error: "invalid_grant" });
		const query = queryOf(authorizeUrl());
		const aliases = (path: string): string[] => {
			const [, first = "", ...rest] = path.split("/");
			const last = path.slice(path.lastIndexOf("/") + 1);
			return [
				`${path}/`,
				`/${first}//${rest.join("/")}`,
				`${path.slice(0, -last.length)}%${last.charCodeAt(0).toString(16).toUpperCase()}${last.slice(1)}`,
				`/x/..${path}`,
				`/${first.toUpperCase()}/${rest.join("/")}`,
			];
		};
		const loopback = [
			...aliases(SIWC_AUTH_PATHS.discovery),
			...aliases(SIWC_AUTH_PATHS.jwks),
			...aliases(SIWC_AUTH_PATHS.authorization).map((alias) => `${alias}?${query}`),
		];
		for (const target of loopback)
			expect(await rawGet(server, target, SIWC_AUTH_HOST), target).toBe(404);
		for (const [path, form] of [
			[TOKEN, refreshForm(session.clientId, session.refresh)],
			[REVOKE, revokeForm(session.clientId, session.refresh)],
		] as const)
			for (const alias of aliases(path))
				expect((await post(fake, `https://${SIWC_AUTH_HOST}${alias}`, form)).status, alias).toBe(
					404,
				);
		expect(fake.problems()).toEqual(Array.from({ length: 25 }, () => "route"));
		expect(fake.queued()).toMatchObject({ redirect: 4, consent: 1, tokenError: 1 });
		for (const path of [SIWC_AUTH_PATHS.discovery, SIWC_AUTH_PATHS.jwks])
			expect((await fake.fetch(path, { redirect: "manual" })).status).toBe(302);
		const denied = await authorizeAt(fake, authorizeUrl());
		expect(denied.searchParams.get("error")).toBe("access_denied");
		const moved = await fake.fetch(TOKEN, {
			method: "POST",
			headers: FORM,
			body: refreshForm(session.clientId, session.refresh),
			redirect: "manual",
		});
		expect(moved.status).toBe(302);
		expect(await json(refresh(fake, session.clientId, session.refresh))).toEqual(
			live("invalid_grant"),
		);
		expect(fake.refreshGrant(session.refresh)?.state).toBe("current");
		expect(fake.queued()).toMatchObject({ redirect: 1, consent: 0, tokenError: 0 });
	});

	interface LimitRow {
		readonly name: string;
		readonly overrides: Fields;
		readonly reauthorize?: boolean;
		readonly passes: boolean;
	}
	const LIMIT_ROWS: LimitRow[] = [
		...(["state", "nonce"] as const).flatMap((field) =>
			[
				[22, true],
				[512, true],
				[21, false],
				[513, false],
			].map(
				([length, passes]): LimitRow => ({
					name: `a ${length}-character ${field}`,
					overrides: { [field]: "v".repeat(Number(length)) },
					passes: Boolean(passes),
				}),
			),
		),
		{
			name: "a 256-character agent_name_hint",
			overrides: { agent_name_hint: "D".repeat(256) },
			passes: true,
		},
		{
			name: "a 257-character agent_name_hint",
			overrides: { agent_name_hint: "D".repeat(257) },
			passes: false,
		},
		{
			name: "a 254-character login_hint",
			overrides: { login_hint: "l".repeat(254) },
			reauthorize: true,
			passes: true,
		},
		{
			name: "a 255-character login_hint",
			overrides: { login_hint: "l".repeat(255) },
			reauthorize: true,
			passes: false,
		},
		...(
			[
				["1", true],
				["65535", true],
				["0", false],
				["65536", false],
				["01", false],
			] as const
		).map(
			([port, passes]): LimitRow => ({
				name: `callback port ${port}`,
				overrides: { redirect_uri: `http://127.0.0.1:${port}/auth/callback` },
				passes,
			}),
		),
	];

	it.each(LIMIT_ROWS)("bounds authorization values exactly: $name", async (row) => {
		const fake = createSiwcAuthFake();
		const clientId = fake.registerClient({ hostId: HOST_ID });
		const url = row.reauthorize
			? reauthorizeUrl(clientId, row.overrides)
			: authorizeUrl(row.overrides);
		const response = await fake.fetch(url, { redirect: "manual" });
		if (row.passes) {
			expect(response.status).toBe(302);
			const location = new URL(present(response.headers.get("location")));
			expect(location.searchParams.get("code")).toMatch(/^DYTEST-auth-code-/);
			const uri = row.overrides.redirect_uri;
			if (uri !== undefined) expect(`${location.origin}${location.pathname}`).toBe(uri);
			expect(fake.problems()).toEqual([]);
			const hint = row.reauthorize ? "DraftYak" : (row.overrides.agent_name_hint ?? "DraftYak");
			expect(fake.clients().at(-1)?.nameHint).toBe(hint);
		} else {
			expect(response.status).toBe(400);
			expect(fake.problems()).toHaveLength(1);
			expect(fake.issued().codes).toEqual([]);
		}
	});

	it("bounds the verifier at 43 and 128 unreserved characters", async () => {
		const fake = createSiwcAuthFake();
		const off = (character: string): string => `${"DYTEST-".padEnd(42, "~")}${character}`;
		// Each challenge is its own verifier's, so only the verifier's form can refuse it.
		const rows: [string, string, number][] = [
			["43 characters", "DYTEST-._".padEnd(43, "~"), 200],
			["128 characters", "DYTEST-._".padEnd(128, "~"), 200],
			["42 characters", "DYTEST-".padEnd(42, "~"), 400],
			["129 characters", "DYTEST-".padEnd(129, "~"), 400],
			["a plus sign", off("+"), 400],
			["a slash", off("/"), 400],
			["an equals sign", off("="), 400],
			["a percent sign", off("%"), 400],
		];
		for (const [name, verifier, status] of rows) {
			const challenge = Buffer.from(
				await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
			).toString("base64url");
			const { code, clientId } = await callback(fake, authorizeUrl({ code_challenge: challenge }));
			const answer = await exchange(fake, present(clientId), code, { code_verifier: verifier });
			expect(answer.status, name).toBe(status);
			if (status === 400) expect(await answer.json(), name).toEqual(live("invalid_grant"));
		}
		// An out-of-range verifier burns the code: the right verifier then gets invalid_grant too.
		for (const length of [42, 129]) {
			const { code, clientId } = await callback(fake);
			const verifier = VERIFIER.padEnd(length, "v").slice(0, length);
			const refused = await exchange(fake, present(clientId), code, { code_verifier: verifier });
			expect(await refused.json()).toEqual(live("invalid_grant"));
			expect(await json(exchange(fake, present(clientId), code))).toEqual(live("invalid_grant"));
		}
	});

	it("bounds the authorization query at 16,384 UTF-8 bytes and 32 names", async () => {
		const fake = createSiwcAuthFake();
		const padded = (pad: number): string =>
			encode({ ...REGISTRATION, ext_agent_host_id: `did:key:z${"z".repeat(pad)}` });
		const room = 16_384 - Buffer.byteLength(padded(0));
		expect(Buffer.byteLength(padded(room))).toBe(16_384);
		const authorization = SIWC_AUTH_PATHS.authorization;
		expect(
			(await fake.fetch(`${authorization}?${padded(room)}`, { redirect: "manual" })).status,
		).toBe(302);
		expect(
			(await fake.fetch(`${authorization}?${padded(room + 1)}`, { redirect: "manual" })).status,
		).toBe(400);
		const prefix = `${encode({ ...REGISTRATION, state: undefined })}&state=`;
		const left = 16_384 - Buffer.byteLength(prefix);
		const exact = `${prefix}${"é".repeat(Math.floor(left / 2))}${"x".repeat(left % 2)}`;
		expect(Buffer.byteLength(exact)).toBe(16_384);
		expect(exact.length).toBeLessThan(16_384);
		expect((await fake.fetch(`${authorization}?${exact}`, { redirect: "manual" })).status).toBe(
			400,
		);
		expect((await fake.fetch(`${authorization}?${exact}x`, { redirect: "manual" })).status).toBe(
			400,
		);
		const names = new URLSearchParams(queryOf(authorizeUrl()));
		while (names.size < 32) names.append(`dytest${names.size}`, "x");
		expect((await fake.fetch(`${authorization}?${names}`, { redirect: "manual" })).status).toBe(
			400,
		);
		names.append("dytest-extra", "x");
		expect((await fake.fetch(`${authorization}?${names}`, { redirect: "manual" })).status).toBe(
			400,
		);
		expect(fake.problems()).toEqual([
			"authorize: query",
			"authorize: state",
			"authorize: query",
			"authorize: parameter",
			"authorize: query",
		]);
	});

	it("bounds token forms at 32 fields without burning the code", async () => {
		const fake = createSiwcAuthFake();
		const { code, clientId } = await callback(fake);
		const fields = new URLSearchParams(exchangeForm(present(clientId), code));
		while (fields.size < 32) fields.append(`dytest${fields.size}`, "x");
		expect((await post(fake, TOKEN, fields.toString())).status).toBe(400);
		fields.append("dytest-extra", "x");
		expect((await post(fake, TOKEN, fields.toString())).status).toBe(400);
		expect(fake.problems()).toEqual(["token: form", "token: body"]);
		expect((await exchange(fake, present(clientId), code)).status).toBe(200);
	});

	it("bounds control values exactly", () => {
		const fake = createSiwcAuthFake();
		fake.enqueueCallback({ kind: "name-client", clientId: "c".repeat(200) });
		expect(() =>
			fake.enqueueCallback(
				{ kind: "name-client", clientId: "c".repeat(200) },
				{ kind: "name-client", clientId: "c".repeat(201) },
			),
		).toThrow(TypeError);
		expect(fake.queued().callback).toBe(1);
		const url = `${ELSEWHERE}/`.padEnd(2_048, "u");
		fake.enqueueDiscovery(
			{ kind: "endpoint", field: "jwks_uri", url },
			{ kind: "issuer", issuer: "i".repeat(2_048) },
		);
		expect(() =>
			fake.enqueueDiscovery(
				{ kind: "issuer", issuer: "i".repeat(2_048) },
				{ kind: "endpoint", field: "jwks_uri", url: `${url}u` },
			),
		).toThrow(TypeError);
		expect(fake.queued().discovery).toBe(2);
	});

	it("applies every lifetime at its exact instant on the clock", async () => {
		const clock = manualClock(START);
		const fake = createSiwcAuthFake({
			clock,
			codeTtlMs: 1_000,
			accessTtlSeconds: 10,
			refreshTtlSeconds: 20,
		});
		const early = await callback(fake);
		const clientId = present(early.clientId);
		clock.advance(999);
		const body = await json<TokenBody>(exchange(fake, clientId, early.code));
		const late = await callback(fake, reauthorizeUrl(clientId));
		clock.advance(1_000);
		expect(await json(exchange(fake, clientId, late.code))).toEqual(live("invalid_grant"));
		const issuedAt = START + 999;
		clock.set(issuedAt + 9_999);
		expect(fake.accessGrant(present(body.access_token))?.state).toBe("active");
		clock.advance(1);
		expect(fake.accessGrant(present(body.access_token))?.state).toBe("expired");
		clock.set(issuedAt + 19_999);
		const rotated = await json<TokenBody>(refresh(fake, clientId, present(body.refresh_token)));
		const second = Math.floor((issuedAt + 19_999) / 1_000);
		expect(decode(present(rotated.id_token)).claims).toMatchObject({
			iat: second,
			exp: second + 3_600,
		});
		expect(rotated.earliest_refresh_at).toBe(second);
		clock.set(issuedAt + 19_999 + 20_000);
		expect(await json(refresh(fake, clientId, present(rotated.refresh_token)))).toEqual(
			live("refresh_token_expired"),
		);
	});

	it("exchanges a code once when two exchanges arrive together", async () => {
		const fake = createSiwcAuthFake();
		const { code, clientId } = await callback(fake);
		const answers = await Promise.all([
			exchange(fake, present(clientId), code),
			exchange(fake, present(clientId), code),
		]);
		expect(answers.map(({ status }) => status).sort()).toEqual([200, 400]);
		expect(await present(answers.find(({ status }) => status === 400)).json()).toEqual(
			live("invalid_grant"),
		);
		const issued = fake.issued();
		expect([
			issued.accessTokens.length,
			issued.refreshTokens.length,
			issued.idTokens.length,
		]).toEqual([1, 1, 1]);
		// The second exchange is a replay, so the first one's tokens end with it.
		const winner = await json<TokenBody>(present(answers.find(({ status }) => status === 200)));
		expect(fake.accessGrant(present(winner.access_token))?.state).toBe("revoked");
		expect(fake.refreshGrant(present(winner.refresh_token))?.state).toBe("revoked");
	});

	it.each(["abort", "source-error", "malformed-utf8", "too-large"] as const)(
		"consumes nothing on failed intake: %s",
		async (kind) => {
			const fake = createSiwcAuthFake();
			const session = await signIn(fake);
			const pending = await callback(fake, reauthorizeUrl(session.clientId));
			fake.enqueueTokenAnswer({ change: "no-scope", grantType: "refresh_token" });
			fake.recorder.takeRequests();
			const queued = fake.queued();
			const logged = fake.tokenRequests().length;
			if (kind === "abort" || kind === "source-error") {
				const controller = new AbortController();
				const reason = new Error(`DYTEST-${kind}`);
				let reading!: () => void;
				const started = new Promise<void>((resolve) => {
					reading = resolve;
				});
				const body = new ReadableStream<Uint8Array>({
					pull(stream) {
						reading();
						if (kind === "source-error") stream.error(reason);
						else return new Promise<void>(() => {});
					},
				});
				const response = fake.fetch(TOKEN, {
					method: "POST",
					headers: FORM,
					body,
					signal: controller.signal,
					duplex: "half",
				} as RequestInit);
				await started;
				if (kind === "abort") controller.abort(reason);
				await expect(response).rejects.toThrow(reason.message);
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(fake.recorder.takeRequests()).toEqual([]);
				expect(fake.tokenRequests()).toHaveLength(logged);
			} else if (kind === "malformed-utf8") {
				expect((await post(fake, TOKEN, new Uint8Array([0x78, 0x3d, 0xff]))).status).toBe(400);
				expect(fake.tokenRequests().at(-1)).toEqual({ status: 400, error: "invalid_request" });
				expect(fake.problems()).toEqual(["token: body"]);
			} else {
				const form = `${refreshForm(session.clientId, session.refresh)}&x=${"x".repeat(16_385)}`;
				const response = await post(fake, TOKEN, form);
				expect(response.status).toBe(413);
				expect(await response.json()).toEqual({ error: "request_body_too_large" });
				expect(fake.recorder.takeRequests()).toMatchObject([{ refused: "request_body_too_large" }]);
				expect(fake.tokenRequests()).toHaveLength(logged);
			}
			expect(fake.queued()).toEqual(queued);
			expect(fake.refreshGrant(session.refresh)?.state).toBe("current");
			expect((await exchange(fake, session.clientId, pending.code)).status).toBe(200);
		},
	);

	it("takes no step for a refused request or another host's", async () => {
		const fake = createSiwcAuthFake();
		const registered = fake.registerClient({ hostId: OTHER_HOST_ID });
		const session = await signIn(fake);
		const removed = await signIn(fake);
		fake.removeClient(removed.clientId);
		fake.enqueueConsent({ kind: "decline" });
		fake.enqueueCallback({ kind: "name-client", clientId: registered });
		fake.enqueueIdToken({ kind: "nonce" });
		fake.enqueueDiscovery({ kind: "issuer", issuer: "https://issuer.draftyak.example" });
		fake.enqueueRedirect({ path: SIWC_AUTH_PATHS.jwks, status: 302 });
		fake.enqueueTokenError({ error: "invalid_grant", grantType: "refresh_token" });
		fake.enqueueTokenAnswer({ change: "no-scope", grantType: "authorization_code" });
		fake.enqueueRevocation({ kind: "ok-without-revoking" });
		const queued = fake.queued();
		expect(queued).toEqual(Object.fromEntries(Object.keys(EMPTY_QUEUES).map((name) => [name, 1])));
		const resource = { resource: "https://api.openai.com/v2" };
		const hint = { token_type_hint: "access_token" };
		// The token requests are refresh grants, so the queued token error would match each.
		const refusals: [Promise<Response>, number][] = [
			[fake.fetch(`${SIWC_AUTH_PATHS.discovery}?x=1`), 400],
			[fake.fetch(`${SIWC_AUTH_PATHS.jwks}?x=1`), 400],
			[fake.fetch(authorizeUrl({ state: undefined }), { redirect: "manual" }), 400],
			[
				post(fake, TOKEN, refreshForm(session.clientId, session.refresh), {
					"content-type": "text/plain",
				}),
				415,
			],
			[refresh(fake, UNKNOWN_CLIENT, session.refresh), 401],
			[refresh(fake, removed.clientId, removed.refresh), 401],
			[refresh(fake, session.clientId, session.refresh, resource), 400],
			[post(fake, REVOKE, `${revokeForm(session.clientId, session.refresh)}&extra=x`), 400],
			[revoke(fake, session.clientId, session.refresh, hint), 400],
		];
		const answers = await Promise.all(refusals.map(([answer]) => answer));
		expect(answers.map(({ status }) => status)).toEqual(refusals.map(([, status]) => status));
		for (const path of [...REDIRECT_PATHS, SIWC_AUTH_PATHS.authorization])
			expect((await fake.fetch(`https://other.draftyak.example${path}`)).status).toBe(421);
		expect(fake.queued()).toEqual(queued);
		const document = await json(fake.fetch(SIWC_AUTH_PATHS.discovery));
		expect(document).toEqual({ ...DOCUMENT, issuer: "https://issuer.draftyak.example" });
		expect((await fake.fetch(SIWC_AUTH_PATHS.jwks, { redirect: "manual" })).status).toBe(302);
		const denied = await authorizeAt(fake, authorizeUrl());
		expect(denied.searchParams.get("error")).toBe("access_denied");
		const named = await callback(fake, reauthorizeUrl(session.clientId));
		expectNamed(named.location, registered);
		const exchanged = await json<TokenBody>(exchange(fake, session.clientId, named.code));
		expect(exchanged).not.toHaveProperty("scope");
		expect(decode(present(exchanged.id_token)).claims.nonce).toBe("DYTEST-replayed-nonce");
		expect(await json(refresh(fake, session.clientId, session.refresh))).toEqual(
			live("invalid_grant"),
		);
		expect((await revoke(fake, session.clientId, session.refresh)).status).toBe(200);
		expect(fake.refreshGrant(session.refresh)?.state).toBe("current");
		expect(fake.queued()).toEqual(EMPTY_QUEUES);
	});
});

describe("siwc-auth limits", () => {
	cleanup();

	it("holds 256 clients", async () => {
		const fake = createSiwcAuthFake();
		const first = fake.registerClient({ hostId: HOST_ID });
		for (let index = 1; index < 256; index++) fake.registerClient({ hostId: HOST_ID });
		expect(() => fake.registerClient({ hostId: HOST_ID })).toThrow(RangeError);
		fake.enqueueConsent({ kind: "allow" });
		fake.enqueueCallback({ kind: "name-client", clientId: first });
		const response = await fake.fetch(authorizeUrl(), { redirect: "manual" });
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual(live("temporarily_unavailable"));
		expect(response.headers.has("x-request-id")).toBe(false);
		expect(fake.problems()).toEqual(["budget"]);
		expect(fake.queued()).toMatchObject({ consent: 1, callback: 1 });
		expect(fake.issued().codes).toEqual([]);
		expect(fake.authorizations()).toEqual([]);
		expectNamed(
			(await callback(fake, reauthorizeUrl(first, { prompt: "consent" }))).location,
			first,
		);
		expect(fake.queued()).toMatchObject({ consent: 0, callback: 0 });
		fake.enqueueConsent({ kind: "decline" });
		const denied = await authorizeAt(fake, authorizeUrl());
		expect(denied.searchParams.get("error")).toBe("access_denied");
		expect(fake.clients()).toHaveLength(256);
	});

	it("holds 4,096 tokens, and still refuses a grant by its own rules once they run out", async () => {
		const fake = createSiwcAuthFake();
		const clientId = fake.registerClient({ hostId: HOST_ID });
		const spent = fake.issueTokens(clientId);
		const rotated = await json<TokenBody>(refresh(fake, clientId, present(spent.refreshToken)));
		const ended = fake.issueTokens(clientId);
		expect((await revoke(fake, clientId, present(ended.refreshToken))).status).toBe(200);
		const current = fake.issueTokens(clientId);
		const pending = await callback(fake, reauthorizeUrl(clientId));
		for (let index = 4; index < 2_048; index++) fake.issueTokens(clientId);
		expect(() => fake.issueTokens(clientId)).toThrow(RangeError);
		expect(() => fake.issueTokens(clientId, ["openid"])).toThrow(RangeError);
		fake.enqueueTokenAnswer({ change: "no-scope" });
		fake.enqueueIdToken({ kind: "nonce" }, { kind: "nonce", grantType: "refresh_token" });
		// A grant that would mint gets the 503, and nothing burns, rotates or takes a step.
		for (const send of [
			() => exchange(fake, clientId, pending.code),
			() => refresh(fake, clientId, present(current.refreshToken)),
		]) {
			const answer = await send();
			expect(answer.status).toBe(503);
			expect(answer.headers.get("x-request-id")).toMatch(REQUEST_ID);
			expect(await answer.json()).toEqual(live("temporarily_unavailable"));
		}
		expect(fake.refreshGrant(present(current.refreshToken))?.state).toBe("current");
		expect(fake.tokenRequests().map(({ status }) => status)).toEqual([200]);
		expect(fake.queued()).toMatchObject({ tokenAnswer: 1, idToken: 2 });
		// A grant that would mint nothing keeps its own answer, and its burn or revoke.
		const wrong = "DYTEST-wrong-".padEnd(43, "w");
		const refused: [string, () => Promise<Response>, string][] = [
			[
				"a wrong verifier",
				() => exchange(fake, clientId, pending.code, { code_verifier: wrong }),
				"invalid_grant",
			],
			["the burned code", () => exchange(fake, clientId, pending.code), "invalid_grant"],
			["an unknown code", () => exchange(fake, clientId, "DYTEST-unknown-code"), "invalid_grant"],
			[
				"a reused refresh token",
				() => refresh(fake, clientId, present(spent.refreshToken)),
				"refresh_token_reused",
			],
			[
				"a revoked family's refresh token",
				() => refresh(fake, clientId, present(ended.refreshToken)),
				"invalid_grant",
			],
			["an access token", () => refresh(fake, clientId, spent.accessToken), "invalid_grant"],
		];
		for (const [name, send, error] of refused) {
			const answer = await send();
			expect(answer.status, name).toBe(400);
			expect(await answer.json(), name).toEqual(live(error));
		}
		// The 503 burned nothing, so the wrong verifier is what refuses the code.
		expect(fake.problems()).toEqual([
			"budget",
			"budget",
			"token: code_verifier",
			"token: code",
			"token: code",
			"token: refresh_token",
			"token: refresh_token",
			"token: refresh_token",
		]);
		expect(fake.refreshGrant(present(rotated.refresh_token))?.state).toBe("revoked");
		expect(fake.accessGrant(present(rotated.access_token))?.state).toBe("revoked");
		expect(fake.refreshGrant(present(current.refreshToken))?.state).toBe("current");
		expect(fake.issued().accessTokens).toHaveLength(2_048);
		expect(fake.issued().idTokens).toHaveLength(1);
		expect(fake.queued()).toMatchObject({ tokenAnswer: 1, idToken: 2 });
	});

	it("holds 4,096 authorizations", async () => {
		const fake = createSiwcAuthFake();
		const clientId = fake.registerClient({ hostId: HOST_ID });
		const url = reauthorizeUrl(clientId);
		for (let index = 0; index < 4_096; index++) {
			const response = await fake.fetch(url, { redirect: "manual" });
			if (response.status !== 302)
				throw new Error(`DYTEST authorization ${index}: ${response.status}`);
			fake.recorder.takeRequests();
		}
		fake.enqueueCallback({ kind: "name-client", clientId });
		const response = await fake.fetch(url, { redirect: "manual" });
		expect(response.status).toBe(503);
		expect(response.headers.has("x-request-id")).toBe(false);
		expect(fake.queued().callback).toBe(1);
		expect(fake.problems()).toEqual(["budget"]);
		expect(fake.authorizations()).toHaveLength(4_096);
		expect(fake.issued().codes).toHaveLength(4_096);
	});

	it("holds 4,096 token requests", async () => {
		const fake = createSiwcAuthFake();
		const clientId = fake.registerClient({ hostId: HOST_ID });
		const { code } = await callback(fake, reauthorizeUrl(clientId));
		for (let round = 0; round < 16; round++) {
			fake.enqueueTokenError(
				...Array.from({ length: 256 }, () => ({ error: "invalid_grant" as const })),
			);
			for (let index = 0; index < 256; index++) {
				const response = await exchange(fake, clientId, "DYTEST-no-code");
				if (response.status !== 400) throw new Error(`DYTEST token request: ${response.status}`);
				fake.recorder.takeRequests();
			}
		}
		expect(fake.tokenRequests()).toHaveLength(4_096);
		fake.enqueueTokenError({ error: "invalid_grant" });
		const response = await exchange(fake, clientId, code);
		expect(response.status).toBe(503);
		expect(response.headers.get("x-request-id")).toMatch(REQUEST_ID);
		expect(fake.tokenRequests()).toHaveLength(4_096);
		expect(fake.queued().tokenError).toBe(1);
		expect(fake.issued()).toMatchObject({ accessTokens: [], idTokens: [] });
	});

	it("holds 4,096 revocations", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		for (let index = 0; index < 4_096; index++) {
			const response = await revoke(fake, session.clientId, "DYTEST-unknown-token");
			if (response.status !== 200) throw new Error(`DYTEST revocation: ${response.status}`);
			fake.recorder.takeRequests();
		}
		fake.enqueueRevocation({ kind: "ok-without-revoking" });
		const response = await revoke(fake, session.clientId, session.refresh);
		expect(response.status).toBe(503);
		expect(response.headers.get("x-request-id")).toMatch(REQUEST_ID);
		expect(fake.revocations()).toHaveLength(4_096);
		expect(fake.queued().revocation).toBe(1);
		expect((await refresh(fake, session.clientId, session.refresh)).status).toBe(200);
	});

	it("holds 4,096 problems, and a refusal past them still burns or revokes", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		const body = await json<TokenBody>(refresh(fake, session.clientId, session.refresh));
		const rotated = present(body.refresh_token);
		const pending = await callback(fake, reauthorizeUrl(session.clientId));
		for (let index = 0; index < 4_096; index++) {
			const response = await fake.fetch("/DYTEST-unknown");
			if (response.status !== 404) throw new Error(`DYTEST unknown path: ${response.status}`);
			fake.recorder.takeRequests();
		}
		expect(fake.problems()).toHaveLength(4_096);
		const unknown = await fake.fetch("/DYTEST-unknown");
		expect(unknown.status).toBe(503);
		expect(await unknown.json()).toEqual(live("temporarily_unavailable"));
		const refused = await fake.fetch(authorizeUrl({ state: undefined }), { redirect: "manual" });
		expect(refused.status).toBe(503);
		// The answer is a 503, but a wrong verifier still burns its code, and a reuse still revokes.
		const wrong = "DYTEST-wrong-".padEnd(43, "w");
		const statuses = [
			(await exchange(fake, session.clientId, pending.code, { code_verifier: wrong })).status,
			(await exchange(fake, session.clientId, pending.code)).status,
			(await refresh(fake, session.clientId, session.refresh)).status,
		];
		expect(statuses).toEqual([503, 503, 503]);
		expect(fake.refreshGrant(rotated)?.state).toBe("revoked");
		expect(fake.accessGrant(present(body.access_token))?.state).toBe("revoked");
		expect((await refresh(fake, session.clientId, rotated)).status).toBe(503);
		expect(fake.issued().accessTokens).toHaveLength(2);
		expect(fake.problems()).toHaveLength(4_096);
		expect(fake.authorizations()).toHaveLength(2);
		expect(fake.tokenRequests()).toHaveLength(2);
	});
});

describe("siwc-auth package rules", () => {
	const open = listeners();
	afterEach(open.closeAll);
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("returns frozen copies that later changes don't reach", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		await revoke(fake, session.clientId, "DYTEST-unknown-token");
		await fake.fetch("/DYTEST-unknown");
		const snapshots: unknown[] = [
			fake.clients(),
			fake.authorizations(),
			fake.tokenRequests(),
			fake.revocations(),
			fake.problems(),
			fake.issued(),
			fake.queued(),
			fake.accessGrant(session.access),
			fake.refreshGrant(session.refresh),
			fake.clients()[0],
			fake.clients()[0]?.withheld,
			fake.authorizations()[0],
			fake.tokenRequests()[0],
			fake.revocations()[0],
			fake.issued().codes,
			fake.accessGrant(session.access)?.scopes,
		];
		for (const snapshot of snapshots) expect(Object.isFrozen(present(snapshot))).toBe(true);
		const issued = fake.issued();
		expect(() => (issued.codes as string[]).push("DYTEST-code")).toThrow(TypeError);
		expect(() => (fake.problems() as string[]).push("DYTEST-problem")).toThrow(TypeError);
		await refresh(fake, session.clientId, session.refresh);
		expect(issued.accessTokens).toHaveLength(1);
		expect(fake.issued().accessTokens).toHaveLength(2);
	});

	it("issues visible ASCII values, well-formed client ids and synthetic accounts", async () => {
		const fake = createSiwcAuthFake();
		const session = await signIn(fake);
		await refresh(fake, session.clientId, session.refresh);
		fake.useAccount(OTHER);
		await signIn(fake);
		const { codes, accessTokens, refreshTokens, idTokens } = fake.issued();
		for (const value of [...codes, ...accessTokens, ...refreshTokens, ...idTokens])
			expect(value).toMatch(/^[!-~]{1,8192}$/);
		for (const client of fake.clients()) {
			expect(client.clientId).toMatch(/^[A-Za-z0-9_.-]{1,200}$/);
			expect(client.clientId).not.toBe(SIWC_AUTH_REGISTRATION_CLIENT);
			expect(client.subject).toMatch(/^DYTEST-/);
			expect(client.email).toMatch(/^dytest-.*\.example$/);
		}
	});

	it("serves token request ids that share no 8-character run with a code, token or client id", async () => {
		const fake = createSiwcAuthFake({ clock: manualClock(START) });
		const { code, clientId: named } = await callback(fake);
		const clientId = present(named);
		const answers: Response[] = [];
		const send = async (sent: Promise<Response>): Promise<TokenBody> => {
			const answer = await sent;
			answers.push(answer);
			return json<TokenBody>(answer);
		};
		const spent = present((await send(exchange(fake, clientId, code))).refresh_token);
		await send(refresh(fake, clientId, spent));
		await send(refresh(fake, clientId, spent));
		await send(exchange(fake, clientId, code));
		expect(answers.map(({ status }) => status)).toEqual([200, 200, 400, 400]);
		const { codes, accessTokens, refreshTokens, idTokens } = fake.issued();
		const values = [...codes, ...accessTokens, ...refreshTokens, ...idTokens, clientId];
		expect(values).toHaveLength(8);
		const ids = answers.map((answer) => present(answer.headers.get("x-request-id")));
		expect(new Set(ids).size).toBe(ids.length);
		for (const id of ids) {
			expect(id).toMatch(REQUEST_ID);
			for (const value of values) expect(sharedRun(id, value), `${id} in ${value}`).toBeLessThan(8);
		}
	});

	it("serves a sign-in, a refresh and a revoke over loopback, issuer unchanged", async () => {
		const fake = createSiwcAuthFake();
		const server = open.keep(await fake.listen());
		const at = (path: string): string => `${server.origin}${path}`;
		const document = await json<{ issuer: string }>(fetch(at(SIWC_AUTH_PATHS.discovery)));
		expect(document.issuer).toBe(SIWC_AUTH_ISSUER);
		const authorized = await fetch(at(authorizeUrl()), { redirect: "manual" });
		expect(authorized.status).toBe(302);
		const location = new URL(present(authorized.headers.get("location")));
		const clientId = present(location.searchParams.get("client_id"));
		const code = present(location.searchParams.get("code"));
		const send = (path: string, body: string) =>
			fetch(at(path), { method: "POST", headers: FORM, body });
		const exchanged = await send(TOKEN, exchangeForm(clientId, code));
		expect(exchanged.status).toBe(200);
		const tokens = await json<TokenBody>(exchanged);
		const refreshed = await send(TOKEN, refreshForm(clientId, present(tokens.refresh_token)));
		expect(refreshed.status).toBe(200);
		const rotated = present((await json<TokenBody>(refreshed)).refresh_token);
		expect((await send(REVOKE, revokeForm(clientId, rotated))).status).toBe(200);
		expect(fake.revocations().at(-1)?.revoked).toBe(true);
	});

	it("answers its own host only, and records header values only on request", async () => {
		const fake = createSiwcAuthFake({ recorder: createRecorder({ headerValues: ["x-dytest"] }) });
		const other = await fake.fetch(`https://other.draftyak.example${SIWC_AUTH_PATHS.discovery}`);
		expect(other.status).toBe(421);
		await fake.fetch(SIWC_AUTH_PATHS.discovery, {
			headers: { "x-dytest": "DYTEST-probe", authorization: "Bearer DYTEST-hidden" },
		});
		await fake.fetch(SIWC_AUTH_PATHS.jwks);
		const records = fake.recorder.takeRequests();
		expect(records.map(({ host, path }) => [host, path])).toEqual([
			["other.draftyak.example", SIWC_AUTH_PATHS.discovery],
			[SIWC_AUTH_HOST, SIWC_AUTH_PATHS.discovery],
			[SIWC_AUTH_HOST, SIWC_AUTH_PATHS.jwks],
		]);
		expect(records[1]?.headers).toEqual({ "x-dytest": "DYTEST-probe" });
		expect(records[1]?.headerNames).toContain("authorization");
	});

	it("dates every answer from the clock, scripted faults included", async () => {
		const fake = createSiwcAuthFake({ clock: manualClock(START) });
		const session = await signIn(fake);
		fake.faults.add(
			{ kind: "rate-limit", retryAfter: 1, path: TOKEN },
			{ kind: "server-error", path: REVOKE },
		);
		fake.enqueueRedirect({ path: SIWC_AUTH_PATHS.jwks, status: 302 });
		const answers = [
			await fake.fetch(SIWC_AUTH_PATHS.discovery),
			await fake.fetch(SIWC_AUTH_PATHS.jwks, { redirect: "manual" }),
			await fake.fetch(SIWC_AUTH_PATHS.jwks),
			await fake.fetch(authorizeUrl(), { redirect: "manual" }),
			await fake.fetch(authorizeUrl({ state: undefined }), { redirect: "manual" }),
			await refresh(fake, session.clientId, session.refresh),
			await refresh(fake, session.clientId, session.refresh),
			await revoke(fake, session.clientId, session.refresh),
			await revoke(fake, session.clientId, session.refresh),
			await fake.fetch("/DYTEST-unknown"),
			await fake.fetch(TOKEN),
			await fake.fetch(`https://other.draftyak.example${TOKEN}`),
			await post(fake, TOKEN, "x".repeat(16_385)),
		];
		expect(answers.map(({ status }) => status)).toEqual([
			200, 302, 200, 302, 400, 429, 200, 503, 200, 404, 405, 421, 413,
		]);
		for (const answer of answers)
			expect(answer.headers.get("date")).toBe(new Date(START).toUTCString());
	});

	it("keeps createFake's own object, so resolveFakeTransport resolves it", async () => {
		const fake = createSiwcAuthFake();
		const transport = present(resolveFakeTransport(fake));
		expect(transport.host).toBe(SIWC_AUTH_HOST);
		expect((await transport.fetch(SIWC_AUTH_PATHS.discovery)).status).toBe(200);
		expect(resolveFakeTransport({ ...fake })).toBeUndefined();
	});

	it("makes no outbound request in a whole flow", async () => {
		const tripwire = vi.fn(() => {
			throw new Error("DYTEST egress");
		});
		vi.stubGlobal("fetch", tripwire);
		const fake = createSiwcAuthFake();
		expect((await fake.fetch(SIWC_AUTH_PATHS.discovery)).status).toBe(200);
		expect((await fake.fetch(SIWC_AUTH_PATHS.jwks)).status).toBe(200);
		const session = await signIn(fake);
		expect(await verifies(fake, session.idToken)).toBe(true);
		const rotated = present(
			(await json<TokenBody>(refresh(fake, session.clientId, session.refresh))).refresh_token,
		);
		expect((await revoke(fake, session.clientId, rotated)).status).toBe(200);
		fake.enqueueRedirect({ path: SIWC_AUTH_PATHS.discovery, status: 302 });
		expect((await fake.fetch(SIWC_AUTH_PATHS.discovery)).status).toBe(421);
		expect(tripwire).not.toHaveBeenCalled();
	});

	it("left nothing of itself in the ordinary fakes package", async () => {
		const root: Record<string, unknown> = await import("@draftyak/fakes");
		expect(root).not.toHaveProperty("createSiwcAuthFake");
		expect(Object.keys(root).filter((name) => name.startsWith("SIWC_AUTH_"))).toEqual([]);
		const moved = "@draftyak/fakes/siwc-auth";
		await expect(import(/* @vite-ignore */ moved)).rejects.toThrow();
	});

	it("is named by no file of the ordinary fakes package", () => {
		const root = join(import.meta.dirname, "..", "..", "fakes");
		const reserved = /siwc|dynamic-agent|dynamic_agent/;
		const files: string[] = [];
		const named: string[] = [];
		const walk = (folder: string): void => {
			for (const entry of readdirSync(folder, { withFileTypes: true })) {
				const path = join(folder, entry.name);
				if (reserved.test(relative(root, path))) {
					named.push(relative(root, path));
					continue;
				}
				if (entry.isDirectory()) {
					if (!["node_modules", "dist"].includes(entry.name) && !entry.name.startsWith("."))
						walk(path);
				} else if (/\.(?:ts|mts|mjs|js|json)$/.test(entry.name)) files.push(path);
			}
		};
		walk(root);
		expect(named).toEqual([]);
		expect(files.length).toBeGreaterThan(20);
		const naming = files
			.filter((file) => readFileSync(file, "utf8").includes("siwc-auth"))
			.map((file) => relative(root, file));
		expect(naming).toEqual([]);
	});
});
