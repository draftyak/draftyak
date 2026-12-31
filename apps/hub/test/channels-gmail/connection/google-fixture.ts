import { createServer } from "node:https";
import { type AddressInfo, createServer as createTcpServer, type Server } from "node:net";
import {
	createGmailFake,
	createGoogleOAuthFake,
	GOOGLE_OAUTH_CLIENT_ID,
	type GoogleOAuthFake,
} from "@draftyak/fakes";
import {
	authorizationUrl,
	createFlowProof,
	type GmailFlowClient,
} from "../../../src/channels/gmail/connection/google-oauth.ts";
import { GoogleSignInRequests } from "../../../src/channels/gmail/connection/google-requests.ts";
import type { EgressPolicy } from "../../../src/plugins/broker/network/index.ts";
import { withNetworkTestHooks } from "../../../src/plugins/broker/network/test-context.ts";
import { createTlsFixture } from "../../plugins/broker/tls-fixture.ts";

export const CLIENT_SECRET = "DYTEST-client-secret";
export const MAILBOX = "owner@draftyak.example";
export const REDIRECTS: readonly string[] = [54321, 54322, 54323].map(
	(port) => `http://127.0.0.1:${port}/oauth/google/callback`,
);
export const REDIRECT = REDIRECTS[0] as string;
export const PUBLIC_POLICY: EgressPolicy = Object.freeze({ deniedAddresses: [], deniedPorts: [] });
/** For polls that wait on a real socket: a busy computer needs more than the default second. */
export const SOCKET_WAIT: Readonly<{ timeout: number }> = Object.freeze({ timeout: 10_000 });

export type GooglePath = "/token" | "/revoke" | "/profile";
/** One request's fate; the fake still handles it first unless a reply replaces the answer. */
export type GoogleStep =
	| { readonly kind: "lost" }
	| { readonly kind: "hang" }
	| { readonly kind: "gate"; readonly open: Promise<void> }
	/** Runs once Google did what it was asked, before it answers. */
	| { readonly kind: "handled"; readonly run: () => void }
	| {
			readonly kind: "reply";
			readonly status: number;
			readonly body: string;
			readonly headers?: Readonly<Record<string, string>>;
	  };

export interface GoogleFixture {
	readonly requests: { path: string; method: string; body: string; authorization?: string }[];
	oauth: GoogleOAuthFake;
	/** While set, nothing listens where Google's hosts are. */
	down: boolean;
	next(path: GooglePath, step: GoogleStep): void;
	/** Runs work with Google's hosts resolved to this fixture's TLS server. */
	run<T>(work: () => T): T;
	/** Plays the browser: follows the authorization URL and returns the callback it lands on. */
	consent(authorizationUrl: string): Promise<URL>;
	/** The tokens a mailbox gets when it signs in with this client. */
	signIn(client: GmailFlowClient): Promise<{ accessToken: string; refreshToken: string }>;
	close(): Promise<void>;
}

async function listen(server: Server): Promise<number> {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return (server.address() as AddressInfo).port;
}

export function oauthFake(redirectUris: readonly string[] = REDIRECTS): GoogleOAuthFake {
	return createGoogleOAuthFake({
		clients: [
			{ clientId: GOOGLE_OAUTH_CLIENT_ID, clientSecret: CLIENT_SECRET, redirectUris },
			{ clientId: "DYTEST-second-client", clientSecret: CLIENT_SECRET, redirectUris },
			{ clientId: "DYTEST-public-client", redirectUris },
		],
	});
}

export async function createGoogleFixture(): Promise<GoogleFixture> {
	const tls = await createTlsFixture(["oauth2.googleapis.com", "gmail.googleapis.com"]);
	const steps = new Map<string, GoogleStep[]>();
	const requests: GoogleFixture["requests"] = [];
	const fixture = { oauth: oauthFake(), down: false };
	const gmail = createGmailFake({ accessGrant: (token) => fixture.oauth.accessGrant(token) });
	const server = createServer({ cert: tls.cert, key: tls.key }, async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk));
		const target = request.url ?? "";
		const path = target.startsWith("/gmail/") ? "/profile" : target;
		const body = Buffer.concat(chunks).toString();
		const { authorization } = request.headers;
		requests.push({
			path: target,
			method: request.method ?? "",
			body,
			...(authorization === undefined ? {} : { authorization }),
		});
		const step = steps.get(path)?.shift();
		if (step?.kind === "hang") return;
		if (step?.kind === "gate") await step.open;
		if (step?.kind === "reply") {
			response.writeHead(step.status, { "content-type": "application/json", ...step.headers });
			response.end(step.body);
			return;
		}
		const answer =
			request.method === "GET"
				? await gmail.fetch(target, { headers: { authorization: authorization ?? "" } })
				: await fixture.oauth.fetch(target, {
						method: "POST",
						headers: { "content-type": request.headers["content-type"] ?? "" },
						body,
					});
		if (step?.kind === "handled") step.run();
		if (step?.kind === "lost") {
			response.destroy();
			return;
		}
		response.writeHead(answer.status, { "content-type": "application/json" });
		response.end(Buffer.from(await answer.arrayBuffer()));
	});
	const port = await listen(server);
	const unused = createTcpServer();
	const closedPort = await listen(unused);
	await new Promise<void>((resolve) => unused.close(() => resolve()));
	const google = Object.assign(fixture, {
		requests,
		next(path: GooglePath, step: GoogleStep) {
			steps.set(path, [...(steps.get(path) ?? []), step]);
		},
		run<T>(work: () => T): T {
			return withNetworkTestHooks(
				{
					ca: tls.ca,
					resolve: async () => [{ address: "93.184.216.34", family: 4 }],
					dial: () => ({ address: "127.0.0.1", family: 4, port: fixture.down ? closedPort : port }),
				},
				work,
			);
		},
		async consent(authorizationUrl: string) {
			const url = new URL(authorizationUrl);
			const answer = await fixture.oauth.fetch(`${url.pathname}${url.search}`, {
				redirect: "manual",
			});
			const location = answer.headers.get("location");
			if (answer.status !== 302 || location === null)
				throw new Error(`Consent page answered ${answer.status}`);
			return new URL(location);
		},
		async signIn(client: GmailFlowClient) {
			const proof = createFlowProof();
			const { clientId } = client;
			const back = await google.consent(
				authorizationUrl({ clientId, redirectUri: REDIRECT, mode: "full", proof }),
			);
			const code = back.searchParams.get("code") as string;
			const answer = await google.run(() =>
				new GoogleSignInRequests(PUBLIC_POLICY).exchange(
					{ client, code, verifier: proof.verifier, redirectUri: REDIRECT },
					new AbortController().signal,
				),
			);
			if (answer.kind !== "granted") throw new Error("No tokens");
			requests.pop();
			const { accessToken, refreshToken } = answer.grant;
			return { accessToken, refreshToken };
		},
		async close() {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	});
	return google;
}
