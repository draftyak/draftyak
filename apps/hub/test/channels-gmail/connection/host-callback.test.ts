import { request } from "node:http";
import { connect } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GMAIL_FLOW_TTL_MS } from "../../../src/channels/gmail/connection/flow-values.ts";
import { MAILBOX, SOCKET_WAIT } from "./google-fixture.ts";
import {
	CLIENT,
	CODE,
	NEW_ACCOUNT,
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

interface Answer {
	readonly status: number;
	readonly headers: Readonly<Record<string, unknown>>;
	readonly text: string;
}
function ask(
	url: URL | string,
	options: { method?: string; host?: string; target?: string } = {},
): Promise<Answer> {
	const { hostname, port, pathname, search } = new URL(url);
	return new Promise((resolve, reject) => {
		const sent = request(
			{
				hostname,
				port,
				path: options.target ?? `${pathname}${search}`,
				method: options.method ?? "GET",
				agent: false,
				headers: options.host === undefined ? {} : { host: options.host },
			},
			async (response) => {
				const chunks: Buffer[] = [];
				for await (const chunk of response) chunks.push(Buffer.from(chunk));
				resolve({
					status: response.statusCode ?? 0,
					headers: response.headers,
					text: Buffer.concat(chunks).toString(),
				});
			},
		);
		sent.once("error", reject);
		sent.end();
	});
}
async function opened(input: object = NEW_ACCOUNT) {
	const { id: flowId } = s.signIn.start(s.device.peer, input);
	const { authorizationUrl } = await s.signIn.authorizeOnHost(flowId, CLIENT);
	const query = new URL(authorizationUrl).searchParams;
	const callback = new URL(query.get("redirect_uri") as string);
	const state = query.get("state") as string;
	const answered = (values: Record<string, string>): URL => {
		const url = new URL(callback);
		url.search = new URLSearchParams({ state, ...values }).toString();
		return url;
	};
	return { flowId, callback, answered };
}

describe("a sign-in on the hub's own computer", () => {
	it("takes Google's answer on a loopback address made for this flow", async () => {
		const { flowId, callback, answered } = await opened();
		expect(callback.href).toMatch(
			new RegExp(`^http://127\\.0\\.0\\.1:[1-9]\\d+/oauth-cb/${flowId}$`),
		);
		expect(s.now()).toMatchObject({ phase: "awaiting-google", clientId: CLIENT.clientId });

		const answer = await ask(answered({ code: CODE, scope: "openid", authuser: "0" }));
		expect(answer.status).toBe(200);
		expect(answer.text).toContain("Go back to DraftYak");
		expect(answer.headers).toMatchObject({
			"cache-control": "no-store",
			connection: "close",
			"content-security-policy": "default-src 'none'; frame-ancestors 'none'",
			"content-type": "text/plain; charset=utf-8",
			"referrer-policy": "no-referrer",
			"x-content-type-options": "nosniff",
		});
		await settle();
		expect(s.google.exchange.mock.calls.map(([input]) => input)).toEqual([
			{
				client: CLIENT,
				code: CODE,
				verifier: expect.stringMatching(/^[\w-]{43}$/),
				redirectUri: callback.href,
			},
		]);
		expect(s.now()).toMatchObject({ phase: "review", address: MAILBOX });
		await expect(ask(answered({ code: CODE }))).rejects.toThrow("ECONNREFUSED");
	});

	it("gives other requests nothing, and they change nothing", async () => {
		const { flowId, callback, answered } = await opened();
		const good = answered({ code: CODE });
		for (const [options, status] of [
			[{ target: "/" }, 404],
			[{ target: `/oauth-cb/${flowId}/` }, 404],
			[{ target: `${good.href}` }, 404],
			[{ host: `localhost:${callback.port}` }, 404],
			[{ host: "127.0.0.1" }, 404],
			[{ method: "POST" }, 405],
			[{ method: "HEAD" }, 405],
		] as const)
			expect((await ask(good, options)).status).toBe(status);
		expect(s.now().phase).toBe("awaiting-google");
		expect((await ask(good)).status).toBe(200);
	});

	it.each([
		["another state", { state: "A".repeat(43), code: CODE }, "callback-refused"],
		["no code", {}, "callback-refused"],
		["a denied consent", { error: "access_denied" }, "denied"],
		["another refusal", { error: "admin_policy_enforced" }, "authorization-refused"],
	])("ends at %s and closes its address", async (_name, values, reason) => {
		const { answered } = await opened();
		const answer = await ask(answered(values));
		expect(answer.status).toBe(400);
		expect(answer.text).toContain("start again");
		expect(s.now()).toMatchObject({ phase: "failed", reason, cleanup: "none" });
		expect(s.google.exchange).not.toHaveBeenCalled();
		await expect(ask(answered({ code: CODE }))).rejects.toThrow("ECONNREFUSED");
	});

	it("closes its address and open connections when the flow ends", async () => {
		const { flowId, callback, answered } = await opened();
		const idle = connect(Number(callback.port), "127.0.0.1");
		const closed = new Promise((resolve) => idle.once("close", resolve));
		idle.on("error", () => {});
		await new Promise((resolve) => idle.once("connect", resolve));
		await expect.poll(() => idle.write("GET "), SOCKET_WAIT).toBe(true);
		s.signIn.cancel(s.device.peer, { flowId });
		await closed;
		await expect(ask(answered({ code: CODE }))).rejects.toThrow("ECONNREFUSED");

		const expiring = await opened();
		s.clock.advance(GMAIL_FLOW_TTL_MS);
		await settle();
		await expect(ask(expiring.callback)).rejects.toThrow("ECONNREFUSED");

		const closing = await opened();
		await s.signIn.close();
		await expect(ask(closing.callback)).rejects.toThrow("ECONNREFUSED");
	});

	it("needs a live flow that has no client yet", async () => {
		await expect(s.signIn.authorizeOnHost("DYTEST-none", CLIENT)).rejects.toThrow("NOT_FOUND");
		const { id: flowId } = s.signIn.start(s.device.peer, NEW_ACCOUNT);
		await expect(
			s.signIn.authorizeOnHost(flowId, { ...CLIENT, clientId: "two words" }),
		).rejects.toThrow("INVALID_REQUEST");
		const opening = s.signIn.authorizeOnHost(flowId, CLIENT);
		// The first caller has the flow, even before its address is open.
		await expect(s.signIn.authorizeOnHost(flowId, CLIENT)).rejects.toThrow("STALE");
		expect(() => s.signIn.authorize(s.device.peer, { flowId })).toThrow("STALE");
		s.signIn.cancel(s.device.peer, { flowId });
		await expect(opening).rejects.toThrow("STALE");
	});
});
