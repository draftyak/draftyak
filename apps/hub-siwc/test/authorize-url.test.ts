import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { expect, it } from "vitest";
import { checkSiwcAuthorizationUrl } from "../../../packages/protocol-siwc/src/siwc-l2.ts";
import {
	buildSiwcAuthorizationUrl,
	newSiwcAttempt,
	type SiwcAuthorizationRequest,
} from "../src/authorize-url.ts";
import { SiwcSignInError } from "../src/sign-in-error.ts";

const vectors = JSON.parse(
	readFileSync(
		new URL(
			"../../../packages/protocol-siwc/spec/vectors/siwc-l2/authorization.json",
			import.meta.url,
		),
		"utf8",
	),
) as { cases: { id: string; value?: unknown }[] };
const vector = (id: string): string => {
	const value = vectors.cases.find((entry) => entry.id === id)?.value;
	if (typeof value !== "string") throw new Error(`no vector ${id}`);
	return value;
};

const ENDPOINT = "https://auth.openai.com/api/accounts/authorize";
const HOST_ID = "urn:uuid:00000000-0000-4000-8000-000000000001";
const ATTEMPT = {
	state: "state-test-00000000000000000000000000000000",
	nonce: "nonce-test-00000000000000000000000000000000",
	verifier: "verifier-test-000000000000000000000000000000",
	challenge: "challenge-test-0000000000000000000000000000",
};
const REDIRECT = "http://127.0.0.1:1455/auth/callback";
const FIRST: SiwcAuthorizationRequest = {
	endpoint: ENDPOINT,
	registration: [
		["client_id", "dynamic_agent_client"],
		["agent_name_hint", "DraftYak"],
		["ext_agent_host_id", HOST_ID],
	],
	redirectUri: REDIRECT,
	attempt: ATTEMPT,
	prompt: false,
};
const RETURNING: SiwcAuthorizationRequest = {
	...FIRST,
	registration: [
		["client_id", "client-test-0001"],
		["ext_agent_host_id", HOST_ID],
		["id_token_hint", "hint-test-0001"],
		["login_hint", "owner@example.test"],
	],
	prompt: true,
};

function refusal(request: SiwcAuthorizationRequest): string | undefined {
	try {
		buildSiwcAuthorizationUrl(request);
	} catch (error) {
		expect(error).toBeInstanceOf(SiwcSignInError);
		expect((error as SiwcSignInError).code).toBe("SIGN_IN_FAILED");
		return (error as SiwcSignInError).facts.detail;
	}
	throw new Error("not refused");
}

it("A fresh attempt", () => {
	const seen = new Set<string>();
	for (let round = 0; round < 4; round++) {
		const attempt = newSiwcAttempt();
		for (const value of [attempt.state, attempt.nonce, attempt.verifier, attempt.challenge]) {
			expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
			expect(seen.has(value)).toBe(false);
			seen.add(value);
		}
		expect(attempt.challenge).toBe(
			createHash("sha256").update(attempt.verifier).digest("base64url"),
		);
	}
});

it("Golden: a first sign-in", () => {
	expect(buildSiwcAuthorizationUrl(FIRST)).toBe(vector("url-first-sign-in"));
});

it("Golden: a returning sign-in in the approval window", () => {
	const url = buildSiwcAuthorizationUrl(RETURNING);
	expect(url).toBe(vector("url-returning-sign-in"));
	expect(url.endsWith("&prompt=consent")).toBe(true);
	expect(url.match(/prompt=/g)).toHaveLength(1);
});

it("The CLI path leaves the hint out", () => {
	const cli = {
		...RETURNING,
		registration: RETURNING.registration.filter(([name]) => name !== "id_token_hint"),
	};
	expect(buildSiwcAuthorizationUrl(cli)).toBe(
		vector("url-returning-sign-in").replace("&id_token_hint=hint-test-0001", ""),
	);
});

it("prompt=consent only when asked", () => {
	const quiet = buildSiwcAuthorizationUrl({ ...RETURNING, prompt: false });
	expect(quiet).not.toContain("prompt");
	expect(quiet).toBe(vector("url-returning-sign-in").replace("&prompt=consent", ""));
	expect(buildSiwcAuthorizationUrl(FIRST)).not.toContain("prompt");
	expect(buildSiwcAuthorizationUrl({ ...FIRST, prompt: true }).endsWith("&prompt=consent")).toBe(
		true,
	);
	for (const prompt of ["consent", "force_reconsent", 1, undefined])
		expect(refusal({ ...FIRST, prompt: prompt as unknown as boolean })).toBe("malformed");
	expect(
		refusal({ ...FIRST, registration: [...FIRST.registration, ["force_reconsent", "true"]] }),
	).toBe("malformed");
	for (const request of [FIRST, RETURNING, { ...RETURNING, prompt: false }])
		expect(buildSiwcAuthorizationUrl(request)).not.toContain("force_reconsent");
});

it("An over-long URL drops the hint", () => {
	const hint = `h.${"i".repeat(8_000)}.t`;
	const long = {
		...RETURNING,
		registration: RETURNING.registration.map(
			([name, value]) => [name, name === "id_token_hint" ? hint : value] as const,
		),
	};
	const url = buildSiwcAuthorizationUrl(long);
	expect(url).not.toContain("id_token_hint");
	expect(url).toBe(vector("url-returning-sign-in").replace("&id_token_hint=hint-test-0001", ""));
	expect(url.length).toBeLessThanOrEqual(8_192);
	const kept = `h.${"i".repeat(7_000)}.t`;
	const fits = buildSiwcAuthorizationUrl({
		...RETURNING,
		registration: RETURNING.registration.map(
			([name, value]) => [name, name === "id_token_hint" ? kept : value] as const,
		),
	});
	expect(fits).toContain(`id_token_hint=${kept}`);
	const account = `${"a".repeat(8_200)}@example.test`;
	expect(
		refusal({
			...long,
			registration: long.registration.map(
				([name, value]) => [name, name === "login_hint" ? account : value] as const,
			),
		}),
	).toBe("authorization url");
});

it("Refused inputs", () => {
	const [client, name, host] = FIRST.registration as [
		readonly [string, string],
		readonly [string, string],
		readonly [string, string],
	];
	for (const registration of [
		[name, client, host],
		[client, host, name],
		[client, name, host, host],
		[client, client, name, host],
		[client, name, host, ["scope", "openid"]],
		[client, name, host, ["prompt", "consent"]],
		[name, host],
		[host],
		[],
		[client, name],
		[client, name, host, ["login_hint", ""]],
		[client, name, host, ["login_hint"]],
	])
		expect(refusal({ ...FIRST, registration: registration as unknown as [string, string][] })).toBe(
			"malformed",
		);
	for (const bad of [
		"urn:uuid:00000000-0000-4000-8000-00000000000A",
		"urn:uuid:00000000-0000-1000-8000-000000000001",
		"urn:uuid:00000000-0000-4000-c000-000000000001",
		"00000000-0000-4000-8000-000000000001",
		"URN:UUID:00000000-0000-4000-8000-000000000001",
	])
		expect(refusal({ ...FIRST, registration: [client, name, ["ext_agent_host_id", bad]] })).toBe(
			"malformed",
		);
	for (const endpoint of [
		"https://auth.openai.com/api/accounts/other",
		"http://auth.openai.com/api/accounts/authorize",
		"https://auth.openai.com:8443/api/accounts/authorize",
		"https://other.example/api/accounts/authorize",
		"https://auth.openai.com/api/accounts/authorize#x",
		"https://AUTH.openai.com/api/accounts/authorize",
		"https://user@auth.openai.com/api/accounts/authorize",
		"not a url",
	]) {
		expect(checkSiwcAuthorizationUrl(`${endpoint}?a=b`)).toBe(false);
		expect(refusal({ ...FIRST, endpoint })).toBe("authorization url");
	}
	expect(refusal({ ...FIRST, endpoint: `${ENDPOINT}?client_id=other` })).toBe("authorization url");
	for (const redirectUri of [
		"http://localhost:1455/auth/callback",
		"http://127.0.0.1:1455/auth/callback/",
		"http://127.0.0.1:70000/auth/callback",
		"https://127.0.0.1:1455/auth/callback",
	])
		expect(refusal({ ...FIRST, redirectUri })).toBe("malformed");
	expect(refusal({ ...FIRST, attempt: { ...ATTEMPT, state: "short" } })).toBe("malformed");
	expect(refusal({ ...FIRST, attempt: { ...ATTEMPT, nonce: `${"n".repeat(42)} ` } })).toBe(
		"malformed",
	);
	for (const challenge of ["short", undefined, `${"c".repeat(42)} `, "c".repeat(129)])
		expect(
			refusal({ ...FIRST, attempt: { ...ATTEMPT, challenge: challenge as unknown as string } }),
		).toBe("malformed");
});

it("Refusals hold no attempt value or URL", () => {
	const hint = `h.${"i".repeat(8_000)}.t`;
	const account = `${"a".repeat(8_200)}@example.test`;
	type Pairs = SiwcAuthorizationRequest["registration"];
	const [client, host, idHint, login] = RETURNING.registration as Pairs[number][];
	// One request for each of the builder's refusals, in the order the builder checks.
	const requests: SiwcAuthorizationRequest[] = [
		{ ...RETURNING, registration: "client_id=client-test-0001" as unknown as Pairs },
		{
			...RETURNING,
			registration: [client, host, [...(idHint ?? []), "x"], login] as unknown as Pairs,
		},
		{ ...RETURNING, registration: [...RETURNING.registration].reverse() },
		{
			...RETURNING,
			registration: [
				client,
				["ext_agent_host_id", "urn:uuid:not-a-host"],
				idHint,
				login,
			] as unknown as Pairs,
		},
		{ ...RETURNING, registration: [client, idHint, login] as unknown as Pairs },
		{ ...RETURNING, prompt: "consent" as unknown as boolean },
		{ ...RETURNING, redirectUri: "http://localhost:1455/auth/callback" },
		{ ...RETURNING, attempt: { ...ATTEMPT, challenge: "short" } },
		{ ...RETURNING, endpoint: `${ENDPOINT}#x` },
		{ ...RETURNING, endpoint: "https://AUTH.openai.com/api/accounts/authorize" },
		{ ...RETURNING, endpoint: "not a url" },
		{
			...RETURNING,
			registration: RETURNING.registration.map(
				([name, value]) =>
					[
						name,
						name === "id_token_hint" ? hint : name === "login_hint" ? account : value,
					] as const,
			),
		},
	];
	const details: unknown[] = [];
	for (const request of requests) {
		let error: unknown;
		try {
			buildSiwcAuthorizationUrl(request);
		} catch (thrown) {
			error = thrown;
		}
		expect(error).toBeInstanceOf(SiwcSignInError);
		details.push((error as SiwcSignInError).facts.detail);
		expect((error as Error).cause).toBeUndefined();
		const text = `${inspect(error, { depth: 4 })}\n${JSON.stringify(error)}`;
		for (const secret of [
			...Object.values(ATTEMPT),
			"hint-test-0001",
			hint,
			"owner@example.test",
			account,
			ENDPOINT,
		])
			expect(text).not.toContain(secret);
	}
	expect(details).toEqual([...Array(8).fill("malformed"), ...Array(4).fill("authorization url")]);
});
