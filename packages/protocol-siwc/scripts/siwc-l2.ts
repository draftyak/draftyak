import { canonicalize } from "@draftyak/protocol/jcs";

// The package's vector files: the route and its admission, the answer and its URL rule, the closed
// codes and the fixed values. A pure generator: scripts/vectors.ts writes what it returns. Every
// value is invented.

export interface SiwcVectorFile {
	// Under the package's spec/vectors/: "siwc-l2/<name>.json".
	readonly path: string;
	readonly content: {
		readonly format: string;
		readonly description: string;
		readonly [field: string]: unknown;
	};
}
type ObjectValue = Record<string, unknown>;
interface SiwcCase extends Record<string, unknown> {
	id: string;
	action: string;
	valid: boolean;
}

const format = "draftyak.vectors.siwc-l2.v1";

// Transcribed independently of src/siwc-l2.ts, as the device API's generator transcribes its
// catalogue, so a changed table fails the comparison.
const route = {
	id: "authorization",
	method: "GET",
	path: "/device/v1/ai/<id>/authorization",
	role: "device",
	confirmation: "confirmed",
	capability: "admin",
	binding: "approver",
	request: "none",
	requestBytes: 0,
	responseBytes: 16384,
	response: "SiwcAuthorization",
};
const codes: Readonly<Record<string, number>> = {
	INVALID_REQUEST: 400,
	FORBIDDEN: 403,
	NOT_FOUND: 404,
	TOO_LARGE: 413,
	STALE: 409,
	PORT_IN_USE: 409,
	UNAVAILABLE: 503,
};
const values = {
	issuer: "https://auth.openai.com",
	issuerHost: "auth.openai.com",
	authorizationPath: "/api/accounts/authorize",
	apiOrigin: "https://api.openai.com",
	apiHost: "api.openai.com",
	resource: "https://api.openai.com/v1",
	scopes: [
		"openid",
		"profile",
		"email",
		"offline_access",
		"resource.invoke",
		"chatgpt.tokens.use.direct",
	],
	planScope: "chatgpt.tokens.use.direct",
	registrationClientId: "dynamic_agent_client",
	agentNameHint: "DraftYak",
	callback: { host: "127.0.0.1", port: 1455, path: "/auth/callback" },
	windowMs: 600000,
	authorizationUrlMax: 8192,
};

const op = "01JAZ3W3B6Q8M2V0G5T9K4X7RJ";
const device = "01JAZ3W3B6Q8M2V0G5T9K4X7RH";
const otherDevice = "01JAZ3W3B6Q8M2V0G5T9K4X7RF";
const started = Date.parse("2026-10-18T17:00:00.000Z");
const hostId = "urn:uuid:00000000-0000-4000-8000-000000000001";
// 43 characters, as a state, nonce or PKCE challenge is; plain text, never a token.
const token = (name: string): string => `${name}-test-`.padEnd(43, "0");
const pair = (name: string, value: string): [string, string] => [name, value];

// The hub's URL, built in spike S7's parameter order: a first sign-in, or a returning one with the
// saved client and hints, which asks for consent again only to turn plan usage on.
function signInUrl(returning: boolean, enablePlan = false): string {
	const params: [string, string][] = [
		pair("client_id", returning ? "client-test-0001" : values.registrationClientId),
		...(returning ? [] : [pair("agent_name_hint", values.agentNameHint)]),
		pair("ext_agent_host_id", hostId),
		...(returning
			? [pair("id_token_hint", "hint-test-0001"), pair("login_hint", "owner@example.test")]
			: []),
		pair("response_type", "code"),
		pair(
			"redirect_uri",
			`http://${values.callback.host}:${values.callback.port}${values.callback.path}`,
		),
		pair("scope", values.scopes.join(" ")),
		pair("resource", values.resource),
		pair("state", token("state")),
		pair("nonce", token("nonce")),
		pair("code_challenge_method", "S256"),
		pair("code_challenge", token("challenge")),
		...(returning && enablePlan ? [pair("prompt", "consent")] : []),
	];
	const url = new URL(`${values.issuer}${values.authorizationPath}`);
	for (const [name, value] of params) url.searchParams.append(name, value);
	return url.href;
}
const first = signInUrl(false);
const returning = signInUrl(true, true);
// `url` grown to exactly `length` characters by one more query parameter.
const padded = (url: string, length: number): string =>
	`${url}&pad=${"a".repeat(length - url.length - 5)}`;
const base = {
	id: op,
	authorizationUrl: first,
	expiresAt: started + values.windowMs,
	remainingMs: values.windowMs,
};
const hex = (text: string): string => Buffer.from(text).toString("hex");
const without = (value: ObjectValue, name: string): ObjectValue => {
	const copy = { ...value };
	delete copy[name];
	return copy;
};
// The canonical answer with one member written twice, the same value both times, so only a parse
// that refuses duplicate members refuses it.
const repeated = (member: keyof typeof base): string => {
	const text = canonicalize(base);
	const once = `${JSON.stringify(member)}:${canonicalize(base[member])}`;
	const at = text.indexOf(once);
	if (at < 0 || text.indexOf(once, at + 1) >= 0) throw Error(`${member} occurs once`);
	return `${text.slice(0, at)}${once},${text.slice(at)}`;
};

function routeCases(): SiwcCase[] {
	const cases: SiwcCase[] = [];
	const add = (id: string, action: string, fields: ObjectValue, valid: boolean): void => {
		cases.push({ id, action, ...fields, valid });
	};
	const peer = {
		role: "device",
		known: true,
		revoked: false,
		epoch: 1,
		confirmedEpoch: 1,
		capabilities: ["read", "draft", "organize", "approve", "admin"],
		sidecarClaim: false,
		bootstrapDone: false,
	};
	const binding = { device, approver: device };
	const pending = { ...peer, epoch: 0, confirmedEpoch: null, capabilities: [] };
	for (const [label, answer, peerValue, bindingValue, routeId] of [
		["approver", "admit", peer, binding, route.id],
		["pending", "FORBIDDEN", pending, { device, approver: otherDevice }, route.id],
		["host", "FORBIDDEN", { ...peer, role: "host:sms" }, binding, route.id],
		["unknown-role", "FORBIDDEN", { ...peer, role: "unknown" }, binding, route.id],
		["no-admin", "FORBIDDEN", { ...peer, capabilities: ["read", "approve"] }, binding, route.id],
		["read-only", "FORBIDDEN", { ...peer, capabilities: ["read"] }, binding, route.id],
		["read-draft", "FORBIDDEN", { ...peer, capabilities: ["read", "draft"] }, binding, route.id],
		[
			"read-draft-organize",
			"FORBIDDEN",
			{ ...peer, capabilities: ["read", "draft", "organize"] },
			binding,
			route.id,
		],
		["approve-only", "FORBIDDEN", { ...peer, capabilities: ["approve"] }, binding, route.id],
		["admin-only", "admit", { ...peer, capabilities: ["admin"] }, binding, route.id],
		["revoked", "FORBIDDEN", { ...peer, revoked: true }, binding, route.id],
		["unknown", "FORBIDDEN", { ...peer, known: false }, binding, route.id],
		["earlier-epoch", "FORBIDDEN", { ...peer, epoch: 2 }, binding, route.id],
		["confirmed-ahead", "FORBIDDEN", { ...peer, confirmedEpoch: 2 }, binding, route.id],
		["peer-unknown-member", "FORBIDDEN", { ...peer, approver: true }, binding, route.id],
		[
			"peer-duplicate-capability",
			"FORBIDDEN",
			{ ...peer, capabilities: ["admin", "admin"] },
			binding,
			route.id,
		],
		[
			"unknown-capability",
			"FORBIDDEN",
			{ ...peer, capabilities: ["admin", "superuser"] },
			binding,
			route.id,
		],
		[
			"object-capability",
			"FORBIDDEN",
			{ ...peer, capabilities: [{ read: null }, "admin"] },
			binding,
			route.id,
		],
		["peer-missing-member", "FORBIDDEN", without(peer, "revoked"), binding, route.id],
		["pending-approver", "FORBIDDEN", pending, { device, approver: device }, route.id],
		["pending-admin", "FORBIDDEN", { ...peer, confirmedEpoch: null }, binding, route.id],
		["other-device", "NOT_FOUND", peer, { device, approver: otherDevice }, route.id],
		["approver-null", "NOT_FOUND", peer, { device, approver: null }, route.id],
		["binding-missing-approver", "NOT_FOUND", peer, { device }, route.id],
		["binding-unknown-member", "NOT_FOUND", peer, { ...binding, op }, route.id],
		["binding-lower-case", "NOT_FOUND", peer, { device, approver: device.toLowerCase() }, route.id],
		["unknown-route", "NOT_FOUND", peer, binding, "transfer"],
	] as const)
		add(
			`admission-${label}`,
			"admission",
			{ route: routeId, peer: peerValue, binding: bindingValue, answer },
			answer === "admit",
		);
	// Every peer member keeps its type, even one admission doesn't read, and the role is whole.
	for (const [label, change] of [
		["known-number", { known: 1 }],
		["revoked-zero", { revoked: 0 }],
		["null-epochs", { epoch: null, confirmedEpoch: null }],
		["sidecar-claim-string", { sidecarClaim: "false" }],
		["bootstrap-done-null", { bootstrapDone: null }],
		["role-suffix", { role: "device:x" }],
	] as const)
		add(
			`admission-peer-${label}`,
			"admission",
			{ route: route.id, peer: { ...peer, ...change }, binding, answer: "FORBIDDEN" },
			false,
		);
	for (const [direction, length, valid] of [
		["response", 16384, true],
		["response", 16385, false],
		["request", 0, true],
		["request", 1, false],
	] as const)
		add(`cap-${direction}-${length}`, "cap", { route: route.id, direction, length }, valid);
	add("cap-unknown-route", "cap", { route: "transfer", direction: "response", length: 0 }, false);
	add("request-absent", "request", { route: route.id, present: false }, true);
	add("request-empty", "request", { route: route.id, receivedHex: "" }, false);
	add("request-null", "request", { route: route.id, value: null }, false);
	add("request-object", "request", { route: route.id, value: {} }, false);
	add("request-unknown-route", "request", { route: "transfer", present: false }, false);
	add("response-answer", "response", { route: route.id, value: base }, true);
	add("response-error", "response", { route: route.id, value: { code: "STALE" } }, false);
	add("response-unknown-route", "response", { route: "transfer", value: base }, false);
	return cases;
}

function authorizationCases(): SiwcCase[] {
	const cases: SiwcCase[] = [];
	const url = (label: string, value: unknown, valid: boolean): void => {
		cases.push({ id: `url-${label}`, action: "url", value, valid });
	};
	const answer = (label: string, value: unknown, valid: boolean): void => {
		cases.push({
			id: `answer-${label}`,
			action: "schema",
			schema: "SiwcAuthorization",
			value,
			valid,
		});
	};
	const origin = values.issuer,
		query = first.slice(first.indexOf("?") + 1);
	const at = (start: string): string => `${start}${values.authorizationPath}?${query}`;
	url("first-sign-in", first, true);
	url("returning-sign-in", returning, true);
	url("8192", padded(first, 8192), true);
	// Every character RFC 3986 allows in a query, each written as itself, and escapes with each of
	// 0-9, A-F and a-f as the first digit and as the second, each letter beside one of the other case.
	const alphanumerics = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
	const escapes = "%01%23%45%67%89%Ab%Cd%Ef%aB%cD%eF%10%32%54%76%98%bA%dC%fE%Ba%Dc%Fe";
	url("query-every-character", `${first}&x=${alphanumerics}-._~!$&'()*+,;=:@/?${escapes}`, true);
	for (const [label, value] of [
		["8193", padded(first, 8193)],
		["other-origin", at("https://auth.example.test")],
		["lookalike-host", at("https://auth.openai.com.example.test")],
		["host-subdomain", at("https://evil.auth.openai.com")],
		["host-prefixed", at("https://xauth.openai.com")],
		["host-second-dot-replaced", at("https://auth.openai-com")],
		// Hosts that the issuer's own host or origin contains, and the API's host.
		["host-parent", at("https://openai.com")],
		["host-suffix", at("https://uth.openai.com")],
		["host-truncated", at("https://auth.openai.co")],
		["host-single-label", at("https://auth")],
		["host-empty", at("https://")],
		["host-api", at(values.apiOrigin)],
		["host-trailing-dot", at("https://auth.openai.com.")],
		["host-ipv4", at("https://192.0.2.1")],
		["host-ipv6", at("https://[2001:db8::1]")],
		["port-443", at("https://auth.openai.com:443")],
		["host-upper-case", at("https://AUTH.openai.com")],
		["scheme-upper-case", at("HTTPS://auth.openai.com")],
		["http", at("http://auth.openai.com")],
		// Schemes that contain https, each another origin.
		["scheme-prefixed", at("xhttps://auth.openai.com")],
		["scheme-web-handler", at("web+https://auth.openai.com")],
		["scheme-suffixed", at("httpsx://auth.openai.com")],
		["scheme-plus", at("https+x://auth.openai.com")],
		["path-trailing-slash", `${origin}${values.authorizationPath}/?${query}`],
		["path-other", `${origin}/api/accounts/oauth/token?${query}`],
		["path-upper-case", `${origin}/API/accounts/authorize?${query}`],
		["path-prefixed", `${origin}/x${values.authorizationPath}?${query}`],
		["path-double-slash", `${origin}/${values.authorizationPath}?${query}`],
		// Paths that the authorization path contains.
		["path-root", `${origin}/?${query}`],
		["path-missing", `${origin}?${query}`],
		["path-parent", `${origin}/api/accounts?${query}`],
		["path-truncated", `${origin}/api/accounts/authoriz?${query}`],
		["path-last-segment", `${origin}/authorize?${query}`],
		["path-last-two-segments", `${origin}/accounts/authorize?${query}`],
		["no-query", `${origin}${values.authorizationPath}`],
		["empty-query", `${origin}${values.authorizationPath}?`],
		["userinfo", at("https://owner@auth.openai.com")],
		["userinfo-password", at("https://owner:secret@auth.openai.com")],
		["userinfo-empty", at("https://@auth.openai.com")],
		["fragment", `${first}#x`],
		["empty-fragment", `${first}#`],
		["query-space", `${first}&x=a b`],
		["query-tab", `${first}&x=a\tb`],
		["query-non-ascii", `${first}&x=é`],
		["query-bad-escape", `${first}&x=%zz`],
		["query-truncated-escape", `${first}&x=%4`],
		// The letter after f in an escape, in either case and in either place.
		["query-escape-ending-g", `${first}&x=%0g`],
		["query-escape-ending-upper-case-g", `${first}&x=%0G`],
		["query-escape-starting-g", `${first}&x=%g0`],
		["query-escape-starting-upper-case-g", `${first}&x=%G0`],
		// Other characters that aren't hex digits, in either place: signs, a space and a fullwidth
		// digit, which some integer parsers take, a dot, and the neighbours of 0-9, A-F and a-f.
		["query-escape-starting-plus", `${first}&x=%+0`],
		["query-escape-ending-plus", `${first}&x=%0+`],
		["query-escape-starting-minus", `${first}&x=%-0`],
		["query-escape-ending-minus", `${first}&x=%0-`],
		["query-escape-starting-space", `${first}&x=% 0`],
		["query-escape-ending-space", `${first}&x=%0 `],
		["query-escape-starting-dot", `${first}&x=%.0`],
		["query-escape-ending-dot", `${first}&x=%0.`],
		["query-escape-starting-fullwidth-digit", `${first}&x=%\u{ff11}0`],
		["query-escape-ending-fullwidth-digit", `${first}&x=%0\u{ff11}`],
		["query-escape-starting-slash", `${first}&x=%/0`],
		["query-escape-ending-slash", `${first}&x=%0/`],
		["query-escape-starting-colon", `${first}&x=%:0`],
		["query-escape-ending-colon", `${first}&x=%0:`],
		["query-escape-starting-at-sign", `${first}&x=%@0`],
		["query-escape-ending-at-sign", `${first}&x=%0@`],
		["query-escape-starting-backtick", `${first}&x=%\`0`],
		["query-escape-ending-backtick", `${first}&x=%0\``],
		// Digits that aren't decimal, which a digit test such as Python's str.isdigit() takes.
		["query-escape-starting-superscript-two", `${first}&x=%\u{b2}0`],
		["query-escape-ending-superscript-two", `${first}&x=%0\u{b2}`],
		["query-escape-starting-circled-one", `${first}&x=%\u{2460}0`],
		["query-escape-ending-circled-one", `${first}&x=%0\u{2460}`],
		// The %uXXXX form JavaScript's unescape reads.
		["query-unicode-escape", `${first}&x=%u0041`],
		["query-backslash", `${first}&x=a\\b`],
		["query-angle-bracket", `${first}&x=<`],
		// The other visible characters RFC 3986 leaves out of a query, one in each.
		["query-angle-bracket-close", `${first}&x=>`],
		["query-quote", `${first}&x="`],
		["query-bracket", `${first}&x=[`],
		["query-bracket-close", `${first}&x=]`],
		["query-brace", `${first}&x={`],
		["query-brace-close", `${first}&x=}`],
		["query-pipe", `${first}&x=|`],
		["query-caret", `${first}&x=^`],
		["query-backtick", `${first}&x=\``],
		["scheme-relative", at("//auth.openai.com")],
		["leading-space", ` ${first}`],
		["number", 1],
		["null", null],
	] as const)
		url(label, value, false);
	// Forms a URL parser rewrites to exactly the issuer's endpoint: the rule reads the raw text.
	for (const [label, value] of [
		["scheme-backslashes", at("https:\\\\auth.openai.com")],
		["scheme-no-slashes", at("https:auth.openai.com")],
		["scheme-one-slash", at("https:/auth.openai.com")],
		["scheme-three-slashes", at("https:///auth.openai.com")],
		["authority-tab", at("https://auth.open\tai.com")],
		["path-line-feed", `${origin}/api/accounts/auth\norize?${query}`],
		["path-dot-segment", `${origin}/api/accounts/x/../authorize?${query}`],
		["path-single-dot", `${origin}/api/accounts/./authorize?${query}`],
		["path-encoded-dot-segment", `${origin}/api/accounts/x/%2e%2e/authorize?${query}`],
		["path-backslash", `${origin}/api/accounts\\authorize?${query}`],
		["host-percent-encoded", at("https://auth%2Eopenai.com")],
		["host-ideographic-dot", at("https://auth\u3002openai.com")],
		["host-fullwidth", at("https://\uff41\uff55\uff54\uff48.openai.com")],
		["port-empty", at("https://auth.openai.com:")],
	] as const) {
		const parsed = new URL(value);
		if (parsed.origin !== origin || parsed.pathname !== values.authorizationPath)
			throw Error(`url-${label} isn't rewritten to the issuer's endpoint`);
		url(label, value, false);
	}
	// Alone in either place of an escape: the tab, each visible ASCII character that isn't a hex
	// digit and each decimal digit outside ASCII in the Basic Multilingual Plane, so a class that
	// takes any one of them fails a case. An escape written above keeps its name.
	const written = new Set(cases.map(({ value }) => value));
	for (let code = 0; code <= 0xffff; code++) {
		const char = String.fromCharCode(code);
		const other =
			char === "\t" ||
			(char >= "!" && char <= "~" && !/[0-9A-Fa-f]/.test(char)) ||
			(char > "~" && /\p{Nd}/u.test(char));
		if (!other) continue;
		const name = `u${code.toString(16).padStart(4, "0")}`;
		for (const [place, form] of [
			["starting", `%${char}0`],
			["ending", `%0${char}`],
		] as const) {
			const value = `${first}&x=${form}`;
			if (!written.has(value)) url(`query-escape-${place}-${name}`, value, false);
		}
	}
	answer("first-sign-in", base, true);
	answer("returning-sign-in", { ...base, authorizationUrl: returning }, true);
	answer("remaining-zero", { ...base, remainingMs: 0 }, true);
	for (const [label, value] of [
		["unknown-member", { ...base, state: token("state") }],
		["missing-id", without(base, "id")],
		["missing-url", without(base, "authorizationUrl")],
		["missing-expires-at", without(base, "expiresAt")],
		["missing-remaining", without(base, "remainingMs")],
		["id-lower-case", { ...base, id: op.toLowerCase() }],
		["id-8", { ...base, id: `8${op.slice(1)}` }],
		["url-other-origin", { ...base, authorizationUrl: at("https://auth.example.test") }],
		["url-subdomain", { ...base, authorizationUrl: at("https://evil.auth.openai.com") }],
		["url-host-parent", { ...base, authorizationUrl: at("https://openai.com") }],
		["url-scheme-web-handler", { ...base, authorizationUrl: at("web+https://auth.openai.com") }],
		["expires-at-unsafe", { ...base, expiresAt: 2 ** 53 }],
		["expires-at-negative", { ...base, expiresAt: -1 }],
		["expires-at-fraction", { ...base, expiresAt: 1.5 }],
		["expires-at-string", { ...base, expiresAt: "0" }],
		["remaining-negative", { ...base, remainingMs: -1 }],
		["remaining-fraction", { ...base, remainingMs: 1.5 }],
		["remaining-600001", { ...base, remainingMs: 600001 }],
		["array", Object.values(base)],
		["null", null],
	] as const)
		answer(label, value, false);
	const received = (label: string, fields: ObjectValue, valid: boolean): void => {
		cases.push({ id: `response-${label}`, action: "response", route: route.id, ...fields, valid });
	};
	received("received", { receivedHex: hex(canonicalize(base)) }, true);
	received("received-repeated-id", { receivedHex: hex(repeated("id")) }, false);
	received("received-repeated-url", { receivedHex: hex(repeated("authorizationUrl")) }, false);
	for (const length of [16384, 16385])
		received(`received-${length}`, { value: base, padToBytes: length }, length === 16384);
	// The answer read for the operation the desktop asked about: only that operation's id passes.
	for (const [label, opId] of [
		["own", op],
		["other", "01JAZ3W3B6Q8M2V0G5T9K4X7RM"],
		["lower-case", op.toLowerCase()],
	] as const)
		cases.push({
			id: `answer-for-op-${label}`,
			action: "answer-for-op",
			route: route.id,
			opId,
			receivedHex: hex(canonicalize(base)),
			valid: opId === op,
		});
	return cases;
}

function errorCases(): SiwcCase[] {
	const cases: SiwcCase[] = [];
	const add = (label: string, fields: ObjectValue, status: number, valid: boolean): void => {
		cases.push({ id: `error-${label}`, action: "error", ...fields, status, valid });
	};
	for (const [code, status] of Object.entries(codes))
		add(code.toLowerCase().replaceAll("_", "-"), { value: { code } }, status, true);
	for (const [label, value, status] of [
		["stale-404", { code: "STALE" }, 404],
		["port-in-use-403", { code: "PORT_IN_USE" }, 403],
		["forbidden-404", { code: "FORBIDDEN" }, 404],
		["transfer-refused", { code: "TRANSFER_REFUSED" }, 403],
		["pin-invalid", { code: "PIN_INVALID" }, 403],
		["lower-case", { code: "stale" }, 409],
		["empty", { code: "" }, 400],
		["unknown-member", { code: "STALE", detail: "x" }, 409],
		["numeric", { code: 409 }, 409],
		["missing-code", {}, 400],
	] as const)
		add(label, { value }, status, false);
	add("received", { receivedHex: hex('{"code":"STALE"}') }, 409, true);
	add(
		"received-repeated-code",
		{ receivedHex: hex('{"code":"STALE","code":"STALE"}') },
		409,
		false,
	);
	for (const length of [1024, 1025])
		add(
			`received-${length}`,
			{ value: { code: "STALE" }, padToBytes: length },
			409,
			length === 1024,
		);
	// The error form alone, with no status: exactly the closed codes.
	const schema = (label: string, code: string, valid: boolean): void => {
		cases.push({
			id: `error-schema-${label}`,
			action: "schema",
			schema: "SiwcL2Error",
			value: { code },
			valid,
		});
	};
	for (const code of Object.keys(codes))
		schema(code.toLowerCase().replaceAll("_", "-"), code, true);
	for (const [label, code] of [
		["transfer-refused", "TRANSFER_REFUSED"],
		["pin-invalid", "PIN_INVALID"],
		["lower-case", "stale"],
		["empty", ""],
		["prefix", "STAL"],
	] as const)
		schema(label, code, false);
	return cases;
}

export function generate(): SiwcVectorFile[] {
	const files: SiwcVectorFile[] = [
		{
			path: "siwc-l2/routes.json",
			content: {
				format,
				description:
					"The hub's one sign-in call from the desktop and its admission: a confirmed admin device that approved the connect operation <id> reads its authorization. Each admission case gives its answer (admit, FORBIDDEN or NOT_FOUND); cap, request and response cases give valid. present: false is an absent body; receivedHex is a received body.",
				routes: [route],
				cases: routeCases(),
			},
		},
		{
			path: "siwc-l2/authorization.json",
			content: {
				format,
				description:
					"The authorization answer and its URL rule: https on exactly the issuer's host and authorization path, no userinfo or fragment, and a non-empty RFC 3986 query, in at most 8,192 characters, read as raw text, so a form that a URL parser rewrites to that endpoint is refused. receivedHex is a received answer; padToBytes appends legal JSON whitespace to the value's JSON; an answer-for-op case reads the received answer for the operation opId, which passes only with that operation's id.",
				cases: authorizationCases(),
			},
		},
		{
			path: "siwc-l2/codes.json",
			content: {
				format,
				description:
					"The closed error set of the sign-in call, each code with its status, in at most 1 KiB. error cases check a value or received bytes with a status; schema cases check the SiwcL2Error form alone. padToBytes appends legal JSON whitespace to the value's JSON.",
				codes,
				cases: errorCases(),
			},
		},
		{
			path: "siwc-l2/values.json",
			content: {
				format,
				description:
					"The sign-in's fixed values: the issuer and its host, the authorization path, the API origin, host and resource, the scopes and the plan scope, the registration client, the agent name, the loopback callback, the attempt window and the URL cap.",
				values,
			},
		},
	];
	const ids = files.flatMap(({ content }) =>
		((content.cases ?? []) as SiwcCase[]).map((item) => item.id),
	);
	if (new Set(ids).size !== ids.length) throw Error("duplicate sign-in vector id");
	return files;
}
