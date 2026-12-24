import { createHash } from "node:crypto";
import { GOOGLE_OAUTH_CLIENT_ID } from "@draftyak/fakes";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NativeDevicePeer } from "../../../src/authz/native-peer.ts";
import { GMAIL_FLOW_TTL_MS } from "../../../src/channels/gmail/connection/flow-values.ts";
import type { TokenAnswer } from "../../../src/channels/gmail/connection/google-oauth.ts";
import { newId } from "../../../src/kernel/ids.ts";
import { deferred } from "../../credentials/helpers.ts";
import { MAILBOX, REDIRECT, REDIRECTS } from "./google-fixture.ts";
import {
	CLIENT,
	CODE,
	granted,
	NEW_ACCOUNT,
	native,
	type SignInFixture,
	settle,
	signInFixture,
} from "./sign-in-fixture.ts";

let s: SignInFixture;
beforeEach(async () => {
	s = await signInFixture();
});
afterEach(async () => {
	await s.close();
});
const audited = (): string[] =>
	native.auditActions(s.f).filter((action) => action.startsWith("gmail.connect."));

describe("starting", () => {
	it("opens one flow for a new account with the default alias", () => {
		const started = s.signIn.start(s.device.peer, NEW_ACCOUNT);
		expect(started).toEqual({
			id: expect.any(String),
			phase: "awaiting-client",
			accountId: expect.any(String),
			reconnect: false,
			alias: "gmail-1",
			mode: "full",
			historyLimitDays: 90,
			disclosureVersion: 2,
			clientId: null,
			address: null,
			createdAt: s.clock.wall,
			// Ten minutes.
			expiresAt: s.clock.wall + 600_000,
			remainingMs: 600_000,
			reason: null,
			cleanup: "none",
		});
		expect(s.now()).toEqual(started);
		expect(s.accounts()).toEqual([]);
		expect(audited()).toEqual(["gmail.connect.started"]);
	});

	it("keeps the owner's alias, and never gives two accounts the same one", async () => {
		await s.connected();
		expect(s.accounts().map(({ alias }) => alias)).toEqual(["gmail-1"]);
		expect(() => s.signIn.start(s.device.peer, { ...NEW_ACCOUNT, alias: "gmail-1" })).toThrow(
			"INVALID_REQUEST",
		);
		const { id, alias } = s.signIn.start(s.device.peer, NEW_ACCOUNT);
		expect(alias).toBe("gmail-2");
		s.signIn.cancel(s.device.peer, { flowId: id });
		expect(s.signIn.start(s.device.peer, { ...NEW_ACCOUNT, alias: "work" }).alias).toBe("work");
	});

	it.each([
		["no input", undefined],
		["another mode", { ...NEW_ACCOUNT, mode: "send_only" }],
		["no disclosure", { mode: "full", historyLimitDays: 90 }],
		["no history", { mode: "full", disclosureVersion: 2 }],
		["more than ninety days of history", { ...NEW_ACCOUNT, historyLimitDays: 91 }],
		["less than seven days of history", { ...NEW_ACCOUNT, historyLimitDays: 6 }],
		["an alias out of form", { ...NEW_ACCOUNT, alias: "Work mail" }],
		["an alias with a line break", { ...NEW_ACCOUNT, alias: "work\n" }],
		["choices a reconnect takes from the account", { ...NEW_ACCOUNT, accountId: newId() }],
		["an unknown field", { ...NEW_ACCOUNT, clientId: CLIENT.clientId }],
		["a getter", Object.defineProperty({}, "mode", { get: () => "full", enumerable: true })],
		["a proxy", new Proxy({ ...NEW_ACCOUNT }, {})],
	])("refuses %s", (_name, input) => {
		expect(() => s.signIn.start(s.device.peer, input)).toThrow("INVALID_REQUEST");
		expect(s.signIn.current(s.device.peer)).toBeNull();
	});

	it("doesn't start what can't be finished", () => {
		s.installed.current = undefined;
		expect(() => s.signIn.start(s.device.peer, NEW_ACCOUNT)).toThrow("UNAVAILABLE");
		s.installed.current = s.installation;
		const unapproved = s.open({ approvals: undefined });
		expect(() => unapproved.start(s.device.peer, NEW_ACCOUNT)).toThrow("UNAVAILABLE");
		const uninstalled = s.open({ installations: undefined });
		expect(() => uninstalled.start(s.device.peer, NEW_ACCOUNT)).toThrow("UNAVAILABLE");
		expect(s.rows("SELECT id FROM main.gmail_connection_flows")).toEqual([]);
	});

	it("needs a confirmed admin device for every step", async () => {
		const flow = s.signIn.start(s.device.peer, NEW_ACCOUNT);
		const flowId = flow.id;
		const steps = (peer: NativeDevicePeer) => [
			() => s.signIn.start(peer, NEW_ACCOUNT),
			() => s.signIn.current(peer),
			() => s.signIn.bindClient(peer, { flowId, client: CLIENT, redirectUri: REDIRECT }),
			() => s.signIn.authorize(peer, { flowId }),
			() => s.signIn.relay(peer, { flowId, state: "", code: CODE, redirectUri: REDIRECT }),
			() => s.signIn.review(peer, flow.accountId),
			() => s.signIn.cancel(peer, { flowId }),
		];
		const stranger = await native.device(s.f);
		for (const { peer } of [stranger, s.second])
			for (const step of steps(peer)) expect(step).toThrow("FORBIDDEN");
		const phone = s.secondDevice("mobile");
		expect(
			s.f.store.read((sql) => s.f.authorizer.requirePeerDevice(sql, phone.peer, "organize")),
		).toMatchObject({ capabilities: ["read", "draft", "organize"] });
		for (const step of steps(phone.peer)) expect(step).toThrow("FORBIDDEN");
		expect(s.now()).toEqual(flow);

		s.signIn.cancel(s.device.peer, { flowId });
		s.dropAdmin(s.device);
		for (const step of steps(s.device.peer)) expect(step).toThrow("FORBIDDEN");
		expect(s.rows("SELECT count(*) AS n FROM main.gmail_connection_flows")).toEqual([{ n: 1 }]);
	});

	it("keeps a flow to the device that started it", async () => {
		const { peer } = s.secondDevice();
		const flow = await s.signInAs();
		const flowId = flow.id;
		expect(s.signIn.current(peer)).toBeNull();
		for (const step of [
			() => s.signIn.bindClient(peer, { flowId, client: CLIENT, redirectUri: REDIRECT }),
			() => s.signIn.authorize(peer, { flowId }),
			() => s.signIn.relay(peer, { flowId, state: "", code: CODE, redirectUri: REDIRECT }),
			() => s.signIn.review(peer, flow.accountId),
			() => s.signIn.cancel(peer, { flowId }),
		])
			expect(step).toThrow("NOT_FOUND");
		expect(() => s.signIn.start(peer, NEW_ACCOUNT)).toThrow("UNAVAILABLE");
		expect(s.now()).toEqual(flow);
	});

	it("refuses a second flow until the first has ended", () => {
		const first = s.signIn.start(s.device.peer, NEW_ACCOUNT);
		expect(() => s.signIn.start(s.device.peer, NEW_ACCOUNT)).toThrow("UNAVAILABLE");
		expect(s.now()).toEqual(first);
		expect(s.signIn.cancel(s.device.peer, { flowId: first.id })).toMatchObject({
			phase: "failed",
			reason: "cancelled",
			cleanup: "none",
			remainingMs: 0,
		});
		const second = s.signIn.start(s.device.peer, NEW_ACCOUNT);
		expect(second.id).not.toBe(first.id);
		expect(() => s.signIn.cancel(s.device.peer, { flowId: first.id })).toThrow("NOT_FOUND");
		expect(s.rows("SELECT generation,live FROM main.gmail_connection_flows")).toEqual([
			{ generation: 2, live: 1 },
		]);
	});

	it("keeps each device's last flow when another device starts one", async () => {
		const { peer } = s.secondDevice();
		s.google.exchange.mockResolvedValueOnce({ kind: "unusable", held: null });
		const first = await s.signInAs();
		expect(first).toMatchObject({ reason: "exchange-failed", cleanup: "unconfirmed" });
		const second = s.signIn.start(peer, NEW_ACCOUNT);
		expect(s.now()).toEqual({ ...first, clientId: null });
		const cancelled = s.signIn.cancel(peer, { flowId: second.id });
		const third = s.signIn.start(s.device.peer, NEW_ACCOUNT);
		expect(s.now()).toEqual(third);
		expect(s.signIn.current(peer)).toEqual(cancelled);
		expect(
			s.rows("SELECT id,generation FROM main.gmail_connection_flows ORDER BY generation"),
		).toEqual([
			{ id: second.id, generation: 2 },
			{ id: third.id, generation: 3 },
		]);
	});
});

describe("asking Google", () => {
	it("binds one client and callback, and asks for exactly the mode's scopes", () => {
		const { id: flowId } = s.signIn.start(s.device.peer, { ...NEW_ACCOUNT, mode: "read_only" });
		expect(() => s.signIn.authorize(s.device.peer, { flowId })).toThrow("STALE");
		const bound = s.signIn.bindClient(s.device.peer, {
			flowId,
			client: CLIENT,
			redirectUri: REDIRECT,
		});
		expect(bound).toMatchObject({ phase: "ready", clientId: CLIENT.clientId });
		expect(() =>
			s.signIn.bindClient(s.device.peer, {
				flowId,
				client: { clientId: "DYTEST-second-client", clientSecret: null },
				redirectUri: REDIRECTS[1] as string,
			}),
		).toThrow("STALE");
		const authorization = s.signIn.authorize(s.device.peer, { flowId });
		const query = Object.fromEntries(new URL(authorization.authorizationUrl).searchParams);
		expect(query).toEqual({
			client_id: CLIENT.clientId,
			redirect_uri: REDIRECT,
			response_type: "code",
			scope: "openid email https://www.googleapis.com/auth/gmail.readonly",
			state: expect.stringMatching(/^[\w-]{43}$/),
			code_challenge: expect.stringMatching(/^[\w-]{43}$/),
			code_challenge_method: "S256",
			access_type: "offline",
			prompt: "consent",
		});
		expect(s.signIn.authorize(s.device.peer, { flowId })).toEqual(authorization);
		expect(s.now().phase).toBe("awaiting-google");
	});

	it.each([
		["a client id out of form", { client: { clientId: "a b", clientSecret: null } }],
		["another callback path", { redirectUri: "http://127.0.0.1:54321/oauth-cb" }],
		["a callback on another host", { redirectUri: "http://localhost:54321/oauth/google/callback" }],
	])("refuses %s and stays open for the right one", (_name, change) => {
		const { id: flowId } = s.signIn.start(s.device.peer, NEW_ACCOUNT);
		const request = { flowId, client: CLIENT, redirectUri: REDIRECT };
		expect(() => s.signIn.bindClient(s.device.peer, { ...request, ...change })).toThrow(
			"INVALID_REQUEST",
		);
		expect(s.signIn.bindClient(s.device.peer, request).phase).toBe("ready");
	});

	it("sends Google the code with the verifier behind the challenge, once", async () => {
		const { id: flowId } = s.signIn.start(s.device.peer, NEW_ACCOUNT);
		const state = s.toGoogle(flowId);
		const { authorizationUrl } = s.signIn.authorize(s.device.peer, { flowId });
		const challenge = new URL(authorizationUrl).searchParams.get("code_challenge");
		expect(s.relay(flowId, state)).toMatchObject({ phase: "exchanging", reason: null });
		expect(() => s.relay(flowId, state)).toThrow("STALE");
		await settle();
		expect(() => s.relay(flowId, state)).toThrow("STALE");
		expect(s.google.exchange).toHaveBeenCalledTimes(1);
		const sent = s.google.exchange.mock.calls[0]?.[0];
		expect(sent).toEqual({
			client: CLIENT,
			code: CODE,
			verifier: expect.any(String),
			redirectUri: REDIRECT,
		});
		expect(createHash("sha256").update(String(sent?.verifier)).digest("base64url")).toBe(challenge);
		expect(s.now()).toMatchObject({ phase: "review", address: MAILBOX, cleanup: "none" });
	});

	it("takes no answer before Google was asked, nor a code out of form", () => {
		const { id: flowId } = s.signIn.start(s.device.peer, NEW_ACCOUNT);
		expect(() => s.relay(flowId, "x".repeat(43))).toThrow("STALE");
		const state = s.toGoogle(flowId);
		expect(() => s.relay(flowId, state, "two words")).toThrow("INVALID_REQUEST");
		expect(() => s.relay(newId(), state)).toThrow("NOT_FOUND");
		expect(s.now().phase).toBe("awaiting-google");
	});

	it("ends at a callback that isn't its own, without asking Google", async () => {
		const swapped = async (change: { state?: string; redirectUri?: string }): Promise<void> => {
			const { id: flowId } = s.signIn.start(s.device.peer, NEW_ACCOUNT);
			const state = s.toGoogle(flowId);
			const answer = { flowId, state, code: CODE, redirectUri: REDIRECT, ...change };
			expect(s.signIn.relay(s.device.peer, answer)).toMatchObject({
				phase: "failed",
				reason: "callback-refused",
				cleanup: "none",
			});
			expect(() => s.relay(flowId, state)).toThrow("STALE");
			await settle();
		};
		const { id } = s.signIn.start(s.device.peer, NEW_ACCOUNT);
		const earlier = s.toGoogle(id);
		s.signIn.cancel(s.device.peer, { flowId: id });
		await swapped({ state: earlier });
		await swapped({ state: "" });
		await swapped({ redirectUri: REDIRECTS[1] as string });
		expect(s.google.exchange).not.toHaveBeenCalled();
		expect(s.google.revoke).not.toHaveBeenCalled();
	});
});

const extra = (scope: string): string =>
	`openid email https://www.googleapis.com/auth/gmail.modify ${scope}`;
const REFUSED_GRANTS: readonly [string, () => void, object][] = [
	[
		"Google refuses the code",
		() => s.google.exchange.mockResolvedValueOnce({ kind: "refused" }),
		{ reason: "exchange-failed", cleanup: "none" },
	],
	[
		"no whole answer comes",
		() => s.google.exchange.mockResolvedValueOnce({ kind: "unusable", held: null }),
		{ reason: "exchange-failed", cleanup: "unconfirmed" },
	],
	[
		"the answer is incomplete",
		() => s.google.exchange.mockResolvedValueOnce({ kind: "unusable", held: "DYTEST-half" }),
		{ reason: "exchange-failed", cleanup: "revoked" },
	],
	[
		"the owner unticks the mailbox scope",
		() => s.google.exchange.mockResolvedValueOnce(granted("openid email")),
		{ reason: "scope-refused", cleanup: "revoked" },
	],
	[
		"Google adds a wider scope",
		() => s.google.exchange.mockResolvedValueOnce(granted(extra("https://mail.google.com/"))),
		{ reason: "scope-refused", cleanup: "revoked" },
	],
	[
		"Gmail names no mailbox",
		() => s.google.address.mockResolvedValueOnce(undefined),
		{ reason: "profile-refused", cleanup: "revoked" },
	],
	[
		"Google doesn't confirm the revocation",
		() => {
			s.google.address.mockResolvedValueOnce(undefined);
			s.google.revoke.mockResolvedValueOnce(false);
		},
		{ reason: "profile-refused", cleanup: "unconfirmed" },
	],
];

describe("a flow that fails", () => {
	it.each(REFUSED_GRANTS)("connects nothing when %s", async (_name, arrange, outcome) => {
		arrange();
		expect(await s.signInAs()).toMatchObject({ phase: "failed", remainingMs: 0, ...outcome });
		expect(() => s.review()).toThrow("STALE");
		expect(s.accounts()).toEqual([]);
		expect(s.rows("SELECT id FROM main.credentials")).toEqual([]);
		expect(s.rows("SELECT live,phase,reason,cleanup FROM main.gmail_connection_flows")).toEqual([
			{ live: null, phase: "failed", ...outcome },
		]);
	});

	it.each(["cancelled", "expired"])("revokes a token that comes after it is %s", async (reason) => {
		const answer = deferred<TokenAnswer>();
		s.google.exchange.mockReturnValueOnce(answer.promise);
		const { id: flowId } = await s.signInAs();
		if (reason === "cancelled") s.signIn.cancel(s.device.peer, { flowId });
		else s.clock.advance(GMAIL_FLOW_TTL_MS);
		await settle();
		expect(s.now()).toMatchObject({ phase: "failed", reason, cleanup: "pending" });
		expect(() => s.signIn.start(s.device.peer, NEW_ACCOUNT)).toThrow("UNAVAILABLE");
		const late = granted();
		answer.resolve(late);
		await settle();
		expect(s.now()).toMatchObject({ phase: "failed", reason, cleanup: "revoked" });
		expect(s.google.revoke.mock.calls.map(([token]) => token)).toEqual([late.grant.refreshToken]);
		expect(s.google.address).not.toHaveBeenCalled();
		expect(s.signIn.start(s.device.peer, NEW_ACCOUNT).phase).toBe("awaiting-client");
		expect(audited()).toEqual([
			"gmail.connect.started",
			`gmail.connect.ended.${reason}`,
			"gmail.connect.cleanup.revoked",
			"gmail.connect.started",
		]);
	});

	it("reports nothing left over when Google refuses the code of a cancelled flow", async () => {
		const answer = deferred<TokenAnswer>();
		s.google.exchange.mockReturnValueOnce(answer.promise);
		const { id: flowId } = await s.signInAs();
		s.signIn.cancel(s.device.peer, { flowId });
		answer.resolve({ kind: "refused" });
		await settle();
		expect(s.now().cleanup).toBe("none");
		expect(s.rows("SELECT cleanup FROM main.gmail_connection_flows")).toEqual([
			{ cleanup: "none" },
		]);
		expect(s.google.revoke).not.toHaveBeenCalled();
	});

	it("expires on either clock, at any step", async () => {
		const { id: flowId } = s.signIn.start(s.device.peer, NEW_ACCOUNT);
		const state = s.toGoogle(flowId);
		s.clock.advance(GMAIL_FLOW_TTL_MS - 1);
		expect(s.now().remainingMs).toBe(1);
		s.clock.wall += 1;
		expect(() => s.relay(flowId, state)).toThrow("STALE");
		expect(s.now()).toMatchObject({ phase: "failed", reason: "expired", cleanup: "none" });

		await s.signInAs();
		s.clock.wall -= 60_000;
		s.clock.mono += GMAIL_FLOW_TTL_MS;
		expect(() => s.review()).toThrow("STALE");
		await settle();
		expect(s.now()).toMatchObject({ phase: "failed", reason: "expired", cleanup: "revoked" });
	});

	it("ends by itself soon after its device or the plugin is gone", async () => {
		s.secondDevice();
		await s.signInAs();
		s.installed.current = { ...s.installation, generation: 5 };
		s.clock.advance(15_000);
		await settle();
		expect(s.now()).toMatchObject({ reason: "installation-changed", cleanup: "revoked" });

		s.installed.current = s.installation;
		await s.signInAs();
		s.revoke(s.device);
		s.clock.advance(15_000);
		await settle();
		expect(s.google.revoke).toHaveBeenCalledTimes(2);
		expect(s.rows("SELECT reason,cleanup FROM main.gmail_connection_flows")).toEqual([
			{ reason: "device-changed", cleanup: "revoked" },
		]);
		expect(() => s.now()).toThrow("FORBIDDEN");
	});

	it("never presents a code once the plugin was replaced", async () => {
		const { id: flowId } = s.signIn.start(s.device.peer, NEW_ACCOUNT);
		const state = s.toGoogle(flowId);
		s.installed.current = { pluginInstanceId: newId(), generation: 4 };
		expect(s.relay(flowId, state)).toMatchObject({
			phase: "failed",
			reason: "installation-changed",
			cleanup: "none",
		});
		expect(s.google.exchange).not.toHaveBeenCalled();
	});

	it("keeps its outcome readable after a restart", async () => {
		s.google.address.mockResolvedValueOnce(undefined);
		const failed = await s.signInAs();
		await s.signIn.close();
		expect(() => s.now()).toThrow("UNAVAILABLE");
		s.signIn = s.open();
		const { clientId: _client, ...kept } = failed;
		expect(s.now()).toEqual({ ...kept, clientId: null });
		expect(s.signIn.cancel(s.device.peer, { flowId: failed.id })).toEqual(s.now());
	});
});

function untilAborted<T>(signal: AbortSignal, answer: T): Promise<T> {
	return new Promise((resolve) => signal.addEventListener("abort", () => resolve(answer)));
}
describe("a hub that stops during a flow", () => {
	const steps = {
		open: async () => {
			const { id } = s.signIn.start(s.device.peer, NEW_ACCOUNT);
			s.toGoogle(id);
		},
		exchanging: async () => {
			s.google.exchange.mockImplementationOnce((_input, signal) =>
				untilAborted(signal, { kind: "unusable", held: null }),
			);
			await s.signInAs();
		},
		"revoking a refused permission": async () => {
			s.google.address.mockResolvedValueOnce(undefined);
			s.google.revoke.mockImplementationOnce((_token, signal) => untilAborted(signal, false));
			await s.signInAs();
		},
		review: async () => {
			await s.signInAs();
		},
	};
	it.each([
		["open", "interrupted", "none"],
		["exchanging", "interrupted", "unconfirmed"],
		["revoking a refused permission", "profile-refused", "unconfirmed"],
		["review", "interrupted", "unconfirmed"],
	] as const)("ends it at the next start: %s", async (step, reason, cleanup) => {
		await steps[step]();
		// Another service over the same database stands for the restarted hub.
		s.signIn = s.open();
		expect(s.now()).toMatchObject({ phase: "failed", reason, cleanup });
		expect(audited()).toEqual([
			"gmail.connect.started",
			`gmail.connect.ended.${reason.replace("-", "_")}`,
			...(cleanup === "none" ? [] : [`gmail.connect.cleanup.${cleanup}`]),
		]);
		const entries = audited().length;
		s.signIn = s.open();
		expect(audited()).toHaveLength(entries);
		expect(s.accounts()).toEqual([]);
		expect(s.signIn.start(s.device.peer, NEW_ACCOUNT).phase).toBe("awaiting-client");
	});

	it("aborts Google's requests when it closes, and forgets the flow's secrets", async () => {
		let aborted = false;
		s.google.exchange.mockImplementationOnce(
			(_input, signal) =>
				new Promise((resolve) => {
					signal.addEventListener("abort", () => {
						aborted = true;
						resolve({ kind: "unusable", held: null });
					});
				}),
		);
		await s.signInAs();
		await s.signIn.close();
		expect(aborted).toBe(true);
		expect(s.clock.pending()).toEqual([]);
		expect(() => s.signIn.start(s.device.peer, NEW_ACCOUNT)).toThrow("UNAVAILABLE");
		expect(s.rows("SELECT live,phase FROM main.gmail_connection_flows")).toEqual([
			{ live: 1, phase: "exchanging" },
		]);
		expect(JSON.stringify(s.signIn)).toBe('"[REDACTED]"');
	});
});

it("shows no secret, code or token in any answer", async () => {
	const seen: unknown[] = [];
	const { id: flowId } = s.signIn.start(s.device.peer, NEW_ACCOUNT);
	seen.push(s.signIn.bindClient(s.device.peer, { flowId, client: CLIENT, redirectUri: REDIRECT }));
	const authorization = s.signIn.authorize(s.device.peer, { flowId });
	const state = new URL(authorization.authorizationUrl).searchParams.get("state") as string;
	seen.push(s.relay(flowId, state));
	await settle();
	seen.push(s.now(), s.review());
	const [exchanged] = s.google.exchange.mock.calls;
	const text = JSON.stringify(seen);
	for (const secret of [CLIENT.clientSecret, CODE, state, exchanged?.[0].verifier, "DYTEST-access"])
		expect(text).not.toContain(secret);
	expect(text).toContain(GOOGLE_OAUTH_CLIENT_ID);
});
