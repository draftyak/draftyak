import { createHash, randomBytes } from "node:crypto";
import { type AccountMode, EmailAddress } from "@draftyak/protocol/entities/common";
import {
	checkAuthorizationCode,
	checkGoogleAuthorizationUrl,
	checkOAuthClientId,
	checkOAuthClientSecret,
	checkOAuthState,
	type GmailFlowClient,
	GOOGLE_AUTHORIZATION_ORIGIN,
	GOOGLE_AUTHORIZATION_PATH,
} from "@draftyak/protocol/oauth-relay";
import { toBase64Url } from "@draftyak/protocol/scalars";
import { fields } from "../../../jobs/values.ts";

export type { AccountMode, GmailFlowClient };

const SCOPE_PREFIX = "https://www.googleapis.com/auth/";
const EMAIL_SCOPE = `${SCOPE_PREFIX}userinfo.email`;
const MAX_SCOPE_BYTES = 4096;
const MAX_CALLBACK_BYTES = 4096;
const MAX_CALLBACK_FIELDS = 16;
const MAX_ACCESS_TOKEN = 2048;
const MAX_REFRESH_TOKEN = 512;
const MAX_TOKEN_SECONDS = 31_536_000;

interface ModeScopes {
	readonly gmail: string;
	readonly companions: readonly string[];
}
const gmail = (...names: string[]): string[] => names.map((name) => `${SCOPE_PREFIX}gmail.${name}`);
const MODES: Readonly<Record<AccountMode, ModeScopes>> = Object.freeze({
	full: Object.freeze({
		gmail: `${SCOPE_PREFIX}gmail.modify`,
		companions: Object.freeze(gmail("readonly", "metadata", "labels", "compose", "send", "insert")),
	}),
	read_only: Object.freeze({
		gmail: `${SCOPE_PREFIX}gmail.readonly`,
		companions: Object.freeze(gmail("metadata")),
	}),
});

export function isAccountMode(value: unknown): value is AccountMode {
	return value === "full" || value === "read_only";
}

/** What the hub asks Google for in this mode. */
export function requestedScopes(mode: AccountMode): readonly string[] {
	return Object.freeze(["openid", "email", MODES[mode].gmail]);
}

/** Every scope the mode needs, and nothing outside the closed set the mode allows. */
export function scopesAllowed(mode: AccountMode, granted: unknown): boolean {
	if (
		typeof granted !== "string" ||
		granted.length > MAX_SCOPE_BYTES ||
		!/^[!-~]+(?: [!-~]+)*$/.test(granted)
	)
		return false;
	const rule = MODES[mode];
	const names = new Set(granted.split(" ").map((name) => (name === "email" ? EMAIL_SCOPE : name)));
	const required = ["openid", EMAIL_SCOPE, rule.gmail];
	return (
		required.every((name) => names.has(name)) &&
		[...names].every((name) => required.includes(name) || rule.companions.includes(name))
	);
}

/** One flow's state and PKCE pair: 32 random bytes each, as unpadded base64url. */
export interface FlowProof {
	readonly state: string;
	readonly verifier: string;
}
export function createFlowProof(): FlowProof {
	return Object.freeze({
		state: toBase64Url(randomBytes(32)),
		verifier: toBase64Url(randomBytes(32)),
	});
}

/** The BYO Desktop client, checked field by field; undefined when it is out of form. */
export function readFlowClient(raw: unknown): GmailFlowClient | undefined {
	try {
		const { clientId, clientSecret } = fields(raw, ["clientId", "clientSecret"]);
		if (!checkOAuthClientId(clientId)) return undefined;
		if (clientSecret !== null && !checkOAuthClientSecret(clientSecret)) return undefined;
		return Object.freeze({
			clientId: clientId as string,
			clientSecret: clientSecret as string | null,
		});
	} catch {
		return undefined;
	}
}

export interface AuthorizationInput {
	readonly clientId: string;
	readonly redirectUri: string;
	readonly mode: AccountMode;
	readonly proof: FlowProof;
}
export function authorizationUrl(input: AuthorizationInput): string {
	const query = new URLSearchParams({
		client_id: input.clientId,
		redirect_uri: input.redirectUri,
		response_type: "code",
		scope: requestedScopes(input.mode).join(" "),
		state: input.proof.state,
		code_challenge: createHash("sha256").update(input.proof.verifier).digest("base64url"),
		code_challenge_method: "S256",
		access_type: "offline",
		prompt: "consent",
	});
	const url = `${GOOGLE_AUTHORIZATION_ORIGIN}${GOOGLE_AUTHORIZATION_PATH}?${query}`;
	if (!checkGoogleAuthorizationUrl(url)) throw new TypeError("Google authorization URL refused");
	return url;
}

export type GoogleCallback =
	| { readonly state: string; readonly code: string }
	| { readonly state: string; readonly code: null; readonly denied: boolean };

/**
 * The query Google's redirect adds. A repeated name, a code beside an error, or another issuer is
 * refused; other names are ignored, as RFC 6749 section 4.1.2 asks.
 */
export function readCallback(query: string): GoogleCallback | undefined {
	if (query.length === 0 || query.length > MAX_CALLBACK_BYTES || !/^[!-~]+$/.test(query))
		return undefined;
	const values = new Map<string, string>();
	try {
		for (const part of query.split("&")) {
			const [name = "", ...rest] = part.replaceAll("+", " ").split("=");
			const key = decodeURIComponent(name);
			if (key === "" || values.has(key) || values.size === MAX_CALLBACK_FIELDS) return undefined;
			values.set(key, decodeURIComponent(rest.join("=")));
		}
	} catch {
		return undefined;
	}
	const state = values.get("state");
	const code = values.get("code");
	const error = values.get("error");
	const issuer = values.get("iss");
	if (state === undefined || !checkOAuthState(state)) return undefined;
	if (issuer !== undefined && issuer !== GOOGLE_AUTHORIZATION_ORIGIN) return undefined;
	if ((code === undefined) === (error === undefined)) return undefined;
	if (code === undefined)
		return error === ""
			? undefined
			: Object.freeze({ state, code: null, denied: error === "access_denied" });
	return checkAuthorizationCode(code) ? Object.freeze({ state, code }) : undefined;
}

export interface GoogleGrant {
	readonly accessToken: string;
	readonly refreshToken: string;
	readonly expiresInMs: number;
	readonly scope: string;
}
export type TokenAnswer =
	| { readonly kind: "granted"; readonly grant: GoogleGrant }
	/** Google's own refusal: it issued no token. */
	| { readonly kind: "refused" }
	/** Google may have issued tokens the hub can't use; `held` is the one it can still revoke. */
	| { readonly kind: "unusable"; readonly held: string | null };

const REFUSED: TokenAnswer = Object.freeze({ kind: "refused" });
const ERROR_CODES = new Set([
	"invalid_request",
	"invalid_client",
	"invalid_grant",
	"unauthorized_client",
	"unsupported_grant_type",
	"invalid_scope",
]);

function members(body: unknown): Readonly<Record<string, unknown>> {
	return body !== null && typeof body === "object" && !Array.isArray(body)
		? (body as Readonly<Record<string, unknown>>)
		: {};
}
/** An own member of a parsed answer; undefined when the answer isn't an object. */
export function member(body: unknown, name: string): unknown {
	const values = members(body);
	return Object.hasOwn(values, name) ? values[name] : undefined;
}
function token(value: unknown, max: number): string | undefined {
	return typeof value === "string" && value.length <= max && /^[!-~]+$/.test(value)
		? value
		: undefined;
}

/** Reads the token endpoint's answer to a code exchange. An ID token in it is never looked at. */
export function readTokenAnswer(status: number, body: unknown): TokenAnswer {
	const error = member(body, "error");
	if (status === 400 || status === 401)
		return typeof error === "string" && ERROR_CODES.has(error)
			? REFUSED
			: Object.freeze({ kind: "unusable", held: null });
	const accessToken = token(member(body, "access_token"), MAX_ACCESS_TOKEN);
	const refreshToken = token(member(body, "refresh_token"), MAX_REFRESH_TOKEN);
	const seconds = member(body, "expires_in");
	const scope = member(body, "scope");
	if (
		status !== 200 ||
		error !== undefined ||
		accessToken === undefined ||
		refreshToken === undefined ||
		member(body, "token_type") !== "Bearer" ||
		typeof seconds !== "number" ||
		!Number.isSafeInteger(seconds) ||
		seconds < 1 ||
		seconds > MAX_TOKEN_SECONDS ||
		typeof scope !== "string"
	)
		return Object.freeze({
			kind: "unusable",
			held: status === 200 ? (refreshToken ?? accessToken ?? null) : null,
		});
	return Object.freeze({
		kind: "granted",
		grant: Object.freeze({ accessToken, refreshToken, expiresInMs: seconds * 1000, scope }),
	});
}

/** The mailbox's own address from Gmail's profile, with its domain in lower case. */
export function readProfileAddress(body: unknown): string | undefined {
	const raw = member(body, "emailAddress");
	if (typeof raw !== "string" || raw.length > 254) return undefined;
	const at = raw.lastIndexOf("@");
	const address = `${raw.slice(0, at + 1)}${raw.slice(at + 1).toLowerCase()}`;
	return EmailAddress.safeParse(address).success ? address : undefined;
}
