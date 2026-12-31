import { isProxy } from "node:util/types";
import {
	isSiwcCalledUrl,
	isSiwcIssuerUrl,
	isSiwcScopeList,
	SIWC_ANSWER_MAX_BYTES,
	SIWC_AUTHORIZATION_PATH,
	SIWC_ISSUER,
	SIWC_RESOURCE,
	SIWC_SCOPES,
	type SiwcAuthAnswer,
	type SiwcAuthContext,
	SiwcAuthError,
	type SiwcAuthFacts,
	siwcAuthRequest,
} from "./auth-host.ts";

// The issuer's endpoints, read from its discovery document on its own origin, with the
// authorization endpoint pinned. Ported from spike S7's discover (src/auth.ts).

export const SIWC_DISCOVERY_URL: string = `${SIWC_ISSUER}/.well-known/openid-configuration`;
export const SIWC_AUTHORIZATION_ENDPOINT: string = `${SIWC_ISSUER}${SIWC_AUTHORIZATION_PATH}`;

export interface SiwcEndpoints {
	readonly issuer: string;
	readonly authorization: string;
	readonly token: string;
	readonly revocation: string;
	readonly jwks: string;
}

const ENDPOINTS = ["issuer", "authorization", "token", "revocation", "jwks"];
const FIELDS = ["authorization_endpoint", "token_endpoint", "revocation_endpoint", "jwks_uri"];
const DESCRIPTOR = ["kind", "scopes", "requiredGrantedScopes", "issuer", "resource"];
const REQUIRABLE = ["openid", "profile", "email"];

// A plain object without a Proxy in front; its members are read by descriptor.
function plain(value: unknown): value is object {
	if (typeof value !== "object" || value === null || isProxy(value)) return false;
	const proto: unknown = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

// The value of an own enumerable data member, or undefined.
function own(value: object, name: string): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(value, name);
	return descriptor?.enumerable && Object.hasOwn(descriptor, "value")
		? descriptor.value
		: undefined;
}

const only = (value: object, names: readonly string[]): boolean =>
	Reflect.ownKeys(value).every((key) => typeof key === "string" && names.includes(key));

// An endpoint names a path below the issuer's bare root, as the stored copy's CHECKs require.
const isEndpoint = (value: unknown): value is string =>
	isSiwcIssuerUrl(value) && value !== `${SIWC_ISSUER}/`;

// An endpoint the hub calls is one the transport sends to.
const isCalled = (value: unknown): value is string => isEndpoint(value) && isSiwcCalledUrl(value);

/** The one endpoint rule: the fixed issuer, its origin, the pinned authorization endpoint. */
export function checkSiwcEndpoints(value: unknown): SiwcEndpoints | undefined {
	if (!plain(value) || !only(value, ENDPOINTS)) return undefined;
	const [issuer, authorization, token, revocation, jwks] = ENDPOINTS.map((name) =>
		own(value, name),
	);
	if (issuer !== SIWC_ISSUER || authorization !== SIWC_AUTHORIZATION_ENDPOINT) return undefined;
	if (!isCalled(token) || !isCalled(revocation) || !isCalled(jwks)) return undefined;
	return Object.freeze({ issuer, authorization, token, revocation, jwks });
}

/** One request for the discovery document. Nothing is cached: each sign-in discovers again. */
export async function discoverSiwc(context: SiwcAuthContext): Promise<SiwcEndpoints> {
	// The status decides the class, also when the body was refused for its encoding or size.
	const byStatus = ({ status, requestId }: SiwcAuthFacts): SiwcAuthError | undefined => {
		if (status === 429 || (status !== undefined && status >= 500))
			return new SiwcAuthError("UNAVAILABLE", { status, requestId, detail: "status", sent: true });
		return status === 200 || status === undefined
			? undefined
			: new SiwcAuthError("SIGN_IN_FAILED", {
					status,
					requestId,
					detail: "discovery: status",
					sent: true,
				});
	};
	let answer: SiwcAuthAnswer;
	try {
		answer = await siwcAuthRequest(
			{ method: "GET", url: SIWC_DISCOVERY_URL, maxBytes: SIWC_ANSWER_MAX_BYTES },
			context,
		);
	} catch (error) {
		const facts = error instanceof SiwcAuthError ? error.facts : undefined;
		const refused = facts?.detail === "encoding" || facts?.detail === "too large";
		throw (refused && facts !== undefined ? byStatus(facts) : undefined) ?? error;
	}
	const { status, requestId, json } = answer;
	const refusal = (field: string): SiwcAuthError =>
		new SiwcAuthError("SIGN_IN_FAILED", {
			status,
			requestId,
			detail: `discovery: ${field}`,
			sent: true,
		});
	const ended = byStatus(answer);
	if (ended !== undefined) throw ended;
	if (typeof json !== "object" || json === null || Array.isArray(json)) throw refusal("document");
	if (own(json, "issuer") !== SIWC_ISSUER) throw refusal("issuer");
	const urls = FIELDS.map((field) => {
		const url = own(json, field);
		const allowed =
			field === "authorization_endpoint" ? url === SIWC_AUTHORIZATION_ENDPOINT : isCalled(url);
		if (!isEndpoint(url) || !allowed) throw refusal(field);
		return url;
	});
	const [authorization, token, revocation, jwks] = urls;
	const endpoints = checkSiwcEndpoints({
		issuer: SIWC_ISSUER,
		authorization,
		token,
		revocation,
		jwks,
	});
	if (endpoints === undefined) throw refusal("document");
	return endpoints;
}

/** Refuses an auth descriptor that isn't the sign-in's own. */
export function checkSiwcDescriptor(auth: unknown): void {
	const refusal = (member: string): SiwcAuthError =>
		new SiwcAuthError("SIGN_IN_FAILED", { detail: `descriptor: ${member}` });
	// A value that isn't the descriptor's plain form has no kind to read.
	if (!plain(auth) || !only(auth, DESCRIPTOR)) throw refusal("kind");
	const missing = DESCRIPTOR.find((name) => own(auth, name) === undefined);
	if (missing !== undefined) throw refusal(missing);
	const scopes = own(auth, "scopes");
	const required = own(auth, "requiredGrantedScopes");
	if (own(auth, "kind") !== "oauth2-dynamic-agent") throw refusal("kind");
	if (own(auth, "issuer") !== SIWC_ISSUER) throw refusal("issuer");
	if (own(auth, "resource") !== SIWC_RESOURCE) throw refusal("resource");
	if (
		!isSiwcScopeList(scopes) ||
		scopes.length !== SIWC_SCOPES.length ||
		!SIWC_SCOPES.every((scope) => scopes.includes(scope))
	)
		throw refusal("scopes");
	if (!isSiwcScopeList(required) || !required.every((scope) => REQUIRABLE.includes(scope)))
		throw refusal("requiredGrantedScopes");
}
