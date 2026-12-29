import type { VectorFile } from "../../vectors.ts";
import { badAddresses } from "../pairing.ts";
import { SNAPSHOT_IDS } from "../snapshot.ts";
import { adminFixture, adminSubject } from "./admin.ts";
import type { ApiCase } from "./cases.ts";
import { presets } from "./catalogue.ts";

type ObjectValue = Record<string, unknown>;
const id = SNAPSHOT_IDS;
const kind = "tool.secret-set";
const route = "operation-secret";
export const SECRET = "DYTEST-secret-canary-5c1e";

export function secretCases(): ApiCase[] {
	const cases: ApiCase[] = [];
	const add = (name: string, action: string, fields: ObjectValue, valid = false): void => {
		cases.push({ id: `secret-${name}`, action, ...fields, valid });
	};
	const schema = (name: string, schemaName: string, value: unknown, valid: boolean): void =>
		add(name, "schema", { schema: schemaName, value }, valid);

	// The body holds one secret of visible ASCII, taken as it is or refused.
	const printable = String.fromCharCode(...Array.from({ length: 94 }, (_, at) => 0x21 + at));
	for (const [label, secret, valid] of [
		["one-character", "x", true],
		["printable", printable, true],
		["8192", "x".repeat(8192), true],
		["8192-escaped", "\\".repeat(8192), true],
		["empty", "", false],
		["8193", "x".repeat(8193), false],
		["space-only", " ", false],
		["leading-space", ` ${SECRET}`, false],
		["inner-space", "DYTEST secret", false],
		["trailing-space", `${SECRET} `, false],
		["trailing-line-feed", `${SECRET}\n`, false],
		["trailing-carriage-return", `${SECRET}\r`, false],
		["trailing-line-separator", `${SECRET}\u2028`, false],
		["tab", `${SECRET}\t`, false],
		["nul", `${SECRET}\u0000`, false],
		["delete", `${SECRET}\u007f`, false],
		["accented", `${SECRET}\u00e9`, false],
		["fullwidth", "\uff24\uff39", false],
		["zero-width-space", `${SECRET}\u200b`, false],
		["null", null, false],
		["number", 5, false],
		["array", [SECRET], false],
		["object", { value: SECRET }, false],
	] as const)
		add(`request-${label}`, "request", { route, value: { secret } }, valid);
	for (const [label, value] of [
		["missing", {}],
		["other-name", { token: SECRET }],
		["operation-id", { secret: SECRET, id: id.op }],
		["kind", { secret: SECRET, kind }],
		["pin", { secret: SECRET, pin: "123456" }],
		["two-secrets", { secret: SECRET, secret2: SECRET }],
		["positional", [SECRET]],
		["bare", SECRET],
		["null-body", null],
	] as const)
		add(`request-${label}`, "request", { route, value });
	for (const [label, text, valid] of [
		["escape", `{"secret":"DYTEST\\u002dsecret"}`, true],
		["escaped-line-feed", `{"secret":"${SECRET}\\n"}`, false],
		["duplicate-conflicting", `{"secret":"${SECRET}","secret":"DYTEST-other"}`, false],
		["duplicate-identical", `{"secret":"${SECRET}","secret":"${SECRET}"}`, false],
		["duplicate-escaped", `{"secret":"${SECRET}","\\u0073ecret":"DYTEST-other"}`, false],
		["trailing-text", `{"secret":"${SECRET}"}x`, false],
		["empty-body", "", false],
	] as const)
		add(
			`request-received-${label}`,
			"request",
			{ route, receivedHex: Buffer.from(text).toString("hex") },
			valid,
		);
	add("request-absent", "request", { route, present: false });

	// The answer names the operation and nothing about its secret.
	for (const [label, value] of [
		["secret", { id: id.op, secret: SECRET }],
		["hint", { id: id.op, hint: SECRET.slice(-4) }],
		["length", { id: id.op, length: SECRET.length }],
		["kind", { id: id.op, kind }],
		["missing-id", {}],
		["lower-case-id", { id: id.op.toLowerCase() }],
	] as const)
		add(`response-${label}`, "response", { route, value });

	const peer = {
		role: "device",
		known: true,
		revoked: false,
		epoch: 1,
		confirmedEpoch: 1,
		capabilities: presets.desktop,
		sidecarClaim: false,
		bootstrapDone: false,
	};
	for (const [label, capabilities, valid] of [
		["desktop", presets.desktop, true],
		["admin-only", ["admin"], true],
		["approve-only", ["approve"], false],
		["without-admin", ["read", "draft", "organize", "approve"], false],
		["mobile", presets.mobile, false],
		["cli", presets.cli, false],
	] as const)
		add(`access-${label}`, "access", { route, peer: { ...peer, capabilities } }, valid);

	// The subject: each case as the named schema, and in a review and statement that both carry its
	// own digest, so only the subject's rules decide.
	const base = adminSubject("secret-set");
	const subject = (label: string, value: unknown, valid: boolean): void => {
		schema(`subject-${label}`, "AdminSecretSetSubject", value, valid);
		add(`challenge-${label}`, "challenge", adminFixture(kind, value), valid);
	};
	for (const [label, change] of [
		["replace", { intent: "replace" }],
		["revision-max-safe", { configurationRevision: Number.MAX_SAFE_INTEGER }],
		["plugin-scoped", { pluginId: "@draftyak/ai-provider.v1_2" }],
		["plugin-scope-characters", { pluginId: "@0draft-yak.v1_2/0" }],
		["plugin-64", { pluginId: `a${"-".repeat(63)}` }],
		["name-64", { providerName: "x".repeat(64) }],
		["name-unicode", { providerName: "B\u00fcro \u6771\u4eac" }],
		["messages", { profile: "messages-api-v1", endpoint: "https://api.example.test/v1/messages" }],
		[
			"responses",
			{ profile: "responses-api-v1", endpoint: "https://api.example.test/v1/responses" },
		],
	] as const)
		subject(label, { ...base, ...change }, true);
	for (const member of Object.keys(base)) {
		const { [member]: _, ...missing } = base;
		subject(`missing-${member}`, missing, false);
	}
	for (const member of ["secret", "apiKey", "key", "token", "credential", "secretSha256", "model"])
		subject(`extra-${member}`, { ...base, [member]: SECRET }, false);
	for (const [label, change] of [
		["version-2", { v: 2 }],
		["version-string", { v: "1" }],
		["intent-remove", { intent: "remove" }],
		["intent-upper-case", { intent: "SET" }],
		["intent-map", { intent: { set: null } }],
		["instance-lower-case", { instanceId: id.candidate.toLowerCase() }],
		["instance-null", { instanceId: null }],
		["revision-zero", { configurationRevision: 0 }],
		["revision-negative", { configurationRevision: -1 }],
		["revision-fraction", { configurationRevision: 1.5 }],
		["revision-unsafe", { configurationRevision: 2 ** 53 }],
		["revision-string", { configurationRevision: "1" }],
		["plugin-empty", { pluginId: "" }],
		["plugin-65", { pluginId: "a".repeat(65) }],
		["plugin-upper-case", { pluginId: "AI" }],
		["plugin-leading-dot", { pluginId: ".ai" }],
		["plugin-scope-only", { pluginId: "@draftyak" }],
		["plugin-scope-leading-dot", { pluginId: "@.draftyak/ai" }],
		["plugin-scope-leading-hyphen", { pluginId: "@-draftyak/ai" }],
		["plugin-scope-upper-case", { pluginId: "@draftYak/ai" }],
		["plugin-scoped-leading-dot", { pluginId: "@draftyak/.ai" }],
		["plugin-scoped-leading-hyphen", { pluginId: "@draftyak/-ai" }],
		["plugin-empty-scope", { pluginId: "@/ai" }],
		["plugin-empty-name", { pluginId: "@draftyak/" }],
		["plugin-unscoped-slash", { pluginId: "draftyak/ai" }],
		["plugin-two-slashes", { pluginId: "@draftyak/ai/x" }],
		["plugin-space", { pluginId: "ai provider" }],
		["plugin-line-feed", { pluginId: "ai\n" }],
		["plugin-accented", { pluginId: "a\u00ef" }],
		["name-empty", { providerName: "" }],
		["name-65", { providerName: "x".repeat(65) }],
		["name-trailing-space", { providerName: "Provider " }],
		["name-line-feed", { providerName: "Pro\nvider" }],
		["name-hidden", { providerName: "Pro\u200bvider" }],
		["name-bidi-override", { providerName: "Pro\u202evider" }],
		["profile-plan", { profile: "responses-plan-v1" }],
		["profile-unknown", { profile: "messages-api-v2" }],
		["profile-upper-case", { profile: "MESSAGES-API-V1" }],
		["profile-map", { profile: { "messages-api-v1": null } }],
		["endpoint-null", { endpoint: null }],
		["endpoint-array", { endpoint: [base.endpoint] }],
		// Only the scheme is wrong: the same endpoint with https passes.
		["endpoint-without-tls", { endpoint: "http://api.example.test/v1/chat/completions" }],
		["endpoint-loopback-without-tls", { endpoint: "http://127.0.0.1:11434/v1/messages" }],
	] as const)
		subject(label, { ...base, ...change }, false);
	subject("positional", Object.values(base), false);
	subject("bare", SECRET, false);

	// Where the key will be sent, in one form with https and without user information, an escape, a
	// query or a fragment. A key in the path can't be told from a path.
	const endpoint = (label: string, value: string, valid: boolean): void =>
		schema(`endpoint-${label}`, "AdminSecretSetSubject", { ...base, endpoint: value }, valid);
	const https = "https://api.example.test";
	for (const [label, value] of [
		["root", `${https}/`],
		["port", `${https}:8443/v1`],
		["port-65535", `${https}:65535/v1`],
		["https-port-80", `${https}:80/v1`],
		["label-63", `https://${"a".repeat(63)}.example/v1`],
		["name-253", `https://${"a.".repeat(125)}abc/v1`],
		["punycode", "https://xn--bcher-kva.example/v1"],
		["path-characters", `${https}/-._~!$&'()*+,;=:@/A0`],
		["path-empty-segment", `${https}//v1`],
		["path-three-dots", `${https}/.../v1`],
		["path-leading-dot", `${https}/.v1/..v1/v1..`],
		["2048", `${https}/`.padEnd(2048, "a")],
	] as const)
		endpoint(label, value, true);
	// Without TLS anyone on the way could read the key, so the same address is refused with http,
	// on the owner's own machine and network too.
	for (const [label, address] of [
		["public", "api.example.test/v1"],
		["loopback", "127.0.0.1:1234/v1/chat/completions"],
		["localhost", "localhost:8080/api/chat"],
		["lan", "192.168.1.20:8000/v1/chat/completions"],
		["private-10", "10.0.0.5:8000/v1"],
		["private-172", "172.16.0.5:8000/v1"],
		["ipv4-lowest", "1.0.0.0/v1"],
		["ipv4-highest", "223.255.255.255/v1"],
		["ipv6-loopback", "[::1]:11434/api/chat"],
		["ipv6-in-full", "[2001:2:3:4:5:6:7:8]/v1"],
		["ipv6-single-zero-group", "[2001:0:3:4:5:6:7:8]/v1"],
		["ipv6-shortened", "[fd7a:115c:a1e0::1]:8080/v1"],
		["ipv6-first-run-shortened", "[2001::4:5:0:0:8]/v1"],
		["ipv6-lowest", "[100::]/v1"],
		["ipv6-highest", "[feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff]/v1"],
		["label-starts-with-0x", "x0.0xg:8080/v1"],
		["label-starts-with-digit", "3090box:11434/v1"],
	] as const) {
		endpoint(label, `https://${address}`, true);
		endpoint(`${label}-without-tls`, `http://${address}`, false);
	}
	for (const [label, value] of [
		["empty", ""],
		["2049", `${https}/`.padEnd(2049, "a")],
		["no-scheme", "api.example.test/v1"],
		["scheme-relative", "//api.example.test/v1"],
		["scheme-upper-case", "HTTPS://api.example.test/v1"],
		["scheme-http-upper-case", "HTTP://api.example.test/v1"],
		["scheme-ftp", "ftp://api.example.test/v1"],
		["scheme-websocket", "wss://api.example.test/v1"],
		["one-slash", "https:/api.example.test/v1"],
		["three-slashes", "https:///api.example.test/v1"],
		["no-host", "https:///v1"],
		["no-path", https],
		["userinfo", "https://owner@api.example.test/v1"],
		["userinfo-password", `https://owner:${SECRET}@api.example.test/v1`],
		["userinfo-empty", "https://@api.example.test/v1"],
		["query", `${https}/v1?key=${SECRET}`],
		["query-empty", `${https}/v1?`],
		["query-without-path", `${https}?key=${SECRET}`],
		["fragment", `${https}/v1#${SECRET}`],
		["fragment-empty", `${https}/v1#`],
		["http-port-443", "http://api.example.test:443/v1"],
		["port-standard-https", `${https}:443/v1`],
		["port-standard-http", "http://api.example.test:80/v1"],
		["port-empty", `${https}:/v1`],
		["port-0", `${https}:0/v1`],
		["port-65536", `${https}:65536/v1`],
		["port-100000", `${https}:100000/v1`],
		["port-leading-zero", `${https}:08443/v1`],
		["port-sign", `${https}:+8443/v1`],
		["two-ports", `${https}:80:443/v1`],
		["ipv6-leading-zero-port", "https://[::1]:0443/v1"],
		["ipv6-text-after-bracket", "https://[::1]x/v1"],
		["ipv6-not-shortened", "https://[0:0:0:0:0:0:0:1]:11434/api/chat"],
		["ipv6-partly-shortened", "https://[0::1]:11434/api/chat"],
		["ipv6-leading-zeros", "https://[::0001]:11434/api/chat"],
		["ipv6-leading-zero", "https://[2001:0db8::1]/v1"],
		["ipv6-shortened-single-group", "https://[2001::3:4:5:6:7:8]/v1"],
		["ipv6-second-run-shortened", "https://[2001:0:0:4:5::8]/v1"],
		["ipv6-shorter-run-shortened", "https://[2001:0:0:0:5::8]/v1"],
		["ipv6-mapped-groups", "https://[::ffff:7f00:1]:11434/api/chat"],
		["ipv6-nat64", "https://[64:ff9b::7f00:1]:11434/api/chat"],
		["ipv6-reserved", "https://[1:2:3:4:5:6:7:8]/v1"],
		["ipv6-next-to-loopback", "https://[::2]/v1"],
		["ipv6-reserved-highest", "https://[ff:ffff:ffff:ffff:ffff:ffff:ffff:ffff]/v1"],
		["ipv6-multicast-lowest", "https://[ff00::]/v1"],
		["ipv4-shorthand", "https://127.1/v1"],
		["ipv4-as-number", "https://2130706433/v1"],
		["ipv4-octal", "https://0177.0.0.1/v1"],
		["host-underscore", "https://my_host/v1"],
		["host-escape", "https://api%2eexample.test/v1"],
		["host-accented", "https://b\u00fccher.example/v1"],
		["host-fullwidth-dot", "https://api\uff0eexample.test/v1"],
		["host-empty-label", "https://api..example.test/v1"],
		["host-backslash", "https://api.example.test\\@other.test/v1"],
		["path-dot", `${https}/./v1`],
		["path-dot-dot", `${https}/v1/../v2`],
		["path-last-dot", `${https}/v1/.`],
		["path-last-dot-dot", `${https}/v1/..`],
		["path-escape", `${https}/v1%2fmessages`],
		["path-escaped-dots", `${https}/v1/%2e%2e/v2`],
		["path-backslash", `${https}/v1\\messages`],
		["path-space", `${https}/v1/chat completions`],
		["path-braces", `${https}/{version}/messages`],
		["path-accented", `${https}/v1/\u00e9`],
		["leading-space", ` ${https}/v1`],
		["trailing-space", `${https}/v1 `],
		["trailing-line-feed", `${https}/v1\n`],
		["line-feed-in-host", "https://api.example\n.test/v1"],
		["tab-in-scheme", "ht\ttps://api.example.test/v1"],
	] as const)
		endpoint(label, value, false);
	// Pairing v1 refuses these addresses, so an endpoint refuses them too. Two are refused there for
	// what an endpoint may have: no port, and a path.
	for (const [label, address] of badAddresses)
		if (label !== "no-port" && label !== "path")
			endpoint(`address-${label}`, `https://${address}/v1`, false);

	// The review shows another record, with its own digest, than the one the statement signs.
	const original = adminFixture(kind);
	for (const [member, value] of [
		["intent", "replace"],
		["instanceId", id.author],
		["configurationRevision", 2],
		["pluginId", "ai-messages-api"],
		["providerName", "DYTEST other"],
		["endpoint", "https://api.example.test/v2/chat/completions"],
		["profile", "messages-api-v1"],
	] as const) {
		const { review } = adminFixture(kind, { ...base, [member]: value });
		schema(`stale-review-${member}`, "OperationReview", review, true);
		add(`stale-${member}`, "challenge", { ...original, review });
	}
	const review = original.review as ObjectValue;
	add("review-with-secret", "response", {
		route: "operation-review",
		value: { ...review, secret: SECRET },
	});
	add(
		"review-received-integral-numbers",
		"response",
		{
			route: "operation-review",
			receivedHex: Buffer.from(
				JSON.stringify(review)
					.replace('"v":1,', '"v":1.0,')
					.replace('"configurationRevision":1,', '"configurationRevision":1e0,'),
			).toString("hex"),
		},
		true,
	);

	for (const [label, ids, valid] of [
		["exact", [id.candidate], true],
		["duplicate", [id.candidate, id.candidate], false],
		["lower-case", [id.candidate.toLowerCase()], false],
	] as const)
		schema(`operation-request-${label}`, "OperationRequest", { kind, ids }, valid);
	schema(
		"operation-request-with-secret",
		"OperationRequest",
		{ kind, ids: [id.candidate], secret: SECRET },
		false,
	);

	if (new Set(cases.map((value) => value.id)).size !== cases.length)
		throw Error("duplicate secret vector id");
	return cases;
}

export const generate = (): VectorFile[] => [
	{
		path: "device-api/secret.json",
		content: {
			format: "draftyak.vectors.device-api.v1",
			description:
				"The secret a pending operation takes once, and the tool.secret-set subject for an AI provider's API key: the body's one form, an answer of ids only, the subject's members and endpoint form, and a review that doesn't match the signed digest. Every secret is synthetic.",
			cases: secretCases(),
		},
	},
];
