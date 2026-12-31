import { createHash, randomBytes } from "node:crypto";
import { checkSiwcAuthorizationUrl } from "../../../packages/protocol-siwc/src/siwc-l2.ts";
import { SIWC_AUTHORIZATION_URL_MAX, SIWC_RESOURCE, SIWC_SCOPES } from "./auth-host.ts";
import { SiwcSignInError } from "./sign-in-error.ts";

// One attempt's secrets and its authorization URL. Ported from spike S7 (src/auth.ts).

export interface SiwcAttempt {
	readonly state: string;
	readonly nonce: string;
	readonly verifier: string;
	readonly challenge: string;
}

export interface SiwcAuthorizationRequest {
	readonly endpoint: string;
	readonly registration: readonly (readonly [string, string])[];
	readonly redirectUri: string;
	readonly attempt: SiwcAttempt;
	readonly prompt: boolean;
}

const ORDER = ["client_id", "agent_name_hint", "ext_agent_host_id", "id_token_hint", "login_hint"];
const HOST_ID = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SECRET = /^[A-Za-z0-9._~-]{43,128}$/;
const CALLBACK = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/auth\/callback$/;

const failed = (detail: string): SiwcSignInError =>
	new SiwcSignInError("SIGN_IN_FAILED", { detail });

export function newSiwcAttempt(): SiwcAttempt {
	const verifier = randomBytes(32).toString("base64url");
	return Object.freeze({
		state: randomBytes(32).toString("base64url"),
		nonce: randomBytes(32).toString("base64url"),
		verifier,
		challenge: createHash("sha256").update(verifier).digest("base64url"),
	});
}

// The registration's pairs in the one order the sign-in sends them, each name at most once.
function registrationPairs(registration: unknown): [string, string][] {
	if (!Array.isArray(registration)) throw failed("malformed");
	const pairs: [string, string][] = [];
	let last = -1;
	for (const pair of registration as unknown[]) {
		if (!Array.isArray(pair) || pair.length !== 2) throw failed("malformed");
		const [name, value] = pair as unknown[];
		const at = typeof name === "string" ? ORDER.indexOf(name) : -1;
		if (at <= last || typeof value !== "string" || value === "") throw failed("malformed");
		if (name === "ext_agent_host_id" && !HOST_ID.test(value)) throw failed("malformed");
		last = at;
		pairs.push([name as string, value]);
	}
	if (pairs[0]?.[0] !== "client_id" || !pairs.some(([name]) => name === "ext_agent_host_id"))
		throw failed("malformed");
	return pairs;
}

/** The URL the owner's browser opens, checked against M1.29's form before it is returned. */
export function buildSiwcAuthorizationUrl(request: SiwcAuthorizationRequest): string {
	const { endpoint, redirectUri, attempt, prompt } = request;
	const registration = registrationPairs(request.registration);
	if (typeof prompt !== "boolean") throw failed("malformed");
	const port = typeof redirectUri === "string" ? CALLBACK.exec(redirectUri)?.[1] : undefined;
	if (port === undefined || Number(port) > 65_535) throw failed("malformed");
	const { state, nonce, challenge } = attempt ?? {};
	if (![state, nonce, challenge].every((value) => typeof value === "string" && SECRET.test(value)))
		throw failed("malformed");
	if (typeof endpoint !== "string" || /[?#]/.test(endpoint)) throw failed("authorization url");
	try {
		if (new URL(endpoint).href !== endpoint) throw failed("authorization url");
	} catch {
		throw failed("authorization url");
	}
	const build = (pairs: readonly [string, string][]): string => {
		const query = new URLSearchParams([
			...pairs,
			["response_type", "code"],
			["redirect_uri", redirectUri],
			["scope", SIWC_SCOPES.join(" ")],
			["resource", SIWC_RESOURCE],
			["state", state as string],
			["nonce", nonce as string],
			["code_challenge_method", "S256"],
			["code_challenge", challenge as string],
			...(prompt ? [["prompt", "consent"] as [string, string]] : []),
		]);
		return `${endpoint}?${query.toString()}`;
	};
	let url = build(registration);
	if (url.length > SIWC_AUTHORIZATION_URL_MAX)
		url = build(registration.filter(([name]) => name !== "id_token_hint"));
	if (!checkSiwcAuthorizationUrl(url)) throw failed("authorization url");
	return url;
}
