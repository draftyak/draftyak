import { createHash } from "node:crypto";
import { checkGoogleAuthorizationUrl, checkOAuthState } from "@draftyak/protocol/oauth-relay";
import { describe, expect, it } from "vitest";
import {
	type AccountMode,
	authorizationUrl,
	createFlowProof,
	readCallback,
	readFlowClient,
	readProfileAddress,
	readTokenAnswer,
	requestedScopes,
	scopesAllowed,
} from "../../../src/channels/gmail/connection/google-oauth.ts";

const AUTH = "https://www.googleapis.com/auth/";
const LONG_EMAIL = `${AUTH}userinfo.email`;
const NEEDED: Readonly<Record<AccountMode, string>> = {
	full: `${AUTH}gmail.modify`,
	read_only: `${AUTH}gmail.readonly`,
};
const COMPANIONS: Readonly<Record<AccountMode, readonly string[]>> = {
	full: ["readonly", "metadata", "labels", "compose", "send", "insert"],
	read_only: ["metadata"],
};
const MODES: readonly AccountMode[] = ["full", "read_only"];
const STATE = Buffer.alloc(32, 7).toString("base64url");

describe.each(MODES)("scopes granted in %s mode", (mode) => {
	const exact = ["openid", LONG_EMAIL, NEEDED[mode]];
	const allowed = (...names: string[]): boolean => scopesAllowed(mode, names.join(" "));

	it("accepts what the hub asks for, in any order and under either email name", () => {
		expect(requestedScopes(mode)).toEqual(["openid", "email", NEEDED[mode]]);
		expect(allowed(...requestedScopes(mode))).toBe(true);
		expect(allowed(...exact)).toBe(true);
		expect(allowed(...exact.toReversed())).toBe(true);
		expect(allowed(...exact, "email", "openid")).toBe(true);
	});

	it.each(["openid", LONG_EMAIL, NEEDED[mode]])("refuses a grant without %s", (missing) => {
		expect(allowed(...exact.filter((name) => name !== missing))).toBe(false);
		const others = COMPANIONS[mode].map((name) => `${AUTH}gmail.${name}`);
		expect(allowed(...exact.filter((name) => name !== missing), ...others)).toBe(false);
	});

	it("accepts each narrower companion and all of them together", () => {
		const companions = COMPANIONS[mode].map((name) => `${AUTH}gmail.${name}`);
		for (const name of companions) expect(allowed(...exact, name)).toBe(true);
		expect(allowed(...exact, ...companions)).toBe(true);
	});

	it.each([
		"https://mail.google.com/",
		`${AUTH}gmail.settings.basic`,
		`${AUTH}gmail.settings.sharing`,
		`${AUTH}gmail.addons.current.message.readonly`,
		`${AUTH}gmail`,
		`${AUTH}gmail.Metadata`,
		`${AUTH}calendar`,
		`${AUTH}userinfo.profile`,
		"profile",
		"gmail.metadata",
	])("refuses the extra scope %s", (extra) => {
		expect(allowed(...exact, extra)).toBe(false);
	});

	it.each([
		"",
		" ",
		` ${exact.join(" ")}`,
		`${exact.join(" ")} `,
		exact.join("  "),
		exact.join("\t"),
		exact.join(","),
		`${exact.join(" ")}\n`,
		`${exact.join(" ")} ${"x".repeat(4096)}`,
		exact,
		null,
		undefined,
	])("refuses a malformed scope list %#", (granted) => {
		expect(scopesAllowed(mode, granted)).toBe(false);
	});
});

it("refuses every wider Gmail scope in read-only mode", () => {
	const exact = `openid ${LONG_EMAIL} ${NEEDED.read_only}`;
	for (const name of ["modify", "labels", "compose", "send", "insert"])
		expect(scopesAllowed("read_only", `${exact} ${AUTH}gmail.${name}`)).toBe(false);
});

describe("authorization URL", () => {
	const redirectUri = "http://127.0.0.1:54321/oauth/google/callback";

	it.each(MODES)("binds the client, callback, state and S256 challenge in %s mode", (mode) => {
		const proof = createFlowProof();
		const url = authorizationUrl({ clientId: "DYTEST client&x=1", redirectUri, mode, proof });
		expect(checkGoogleAuthorizationUrl(url)).toBe(true);
		const parsed = new URL(url);
		expect(`${parsed.origin}${parsed.pathname}`).toBe(
			"https://accounts.google.com/o/oauth2/v2/auth",
		);
		expect(Object.fromEntries(parsed.searchParams)).toEqual({
			client_id: "DYTEST client&x=1",
			redirect_uri: redirectUri,
			response_type: "code",
			scope: `openid email ${NEEDED[mode]}`,
			state: proof.state,
			code_challenge: createHash("sha256").update(proof.verifier).digest("base64url"),
			code_challenge_method: "S256",
			access_type: "offline",
			prompt: "consent",
		});
		expect(url).not.toContain(proof.verifier);
	});

	it("makes a new 32-byte state and verifier for every flow", () => {
		const proofs = Array.from({ length: 16 }, createFlowProof);
		const values = proofs.flatMap((proof) => [proof.state, proof.verifier]);
		expect(new Set(values).size).toBe(32);
		expect(values.every(checkOAuthState)).toBe(true);
	});
});

describe("the owner's OAuth client", () => {
	it("takes a client with and without a secret", () => {
		expect(readFlowClient({ clientId: "DYTEST-id", clientSecret: null })).toEqual({
			clientId: "DYTEST-id",
			clientSecret: null,
		});
		expect(readFlowClient({ clientId: "DYTEST-id", clientSecret: "DYTEST-secret" })).toEqual({
			clientId: "DYTEST-id",
			clientSecret: "DYTEST-secret",
		});
	});

	it.each([
		null,
		"DYTEST-id",
		{ clientId: "DYTEST-id" },
		{ clientId: "", clientSecret: null },
		{ clientId: "DYTEST id", clientSecret: null },
		{ clientId: "x".repeat(513), clientSecret: null },
		{ clientId: "DYTEST-id", clientSecret: "" },
		{ clientId: "DYTEST-id", clientSecret: "x".repeat(4097) },
		{ clientId: "DYTEST-id", clientSecret: null, redirectUris: [] },
		{
			get clientId(): string {
				throw new Error("read");
			},
			clientSecret: null,
		},
		new Proxy({ clientId: "DYTEST-id", clientSecret: null }, {}),
	])("refuses an out-of-form client %#", (raw) => {
		expect(readFlowClient(raw)).toBeUndefined();
	});
});

describe("Google's callback query", () => {
	it("reads a code with Google's own annotations", () => {
		const query = new URLSearchParams({
			state: STATE,
			iss: "https://accounts.google.com",
			code: "4/0DYTEST-code",
			scope: `email openid ${LONG_EMAIL}`,
			authuser: "0",
			hd: "draftyak.example",
			prompt: "consent",
		});
		expect(readCallback(query.toString())).toEqual({ state: STATE, code: "4/0DYTEST-code" });
	});

	it("tells a denied consent from another refusal", () => {
		expect(readCallback(`error=access_denied&state=${STATE}`)).toEqual({
			state: STATE,
			code: null,
			denied: true,
		});
		expect(readCallback(`error=server_error&error_description=down+again&state=${STATE}`)).toEqual({
			state: STATE,
			code: null,
			denied: false,
		});
	});

	it.each([
		"",
		`state=${STATE}`,
		"code=DYTEST-code",
		`code=&state=${STATE}`,
		`error=&state=${STATE}`,
		`code=DYTEST-code&error=access_denied&state=${STATE}`,
		`code=DYTEST-code&code=DYTEST-other&state=${STATE}`,
		`code=DYTEST-code&state=${STATE}&state=${STATE}`,
		`code=DYTEST-code&state=${STATE}&%73tate=${STATE}`,
		`code=DYTEST-code&state=${STATE.slice(0, 42)}`,
		`code=DYTEST-code&state=${STATE}A`,
		`code=DYTEST-code&state=${STATE}&iss=https://accounts.google.example`,
		`code=DYTEST-code&state=${STATE}&iss=https://accounts.google.com/`,
		`code=DYTEST%20code&state=${STATE}`,
		`code=DYTEST-code%0a&state=${STATE}`,
		`code=${"x".repeat(257)}&state=${STATE}`,
		`code=%zz&state=${STATE}`,
		`code=%ff&state=${STATE}`,
		`code=DYTEST-code&state=${STATE}&=x`,
		`code=DYTEST-code&state=${STATE}&note=${"x".repeat(4096)}`,
		`code=DYTEST-code&state=${STATE}&${Array.from({ length: 15 }, (_, index) => `n${index}=`).join("&")}`,
		`code=DYTEST-code&state=${STATE}#x y`,
	])("refuses a malformed or mixed query %#", (query) => {
		expect(readCallback(query)).toBeUndefined();
	});

	it("ignores a name it doesn't know, once", () => {
		const base = `code=DYTEST-code&state=${STATE}`;
		expect(readCallback(`${base}&session_state=x`)).toEqual({ state: STATE, code: "DYTEST-code" });
		expect(readCallback(`${base}&session_state=x&session_state=y`)).toBeUndefined();
	});
});

describe("Google's token answer", () => {
	const whole = {
		access_token: "DYTEST-access",
		refresh_token: "DYTEST-refresh",
		token_type: "Bearer",
		expires_in: 3599,
		scope: `openid ${LONG_EMAIL} ${NEEDED.full}`,
	};

	it("reads the tokens and ignores the ID token and other members", () => {
		const answer = readTokenAnswer(200, {
			...whole,
			id_token: "DYTEST.identity.token",
			refresh_token_expires_in: 604_800,
		});
		expect(answer).toEqual({
			kind: "granted",
			grant: {
				accessToken: "DYTEST-access",
				refreshToken: "DYTEST-refresh",
				expiresInMs: 3_599_000,
				scope: whole.scope,
			},
		});
		expect(JSON.stringify(answer)).not.toContain("identity");
	});

	it.each([
		["refresh_token", undefined, "DYTEST-access"],
		["refresh_token", "", "DYTEST-access"],
		["refresh_token", "x".repeat(513), "DYTEST-access"],
		["access_token", undefined, "DYTEST-refresh"],
		["access_token", "DYTEST access", "DYTEST-refresh"],
		["access_token", "x".repeat(2049), "DYTEST-refresh"],
		["token_type", "MAC", "DYTEST-refresh"],
		["expires_in", 0, "DYTEST-refresh"],
		["expires_in", 1.5, "DYTEST-refresh"],
		["expires_in", "3599", "DYTEST-refresh"],
		["expires_in", 31_536_001, "DYTEST-refresh"],
		["scope", undefined, "DYTEST-refresh"],
		["error", "invalid_grant", "DYTEST-refresh"],
	])("keeps the token to revoke when %s is %s", (name, value, held) => {
		expect(readTokenAnswer(200, { ...whole, [name]: value })).toEqual({ kind: "unusable", held });
	});

	it("knows a definite refusal from an answer that proves nothing", () => {
		for (const status of [400, 401])
			for (const error of ["invalid_grant", "invalid_client", "invalid_request"])
				expect(readTokenAnswer(status, { error })).toEqual({ kind: "refused" });
		for (const [status, body] of [
			[400, {}],
			[400, { error: "DYTEST-other" }],
			[400, whole],
			[429, { error: "invalid_grant" }],
			[500, { error: "server_error" }],
			[503, null],
			[204, whole],
			[200, null],
			[200, []],
			[200, "DYTEST"],
			[200, { access_token: 1, refresh_token: 2 }],
		] as const)
			expect(readTokenAnswer(status, body)).toEqual({ kind: "unusable", held: null });
	});
});

describe("Gmail's profile answer", () => {
	it("takes the mailbox address with its domain in lower case", () => {
		expect(readProfileAddress({ emailAddress: "Owner.Name@DraftYak.EXAMPLE" })).toBe(
			"Owner.Name@draftyak.example",
		);
	});

	it.each([
		null,
		{},
		{ emailAddress: 1 },
		{ emailAddress: "" },
		{ emailAddress: "owner" },
		{ emailAddress: "@draftyak.example" },
		{ emailAddress: "owner@" },
		{ emailAddress: "owner@@draftyak.example" },
		{ emailAddress: "owner name@draftyak.example" },
		{ emailAddress: "owner@draftyak.example\n" },
		{ emailAddress: `${"x".repeat(250)}@draftyak.example` },
	])("refuses an answer without one valid address %#", (body) => {
		expect(readProfileAddress(body)).toBeUndefined();
	});
});
