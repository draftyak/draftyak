import { GOOGLE_OAUTH_CLIENT_ID } from "@draftyak/fakes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	authorizationUrl,
	createFlowProof,
	readCallback,
} from "../../../src/channels/gmail/connection/google-oauth.ts";
import {
	type CodeExchange,
	GoogleSignInRequests,
} from "../../../src/channels/gmail/connection/google-requests.ts";
import { systemClock } from "../../../src/kernel/clock.ts";
import { withNetworkTestHooks } from "../../../src/plugins/broker/network/test-context.ts";
import {
	CLIENT_SECRET,
	createGoogleFixture,
	type GoogleFixture,
	MAILBOX,
	PUBLIC_POLICY,
	REDIRECT,
	SOCKET_WAIT,
} from "./google-fixture.ts";

const LIVE = new AbortController().signal;
let google: GoogleFixture;
beforeEach(async () => {
	google = await createGoogleFixture();
});
afterEach(async () => {
	await google.close();
});

const requests = (): GoogleSignInRequests => new GoogleSignInRequests(PUBLIC_POLICY);

async function consented(
	client = { clientId: GOOGLE_OAUTH_CLIENT_ID, clientSecret: CLIENT_SECRET as string | null },
): Promise<CodeExchange> {
	const proof = createFlowProof();
	const url = authorizationUrl({
		clientId: client.clientId,
		redirectUri: REDIRECT,
		mode: "full",
		proof,
	});
	const callback = readCallback((await google.consent(url)).search.slice(1));
	if (typeof callback?.code !== "string") throw new Error("Consent gave no code");
	return { client, code: callback.code, verifier: proof.verifier, redirectUri: REDIRECT };
}
async function granted() {
	const input = await consented();
	const answer = await google.run(() => requests().exchange(input, LIVE));
	if (answer.kind !== "granted") throw new Error("Exchange refused");
	return answer.grant;
}

describe("code exchange", () => {
	it("trades the code, client and verifier for tokens in one form post", async () => {
		const input = await consented();
		const answer = await google.run(() => requests().exchange(input, LIVE));
		expect(answer).toMatchObject({
			kind: "granted",
			grant: { accessToken: expect.stringMatching(/^DYTEST-access/), expiresInMs: 3_600_000 },
		});
		expect(google.requests).toHaveLength(1);
		const [sent] = google.requests;
		expect(sent?.method).toBe("POST");
		expect(sent?.path).toBe("/token");
		expect(Object.fromEntries(new URLSearchParams(sent?.body))).toEqual({
			grant_type: "authorization_code",
			client_id: GOOGLE_OAUTH_CLIENT_ID,
			client_secret: CLIENT_SECRET,
			code: input.code,
			code_verifier: input.verifier,
			redirect_uri: REDIRECT,
		});
	});

	it("sends no secret for a client that has none", async () => {
		const input = await consented({ clientId: "DYTEST-public-client", clientSecret: null });
		const answer = await google.run(() => requests().exchange(input, LIVE));
		expect(answer.kind).toBe("granted");
		expect(new URLSearchParams(google.requests[0]?.body).has("client_secret")).toBe(false);
	});

	it.each([
		["another verifier", { verifier: createFlowProof().verifier }],
		["another callback", { redirectUri: "http://127.0.0.1:54322/oauth/google/callback" }],
		[
			"another client",
			{ client: { clientId: "DYTEST-second-client", clientSecret: CLIENT_SECRET } },
		],
		["another code", { code: "DYTEST-code-999999" }],
	])("gets no token with %s", async (_name, change) => {
		const input = await consented();
		const answer = await google.run(() => requests().exchange({ ...input, ...change }, LIVE));
		expect(answer).toEqual({ kind: "refused" });
	});

	it("gets no second token for a code already used", async () => {
		const input = await consented();
		await google.run(() => requests().exchange(input, LIVE));
		expect(await google.run(() => requests().exchange(input, LIVE))).toEqual({ kind: "refused" });
	});

	it.each([
		["a lost answer", { kind: "lost" }],
		["a redirect", reply(302, "", { location: "https://other.draftyak.example/token" })],
		["another content type", reply(200, "{}", { "content-type": "text/html" })],
		["a compressed answer", reply(200, "{}", { "content-encoding": "gzip" })],
		["broken JSON", reply(200, "{")],
		["a repeated member", reply(200, '{"access_token":"a","access_token":"b"}')],
		["an oversized answer", reply(200, JSON.stringify({ padding: "x".repeat(24_577) }))],
	] as const)("can't tell what Google did after %s", async (_name, step) => {
		const input = await consented();
		google.next("/token", step);
		expect(await google.run(() => requests().exchange(input, LIVE))).toEqual({
			kind: "unusable",
			held: null,
		});
		expect(google.requests).toHaveLength(1);
	});

	it("knows Google got nothing when the connection never opened", async () => {
		const input = await consented();
		await google.close();
		expect(await google.run(() => requests().exchange(input, LIVE))).toEqual({ kind: "refused" });
		expect(await requests().exchange(input, AbortSignal.abort())).toEqual({ kind: "refused" });
		expect(google.requests).toHaveLength(0);
	});

	it("stops waiting when the flow is cancelled or the time is up", async () => {
		const cancelled = await consented();
		google.next("/token", { kind: "hang" });
		const controller = new AbortController();
		const waiting = google.run(() => requests().exchange(cancelled, controller.signal));
		await expect.poll(() => google.requests.length, SOCKET_WAIT).toBe(1);
		controller.abort();
		expect(await waiting).toEqual({ kind: "unusable", held: null });

		const waits: number[] = [];
		const elapsed = Promise.withResolvers<void>();
		const clock = {
			...systemClock,
			after: (ms: number) => {
				waits.push(ms);
				return elapsed.promise;
			},
		};
		const late = await consented();
		google.next("/token", { kind: "hang" });
		const timed = google.run(() =>
			new GoogleSignInRequests(PUBLIC_POLICY, clock).exchange(late, LIVE),
		);
		await expect.poll(() => google.requests.length, SOCKET_WAIT).toBe(2);
		elapsed.resolve();
		expect(await timed).toEqual({ kind: "unusable", held: null });
		expect(waits).toEqual([15_000]);
	});

	it("never dials a local address for Google's host, even when plugins may", async () => {
		const input = await consented();
		const dial = vi.fn(() => ({ address: "127.0.0.1", family: 4 as const, port: 9 }));
		const answer = await withNetworkTestHooks(
			{ resolve: async () => [{ address: "127.0.0.1", family: 4 }], dial },
			() => new GoogleSignInRequests({ ...PUBLIC_POLICY, allowLocal: true }).exchange(input, LIVE),
		);
		expect(answer).toEqual({ kind: "refused" });
		expect(dial).not.toHaveBeenCalled();
	});
});

describe("profile and revocation", () => {
	it("asks Gmail only for the mailbox address", async () => {
		const grant = await granted();
		expect(await google.run(() => requests().address(grant.accessToken, LIVE))).toBe(MAILBOX);
		expect(google.requests[1]).toEqual({
			method: "GET",
			path: "/gmail/v1/users/me/profile?fields=emailAddress",
			body: "",
			authorization: `Bearer ${grant.accessToken}`,
		});
	});

	it("reads no address from a refusal, a lost answer or another shape", async () => {
		const grant = await granted();
		expect(await google.run(() => requests().address("DYTEST-unknown", LIVE))).toBeUndefined();
		google.next("/profile", { kind: "lost" });
		google.next("/profile", reply(200, '{"emailAddress":"not an address"}'));
		for (let index = 0; index < 2; index++)
			expect(await google.run(() => requests().address(grant.accessToken, LIVE))).toBeUndefined();
	});

	it("confirms a revocation only on Google's own success", async () => {
		const grant = await granted();
		google.next("/revoke", reply(503, "{}"));
		expect(await google.run(() => requests().revoke(grant.refreshToken, LIVE))).toBe(false);
		google.next("/revoke", { kind: "lost" });
		expect(await google.run(() => requests().revoke(grant.refreshToken, LIVE))).toBe(false);
		expect(google.oauth.accessGrant(grant.accessToken)).toBeUndefined();
		expect(await google.run(() => requests().revoke(grant.refreshToken, LIVE))).toBe(false);

		const second = await granted();
		expect(await google.run(() => requests().revoke(second.refreshToken, LIVE))).toBe(true);
		expect(google.oauth.accessGrant(second.accessToken)).toBeUndefined();
	});
});

function reply(status: number, body: string, headers: Readonly<Record<string, string>> = {}) {
	return { kind: "reply", status, body, headers } as const;
}
