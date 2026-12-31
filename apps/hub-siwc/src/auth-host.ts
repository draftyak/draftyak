import { request } from "node:https";
import { isProxy } from "node:util/types";
import { parseStrict } from "@draftyak/protocol/jcs";
import type {
	Clock,
	captureEgressPolicy,
	createPinnedHttpsConnection,
	EgressPolicy,
	resolveEgressAnswers,
	validateEgressAnswers,
} from "../../hub/src/index.ts";

// The only code that sends anything to the Sign in with ChatGPT auth host. It runs over the hub's
// own network functions, handed in as a port, and never over the global HTTP client. Ported from
// spike S7 (src/auth.ts, src/errors.ts).

// The sign-in's fixed values, under the protocol's names.
export const SIWC_ISSUER = "https://auth.openai.com";
export const SIWC_ISSUER_HOST = "auth.openai.com";
export const SIWC_AUTHORIZATION_PATH = "/api/accounts/authorize";
export const SIWC_API_ORIGIN = "https://api.openai.com";
export const SIWC_API_HOST = "api.openai.com";
export const SIWC_RESOURCE = "https://api.openai.com/v1";
export const SIWC_PLAN_SCOPE = "chatgpt.tokens.use.direct";
export const SIWC_SCOPES: readonly string[] = Object.freeze([
	"openid",
	"profile",
	"email",
	"offline_access",
	"resource.invoke",
	SIWC_PLAN_SCOPE,
]);
export const SIWC_REGISTRATION_CLIENT_ID = "dynamic_agent_client";
export const SIWC_AGENT_NAME_HINT = "DraftYak";
export interface SiwcCallback {
	readonly host: string;
	readonly port: number;
	readonly path: string;
}
export const SIWC_CALLBACK: SiwcCallback = Object.freeze({
	host: "127.0.0.1",
	port: 1455,
	path: "/auth/callback",
});
export const SIWC_WINDOW_MS = 600_000;
export const SIWC_AUTHORIZATION_URL_MAX = 8192;

export interface SiwcFixedValues {
	readonly issuer: string;
	readonly issuerHost: string;
	readonly authorizationPath: string;
	readonly apiOrigin: string;
	readonly apiHost: string;
	readonly resource: string;
	readonly scopes: readonly string[];
	readonly planScope: string;
	readonly registrationClientId: string;
	readonly agentNameHint: string;
	readonly callback: SiwcCallback;
	readonly windowMs: number;
	readonly authorizationUrlMax: number;
}
export const SIWC_FIXED_VALUES: SiwcFixedValues = Object.freeze({
	issuer: SIWC_ISSUER,
	issuerHost: SIWC_ISSUER_HOST,
	authorizationPath: SIWC_AUTHORIZATION_PATH,
	apiOrigin: SIWC_API_ORIGIN,
	apiHost: SIWC_API_HOST,
	resource: SIWC_RESOURCE,
	scopes: SIWC_SCOPES,
	planScope: SIWC_PLAN_SCOPE,
	registrationClientId: SIWC_REGISTRATION_CLIENT_ID,
	agentNameHint: SIWC_AGENT_NAME_HINT,
	callback: SIWC_CALLBACK,
	windowMs: SIWC_WINDOW_MS,
	authorizationUrlMax: SIWC_AUTHORIZATION_URL_MAX,
});

export const SIWC_AUTH_DEADLINE_MS = 30_000;
export const SIWC_ANSWER_MAX_BYTES = 65_536;
export const SIWC_TOKEN_MAX_BYTES = 7_168;
export const SIWC_SCOPE_MAX_BYTES = 1_024;
export const SIWC_SCOPES_MAX = 32;
export const SIWC_EXPIRES_IN_MAX_S = 86_400;

const URL_MAX = 2_048;
const FORM_PAIRS_MAX = 8;
const FORM_BODY_MAX_BYTES = 32_768;
const CLIENT_ID = /^[A-Za-z0-9_.-]{1,200}$/;
const SCOPE_TOKEN = /^[!#-[\]-~]+$/;
const FORM_NAME = /^[a-z_]{1,32}$/;
const FORM_VALUE = /^[!-~]{1,16384}$/;
const CODE = /^[!-~]{1,2048}$/;
const CODE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const LOOPBACK_CALLBACK = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/auth\/callback$/;
const BEARER = /^[Bb][Ee][Aa][Rr][Ee][Rr]$/;
const CHUNKED_LAST = /(?:^|,)[ \t]*chunked[ \t]*$/i;
const CALL = ["method", "url", "form", "maxBytes"];
const CONTEXT = ["network", "policy", "clock", "signal", "deadline", "timeoutMs"];
const NETWORK =
	"captureEgressPolicy resolveEgressAnswers validateEgressAnswers createPinnedHttpsConnection".split(
		" ",
	);
const TOKEN_FORM = "grantType clientId code codeVerifier redirectUri refreshToken".split(" ");
// The token form's pairs whose values may be secret; the others hold the form's fixed words.
const SECRET_PAIRS = ["client_id", "code", "code_verifier", "refresh_token"];
const ECHO_MIN = 8;

/** Visible ASCII without the quote or the backslash, so a token's JSON bytes equal its bytes. */
// biome-ignore lint/complexity/noUselessEscapeInRegex: the escape marks where the first range ends.
export const SIWC_TOKEN: RegExp = /^[!#-\[\]-~]{1,7168}$/;
export function isSiwcToken(value: unknown): value is string {
	return typeof value === "string" && SIWC_TOKEN.test(value);
}

export function isSiwcClientId(value: unknown): value is string {
	return (
		typeof value === "string" && CLIENT_ID.test(value) && value !== SIWC_REGISTRATION_CLIENT_ID
	);
}

// A plain array's own data elements, each read once; undefined for anything else.
function elements(value: unknown, max: number): unknown[] | undefined {
	if (isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype)
		return undefined;
	const length: unknown = Object.getOwnPropertyDescriptor(value, "length")?.value;
	if (typeof length !== "number" || length > max || Reflect.ownKeys(value).length !== length + 1)
		return undefined;
	const values: unknown[] = [];
	for (let at = 0; at < length; at++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(at));
		if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return undefined;
		values.push(descriptor.value);
	}
	return values;
}

/** Up to 32 distinct RFC 6749 scope tokens that fit 1,024 bytes when joined with single spaces. */
export function isSiwcScopeList(value: unknown): value is readonly string[] {
	const tokens = elements(value, SIWC_SCOPES_MAX);
	if (tokens === undefined) return false;
	const seen = new Set<string>();
	let bytes = tokens.length - 1;
	for (const token of tokens) {
		if (typeof token !== "string" || !SCOPE_TOKEN.test(token) || seen.has(token)) return false;
		seen.add(token);
		bytes += token.length;
	}
	return bytes <= SIWC_SCOPE_MAX_BYTES;
}

/** An upstream code or request id is kept only when it reads as an identifier, never cut. */
export const SIWC_IDENTIFIER: RegExp = /^[A-Za-z0-9_.[\]-]{1,80}$/;
export function siwcIdentifier(value: unknown): string | undefined {
	return typeof value === "string" && SIWC_IDENTIFIER.test(value) ? value : undefined;
}

/** The one URL rule: an https URL on the issuer's host, in the form the URL parser writes it. */
export function isSiwcIssuerUrl(value: unknown): value is string {
	if (typeof value !== "string" || value.length > URL_MAX) return false;
	if (value.includes("?") || value.includes("#")) return false;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	return (
		url.href === value &&
		url.protocol === "https:" &&
		url.hostname === SIWC_ISSUER_HOST &&
		url.port === "" &&
		url.username === "" &&
		url.password === ""
	);
}

// Only the owner's browser opens the authorization endpoint. A server may still read its path with
// repeated or added slashes or in another letter case, and a URL the hub calls holds no '%' or ';',
// so no escape or path parameter spells it either. A suffix such as '.json' is left open.
/** A URL the hub calls: an issuer URL that never names the authorization endpoint. */
export function isSiwcCalledUrl(value: unknown): value is string {
	if (!isSiwcIssuerUrl(value) || value.includes("%") || value.includes(";")) return false;
	const path = new URL(value).pathname.replace(/\/+/g, "/").replace(/\/$/, "");
	return path.toLowerCase() !== SIWC_AUTHORIZATION_PATH;
}

export type SiwcAuthCode = "SIGN_IN_FAILED" | "INVALID_CLIENT" | "UNAVAILABLE" | "REAUTH_REQUIRED";

export interface SiwcAuthFacts {
	readonly status?: number;
	readonly apiCode?: string;
	readonly requestId?: string;
	readonly detail?: string;
	readonly sent?: boolean;
}

/** A failure as a code and content-free facts: no URL, token, account or upstream text. */
export class SiwcAuthError extends Error {
	override name = "SiwcAuthError";
	readonly code: SiwcAuthCode;
	readonly facts: SiwcAuthFacts;

	constructor(code: SiwcAuthCode, facts: SiwcAuthFacts = {}) {
		const { status, detail, sent } = facts;
		const apiCode = siwcIdentifier(facts.apiCode);
		const requestId = siwcIdentifier(facts.requestId);
		const said = typeof detail === "string" ? detail : undefined;
		super(said === undefined ? `siwc auth: ${code}` : `siwc auth: ${code} (${said})`);
		this.code = code;
		this.facts = Object.freeze({
			...(whole(status, 100, 999) && { status }),
			...(apiCode !== undefined && { apiCode }),
			...(requestId !== undefined && { requestId }),
			...(said !== undefined && { detail: said }),
			...(typeof sent === "boolean" && { sent }),
		});
	}
}

export interface SiwcNetwork {
	readonly captureEgressPolicy: typeof captureEgressPolicy;
	readonly resolveEgressAnswers: typeof resolveEgressAnswers;
	readonly validateEgressAnswers: typeof validateEgressAnswers;
	readonly createPinnedHttpsConnection: typeof createPinnedHttpsConnection;
}

export interface SiwcAuthContext {
	readonly network: SiwcNetwork;
	readonly policy: EgressPolicy;
	readonly clock: Clock;
	readonly signal?: AbortSignal;
	readonly deadline?: AbortSignal;
	readonly timeoutMs?: number;
}
export type SiwcAuthBase = Pick<SiwcAuthContext, "network" | "policy" | "clock">;

export type SiwcAuthCall =
	| { readonly method: "GET"; readonly url: string; readonly maxBytes: number }
	| {
			readonly method: "POST";
			readonly url: string;
			readonly form: readonly (readonly [string, string])[];
			readonly maxBytes: number;
	  };

export interface SiwcAuthAnswer {
	readonly status: number;
	readonly requestId: string | undefined;
	readonly json: unknown;
	readonly receivedAt: number;
}

type Members = Readonly<Record<string, unknown>>;
type Transport = "network" | "timeout" | "aborted" | "redirect" | "encoding" | "too large";
type Head = Pick<SiwcAuthAnswer, "status" | "requestId">;

function whole(value: unknown, min: number, max: number): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

// A plain object's own enumerable data members, each read once; a member left undefined counts as
// absent. Undefined for a Proxy, an accessor, a member outside `names` or any other value.
function members(value: unknown, names: readonly string[]): Members | undefined {
	if (typeof value !== "object" || value === null || isProxy(value)) return undefined;
	const proto: unknown = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return undefined;
	const read: Record<string, unknown> = {};
	for (const key of Reflect.ownKeys(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (typeof key !== "string" || !names.includes(key)) return undefined;
		if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return undefined;
		if (descriptor.value !== undefined) read[key] = descriptor.value;
	}
	return read;
}

const refusedCall = (): SiwcAuthError => new SiwcAuthError("SIGN_IN_FAILED", { detail: "call" });

// A fresh native signal that follows the caller's, so no caller property is read afterwards.
function followed(value: unknown): AbortSignal | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "object" || value === null || isProxy(value)) throw refusedCall();
	const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get;
	if (typeof aborted?.call(value) !== "boolean") throw refusedCall();
	return AbortSignal.any([value as AbortSignal]);
}

function encodedForm(form: unknown): URLSearchParams {
	const pairs = elements(form, FORM_PAIRS_MAX);
	if (pairs === undefined || pairs.length === 0) throw refusedCall();
	const params = new URLSearchParams();
	for (const pair of pairs) {
		const [name, value] = elements(pair, 2) ?? [];
		if (typeof name !== "string" || !FORM_NAME.test(name) || params.has(name)) throw refusedCall();
		if (typeof value !== "string" || !FORM_VALUE.test(value)) throw refusedCall();
		params.append(name, value);
	}
	if (Buffer.byteLength(params.toString()) > FORM_BODY_MAX_BYTES) throw refusedCall();
	return params;
}

// An identifier that repeats one of the values, or shares a run of 8 or more characters with one,
// is dropped, so no code, verifier, token or client id an answer echoes, whole or in part, reaches
// a fact. A value under 8 characters counts only when repeated exactly.
function unsent(value: string | undefined, sent: readonly string[]): string | undefined {
	if (value === undefined) return undefined;
	const runs: string[] = [];
	for (let at = 0; at + ECHO_MIN <= value.length; at++) runs.push(value.slice(at, at + ECHO_MIN));
	const echoes = (item: string): boolean =>
		item === value || runs.some((run) => item.includes(run));
	return sent.some(echoes) ? undefined : value;
}

// Reads the call and the context once, before anything is resolved or sent.
function captured(call: unknown, context: unknown) {
	try {
		const asked = members(call, CALL);
		const given = members(context, CONTEXT);
		const port = members(given?.network, NETWORK);
		if (asked === undefined || given === undefined || port === undefined) throw refusedCall();
		if (NETWORK.some((name) => typeof port[name] !== "function" || isProxy(port[name])))
			throw refusedCall();
		const { clock, policy } = given;
		if (policy === undefined || typeof clock !== "object" || clock === null || isProxy(clock))
			throw refusedCall();
		const wallMs: unknown = (clock as Partial<Clock>).wallMs;
		if (typeof wallMs !== "function" || isProxy(wallMs)) throw refusedCall();
		const wall = (): number => {
			const now: unknown = Reflect.apply(wallMs, clock, []);
			if (!whole(now, 0, Number.MAX_SAFE_INTEGER)) throw refusedCall();
			return now;
		};
		wall();
		const { method, url, form, maxBytes } = asked;
		// A null limit is refused, not read as an absent one.
		const timeoutMs = Object.hasOwn(given, "timeoutMs") ? given.timeoutMs : SIWC_AUTH_DEADLINE_MS;
		if (method !== "GET" && method !== "POST") throw refusedCall();
		if (url === undefined || !whole(maxBytes, 1, SIWC_ANSWER_MAX_BYTES)) throw refusedCall();
		if (!whole(timeoutMs, 1, SIWC_AUTH_DEADLINE_MS)) throw refusedCall();
		if (method === "GET" && form !== undefined) throw refusedCall();
		const params = method === "POST" ? encodedForm(form) : undefined;
		return {
			method,
			url,
			body: params?.toString(),
			formValues: [...(params?.values() ?? [])],
			maxBytes,
			timeoutMs,
			network: port as unknown as SiwcNetwork,
			policy: policy as EgressPolicy,
			wall,
			signal: followed(given.signal),
			deadline: followed(given.deadline),
		};
	} catch {
		throw refusedCall();
	}
}

// The header is kept only when the answer names it once, and not as an echo of the request.
function requestIdOf(raw: readonly string[], sent: readonly string[]): string | undefined {
	const values = raw.filter(
		(_, at) => at % 2 === 1 && raw[at - 1]?.toLowerCase() === "x-request-id",
	);
	return values.length === 1 ? unsent(siwcIdentifier(values[0]), sent) : undefined;
}

/** One request to the issuer's origin: one resolve, one pinned connection, no redirect followed. */
export async function siwcAuthRequest(
	call: SiwcAuthCall,
	context: SiwcAuthContext,
): Promise<SiwcAuthAnswer> {
	const asked = captured(call, context);
	const { method, url, body, formValues, maxBytes, timeoutMs, network, policy, wall } = asked;
	const { signal, deadline } = asked;
	if (!isSiwcCalledUrl(url)) throw new SiwcAuthError("SIGN_IN_FAILED", { detail: "url" });
	const path = new URL(url).pathname;
	let sent = false;
	let head: Head | undefined;
	let cause: "aborted" | "timeout" | undefined;
	// An abort decides the class, whichever step noticed it first.
	const failure = (detail: Transport): SiwcAuthError =>
		new SiwcAuthError("UNAVAILABLE", { ...head, detail: cause ?? detail, sent });
	let native: EgressPolicy;
	try {
		native = network.captureEgressPolicy(policy);
		if (native.allowLocal !== false && native.allowLocal !== undefined) throw failure("network");
	} catch {
		throw failure("network");
	}
	const controller = new AbortController();
	const stop = (kind: "aborted" | "timeout") => (): void => {
		cause ??= kind;
		controller.abort();
	};
	const cancelled = stop("aborted");
	const expired = stop("timeout");
	signal?.addEventListener("abort", cancelled, { once: true });
	deadline?.addEventListener("abort", expired, { once: true });
	const timer = setTimeout(expired, timeoutMs);
	let connection: ReturnType<SiwcNetwork["createPinnedHttpsConnection"]> | undefined;
	try {
		if (signal?.aborted) cancelled();
		if (deadline?.aborted) expired();
		if (controller.signal.aborted) throw failure("network");
		try {
			const answers = await network.resolveEgressAnswers(
				SIWC_ISSUER_HOST,
				443,
				native,
				controller.signal,
			);
			if (controller.signal.aborted) throw failure("network");
			const pin = network.validateEgressAnswers(answers, native);
			connection = network.createPinnedHttpsConnection(SIWC_ISSUER_HOST, 443, pin, native);
		} catch {
			throw failure("network");
		}
		const pinned = connection;
		const answered = await new Promise<Head & { readonly json: unknown }>((resolve, reject) => {
			const chunks: Buffer[] = [];
			let length = 0;
			let settled = false;
			let complete = (): boolean => false;
			let sending: ReturnType<typeof request> | undefined;
			const close = (): void => {
				settled = true;
				controller.signal.removeEventListener("abort", aborted);
				for (const chunk of chunks.splice(0)) chunk.fill(0);
			};
			const fail = (detail: Transport): void => {
				if (settled) return;
				close();
				sending?.destroy();
				reject(failure(detail));
			};
			const aborted = (): void => fail("network");
			controller.signal.addEventListener("abort", aborted, { once: true });
			try {
				const req = request({
					...pinned.options,
					method,
					path,
					headers: {
						accept: "application/json",
						"accept-encoding": "identity",
						...(body !== undefined && {
							"content-type": "application/x-www-form-urlencoded",
							"content-length": String(Buffer.byteLength(body)),
						}),
						...pinned.options.headers,
					},
				});
				sending = req;
				req.on("error", () => fail("network"));
				// A connection that closes with the body whole still ends the answer below.
				req.once("close", () => {
					if (!complete()) fail("network");
				});
				// Registered before the guard's own listener, so a redirect is named as one.
				req.once("response", (response) => {
					const status = response.statusCode ?? 0;
					const requestId = requestIdOf(response.rawHeaders, formValues);
					head = { status, requestId };
					complete = () => response.complete;
					if (settled) {
						response.destroy();
						return;
					}
					if (status >= 300 && status <= 399) return fail("redirect");
					if (status < 200 || status > 599) return fail("network");
					const encoding = response.headers["content-encoding"];
					if (encoding !== undefined && encoding !== "identity") return fail("encoding");
					// A body only the connection's close ends reads the same when the close cuts it, so
					// the answer must declare a length or end its transfer codings with chunked. A 204
					// has no body.
					const coding = response.headers["transfer-encoding"];
					const framed =
						coding === undefined
							? response.headers["content-length"] !== undefined
							: CHUNKED_LAST.test(coding);
					if (!framed && status !== 204) return fail("network");
					response.on("data", (chunk: Buffer) => {
						if (!settled && chunk.length <= maxBytes - length) {
							length += chunk.length;
							chunks.push(chunk);
							return;
						}
						// A chunk past the limit, or one after the call ended, is zeroed at once.
						chunk.fill(0);
						fail("too large");
					});
					response.once("error", () => fail("network"));
					response.once("end", () => {
						if (settled || !response.complete) return fail("network");
						const bytes = Buffer.concat(chunks, length);
						let json: unknown;
						try {
							json = parseStrict(bytes);
						} catch {
							json = undefined;
						}
						bytes.fill(0);
						close();
						resolve({ status, requestId, json });
					});
				});
				pinned.guard(
					req,
					() => settled || controller.signal.aborted,
					() => {
						if (settled || controller.signal.aborted) return fail("network");
						sent = true;
						req.end(body);
					},
					() => fail("network"),
				);
			} catch {
				fail("network");
			}
		});
		let receivedAt: number;
		try {
			receivedAt = wall();
		} catch {
			// The answer came, but one the hub can't time is one it can't use.
			throw failure("network");
		}
		return Object.freeze({ ...answered, receivedAt });
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", cancelled);
		deadline?.removeEventListener("abort", expired);
		connection?.destroy();
	}
}

export type SiwcTokenForm =
	| {
			readonly grantType: "authorization_code";
			readonly clientId: string;
			readonly code: string;
			readonly codeVerifier: string;
			readonly redirectUri: string;
	  }
	| {
			readonly grantType: "refresh_token";
			readonly clientId: string;
			readonly refreshToken: string;
	  };

export interface SiwcTokenAnswer {
	readonly grantType: "authorization_code" | "refresh_token";
	readonly accessToken: string;
	readonly refreshToken?: string;
	readonly idToken?: string;
	readonly scopes?: readonly string[];
	readonly expiresIn: number;
	readonly expiresAt: number;
	readonly earliestRefreshAt: number | null;
	readonly receivedAt: number;
	readonly requestId?: string;
}

// The answers siwcTokenRequest made, and the refresh tokens that incomplete answers carried.
const made = new WeakSet<object>();
const strays = new WeakMap<object, string>();

/** True only for the very object siwcTokenRequest returned, never for a copy. */
export function isSiwcTokenAnswer(value: unknown): value is SiwcTokenAnswer {
	return typeof value === "object" && value !== null && made.has(value);
}

/** Gives, once, the refresh token an incomplete answer carried, to be revoked. */
export function takeSiwcStrayRefreshToken(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const token = strays.get(error);
	strays.delete(error);
	return token;
}

function loopbackCallback(value: unknown): value is string {
	const port = typeof value === "string" ? LOOPBACK_CALLBACK.exec(value)?.[1] : undefined;
	return port !== undefined && Number(port) <= 65_535;
}

// The form's pairs in the order the token endpoint takes them; another grant's member is refused.
function tokenForm(form: unknown) {
	const { grantType, clientId, code, codeVerifier, redirectUri, refreshToken }: Members =
		members(form, TOKEN_FORM) ?? {};
	const grant: SiwcTokenAnswer["grantType"] | undefined =
		grantType === "authorization_code" || grantType === "refresh_token" ? grantType : undefined;
	if (grant === undefined || !isSiwcClientId(clientId)) throw refusedCall();
	const pairs: [string, string][] = [
		["grant_type", grant],
		["client_id", clientId],
	];
	if (grant === "authorization_code") {
		if (refreshToken !== undefined || typeof code !== "string" || !CODE.test(code))
			throw refusedCall();
		if (typeof codeVerifier !== "string" || !CODE_VERIFIER.test(codeVerifier)) throw refusedCall();
		if (!loopbackCallback(redirectUri)) throw refusedCall();
		pairs.push(["code", code], ["code_verifier", codeVerifier], ["redirect_uri", redirectUri]);
	} else {
		if (code !== undefined || codeVerifier !== undefined || redirectUri !== undefined)
			throw refusedCall();
		if (!isSiwcToken(refreshToken)) throw refusedCall();
		pairs.push(["refresh_token", refreshToken]);
	}
	pairs.push(["resource", SIWC_RESOURCE]);
	return { grantType: grant, pairs };
}

function plainBody(json: unknown): Members | undefined {
	return typeof json === "object" && json !== null && !Array.isArray(json)
		? (json as Members)
		: undefined;
}

// The body's own member, as the strict parser made it.
function member(body: Members | undefined, name: string): unknown {
	return body !== undefined && Object.hasOwn(body, name) ? body[name] : undefined;
}

// The tokens an answer carries, which its error code and request id may not echo either.
function ownTokens(body: Members | undefined): string[] {
	return ["access_token", "refresh_token", "id_token"]
		.map((name) => member(body, name))
		.filter((value): value is string => typeof value === "string");
}

// A complete 200's fields, or undefined when the answer breaks a rule.
function completeAnswer(
	grantType: SiwcTokenAnswer["grantType"],
	body: Members,
	{ receivedAt, requestId }: SiwcAuthAnswer,
): SiwcTokenAnswer | undefined {
	const accessToken = member(body, "access_token");
	const refreshToken = member(body, "refresh_token");
	const idToken = member(body, "id_token");
	const tokenType = member(body, "token_type");
	const expiresIn = member(body, "expires_in");
	const scope = member(body, "scope");
	const earliest = member(body, "earliest_refresh_at");
	if (!isSiwcToken(accessToken)) return undefined;
	if (Object.hasOwn(body, "refresh_token") && !isSiwcToken(refreshToken)) return undefined;
	if (Object.hasOwn(body, "id_token") && !isSiwcToken(idToken)) return undefined;
	if (typeof tokenType !== "string" || !BEARER.test(tokenType)) return undefined;
	if (!whole(expiresIn, 1, SIWC_EXPIRES_IN_MAX_S)) return undefined;
	let scopes: readonly string[] | undefined;
	if (Object.hasOwn(body, "scope")) {
		if (typeof scope !== "string" || Buffer.byteLength(scope) > SIWC_SCOPE_MAX_BYTES)
			return undefined;
		const tokens = scope === "" ? [] : scope.split(" ");
		if (!isSiwcScopeList(tokens)) return undefined;
		scopes = Object.freeze(tokens);
	}
	const expiresAt = receivedAt + expiresIn * 1_000;
	return Object.freeze({
		grantType,
		accessToken,
		...(isSiwcToken(refreshToken) && { refreshToken }),
		...(isSiwcToken(idToken) && { idToken }),
		...(scopes !== undefined && { scopes }),
		expiresIn,
		expiresAt,
		earliestRefreshAt:
			whole(earliest, 0, Number.MAX_SAFE_INTEGER) && earliest * 1_000 <= expiresAt
				? earliest * 1_000
				: null,
		receivedAt,
		...(requestId !== undefined && { requestId }),
	});
}

/** The only token-endpoint request, parser and classifier, for a code exchange and a refresh. */
export async function siwcTokenRequest(
	tokenEndpoint: string,
	form: SiwcTokenForm,
	context: SiwcAuthContext,
): Promise<SiwcTokenAnswer> {
	const { grantType, pairs } = tokenForm(form);
	const refresh = grantType === "refresh_token";
	// Only the values that may be secret: a code such as invalid_refresh_token names a fixed word.
	const secrets = pairs.filter(([name]) => SECRET_PAIRS.includes(name)).map(([, value]) => value);
	// The status decides the class; the body only names the code. Neither the code nor the request id
	// may echo a sent secret or one of the answer's own tokens.
	const refused = ({ status, requestId }: Head, body?: Members): SiwcAuthError => {
		const echoes = [...secrets, ...ownTokens(body)];
		const error = member(body, "error");
		const code = typeof error === "string" ? error : member(plainBody(error), "code");
		const apiCode = unsent(siwcIdentifier(code), echoes);
		const facts = { status, apiCode, requestId: unsent(requestId, echoes), sent: true };
		// A 408 says the request never arrived whole, so it is tried again later, like a 429 or a 5xx.
		if (status === 408 || status === 429 || status >= 500)
			return new SiwcAuthError("UNAVAILABLE", { ...facts, detail: "status" });
		const ended = refresh ? "REAUTH_REQUIRED" : "SIGN_IN_FAILED";
		if (status >= 400)
			return new SiwcAuthError(code === "invalid_client" ? "INVALID_CLIENT" : ended, {
				...facts,
				detail: "token: refused",
			});
		const incomplete = new SiwcAuthError(ended, { ...facts, detail: "token: answer incomplete" });
		const stray = member(body, "refresh_token");
		if (isSiwcToken(stray)) strays.set(incomplete, stray);
		return incomplete;
	};
	let answer: SiwcAuthAnswer;
	try {
		answer = await siwcAuthRequest(
			{ method: "POST", url: tokenEndpoint, form: pairs, maxBytes: SIWC_ANSWER_MAX_BYTES },
			context,
		);
	} catch (error) {
		// A body refused for its encoding or size still has a status, which decides the class.
		const facts = error instanceof SiwcAuthError ? error.facts : undefined;
		if (
			facts?.status !== undefined &&
			(facts.detail === "encoding" || facts.detail === "too large")
		)
			throw refused({ status: facts.status, requestId: facts.requestId });
		throw error;
	}
	const body = plainBody(answer.json);
	// The request id was checked against the form as the head came in, and now against the body.
	const kept = { ...answer, requestId: unsent(answer.requestId, ownTokens(body)) };
	const complete =
		answer.status === 200 && body !== undefined ? completeAnswer(grantType, body, kept) : undefined;
	if (complete === undefined) throw refused(answer, body);
	made.add(complete);
	return complete;
}
