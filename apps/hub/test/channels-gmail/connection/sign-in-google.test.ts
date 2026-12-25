import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GmailFlowClient } from "../../../src/channels/gmail/connection/google-oauth.ts";
import { GoogleSignInRequests } from "../../../src/channels/gmail/connection/google-requests.ts";
import type { WorkScope } from "../../../src/jobs/database.ts";
import {
	createGoogleFixture,
	type GoogleFixture,
	MAILBOX,
	oauthFake,
	PUBLIC_POLICY,
	REDIRECT,
	SOCKET_WAIT,
} from "./google-fixture.ts";
import {
	CLIENT,
	NEW_ACCOUNT,
	type SignInFixture,
	settle,
	signInFixture,
} from "./sign-in-fixture.ts";

let s: SignInFixture;
let google: GoogleFixture;
beforeEach(async () => {
	google = await createGoogleFixture();
	s = await signInFixture();
	s.signIn = s.open({ google: new GoogleSignInRequests(PUBLIC_POLICY) });
});
afterEach(async () => {
	await s.close();
	await google.close();
});

/** Starts a flow, plays the owner's browser and hands Google's answer back to the hub. */
async function consented(
	input: Record<string, unknown> = NEW_ACCOUNT,
	client: GmailFlowClient = CLIENT,
) {
	const { id: flowId } = s.signIn.start(s.device.peer, input);
	s.signIn.bindClient(s.device.peer, { flowId, client, redirectUri: REDIRECT });
	const { authorizationUrl } = s.signIn.authorize(s.device.peer, { flowId });
	const { searchParams } = await google.consent(authorizationUrl);
	const [state, code] = ["state", "code"].map((name) => searchParams.get(name) as string);
	await google.run(async () => {
		s.relay(flowId, state as string, code as string);
		await expect.poll(() => s.now().phase, SOCKET_WAIT).not.toBe("exchanging");
		await expect.poll(() => s.now().cleanup, SOCKET_WAIT).not.toBe("pending");
	});
	return s.now();
}

describe("a sign-in against the Google fakes", () => {
	it("connects the mailbox Gmail names, with tokens that work", async () => {
		const flow = await consented();
		expect(flow).toMatchObject({ phase: "review", address: MAILBOX });
		s.complete(s.approval(s.review()));
		const { accessToken } = await s.tokens(flow.accountId);
		expect(google.oauth.accessGrant(accessToken)?.scopes).toContain(
			"https://www.googleapis.com/auth/gmail.modify",
		);
		expect(google.requests.map(({ path }) => path)).toEqual([
			"/token",
			"/gmail/v1/users/me/profile?fields=emailAddress",
		]);
	});

	it.each([
		["the mailbox scope is unticked", ["openid", "email"]],
		["the address scope is unticked", ["openid", "https://www.googleapis.com/auth/gmail.modify"]],
	])("revokes at Google when %s", async (_name, scopes) => {
		google.oauth.enqueueConsent({ kind: "grant", scopes });
		expect(await consented()).toMatchObject({
			phase: "failed",
			reason: "scope-refused",
			cleanup: "revoked",
		});
		expect(google.requests.map(({ path }) => path)).toEqual(["/token", "/revoke"]);
		expect(google.oauth.accessGrant("DYTEST-access-000002")).toBeUndefined();
	});

	it("gets nothing from a client with another secret", async () => {
		expect(
			await consented(NEW_ACCOUNT, { ...CLIENT, clientSecret: "DYTEST-other-secret" }),
		).toMatchObject({ phase: "failed", reason: "exchange-failed", cleanup: "none" });
		expect(google.requests.map(({ path }) => path)).toEqual(["/token"]);
	});

	it("leaves the connected mailbox working after a second sign-in to it fails", async () => {
		const { accountId } = await consented();
		s.complete(s.approval(s.review()));
		await settle();
		expect(await consented()).toMatchObject({ reason: "already-connected", cleanup: "kept" });
		const { accessToken } = await s.tokens(accountId);
		expect(google.oauth.accessGrant(accessToken)).toBeDefined();
	});

	it.each([
		["new name", "new-name@draftyak.example"],
		["other spelling", "Owner@draftyak.example"],
	])(
		"leaves a connected mailbox working when a new sign-in under its %s ends",
		async (_name, address) => {
			const { accountId } = await consented();
			s.complete(s.approval(s.review()));
			await settle();
			const body = JSON.stringify({ emailAddress: address });
			google.next("/profile", { kind: "reply", status: 200, body });
			const flow = await consented();
			expect(flow).toMatchObject({ phase: "review", reconnect: false, address });
			await google.run(async () => {
				s.signIn.cancel(s.device.peer, { flowId: flow.id });
				await expect.poll(() => s.now().cleanup, SOCKET_WAIT).not.toBe("pending");
			});
			expect(s.now()).toMatchObject({ reason: "cancelled", cleanup: "unconfirmed" });
			expect(google.requests.map(({ path }) => path)).not.toContain("/revoke");
			const { accessToken } = await s.tokens(accountId);
			expect(google.oauth.accessGrant(accessToken)).toBeDefined();
		},
	);

	it.each([
		[
			"at its last step",
			(complete: (scope: WorkScope) => void) => {
				vi.spyOn(s.f.audit, "append").mockImplementationOnce(() => {
					throw new Error("DYTEST store failure");
				});
				s.signIn.write(complete);
			},
			"UNAVAILABLE",
		],
		[
			"by whoever asked for it, after its last step",
			(complete: (scope: WorkScope) => void) =>
				s.signIn.write((scope) => {
					complete(scope);
					throw new Error("DYTEST late refusal");
				}),
			"DYTEST late refusal",
		],
	])("finishes a running refresh when a second sign-in is refused %s", async (...[, run, code]) => {
		const { accountId } = await consented();
		s.complete(s.approval(s.review()));
		await settle();
		s.clock.advance(3_600_000);
		await consented({ mode: "full", disclosureVersion: 2, accountId });
		const review = s.review();
		const answer = Promise.withResolvers<void>();
		google.next("/token", { kind: "gate", open: answer.promise });
		const sent = google.requests.length;
		const tokens = await google.run(async () => {
			const refreshing = s.tokens(accountId, s.signIn.clients.refresh);
			await expect.poll(() => google.requests.length, SOCKET_WAIT).toBe(sent + 1);
			const context = s.approval(review);
			expect(() => run((scope) => s.signIn.complete(scope, context))).toThrow(code);
			answer.resolve();
			return refreshing;
		});
		expect(google.oauth.accessGrant(tokens.accessToken)).toBeDefined();
		expect(await s.tokens(accountId)).toEqual(tokens);
	});

	it("connects from the hub's own computer", async () => {
		await google.run(async () => {
			const { id: flowId } = s.signIn.start(s.device.peer, NEW_ACCOUNT);
			const { authorizationUrl } = await s.signIn.authorizeOnHost(flowId, CLIENT);
			const callback = new URL(authorizationUrl).searchParams.get("redirect_uri") as string;
			google.oauth = oauthFake([callback]);
			const answered = await google.consent(authorizationUrl);
			expect((await fetch(answered)).status).toBe(200);
			await expect.poll(() => s.now().phase, SOCKET_WAIT).toBe("review");
		});
		s.complete(s.approval(s.review()));
		expect(s.accounts().map(({ address }) => address)).toEqual([MAILBOX]);
	});
});
