import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import {
	createGmailFake,
	createGoogleOAuthFake,
	type GmailFake,
	GOOGLE_OAUTH_CLIENT_ID,
} from "@draftyak/fakes";
import { createTlsFixture } from "../plugins/broker/tls-fixture.ts";

export const CLIENT: Readonly<Record<"clientId" | "clientSecret", string>> = Object.freeze({
	clientId: GOOGLE_OAUTH_CLIENT_ID,
	clientSecret: "DYTEST-client-secret",
});
export const REDIRECT = "http://127.0.0.1:54321/oauth/google/callback";
export const MAILBOX = "owner@draftyak.example";

/** Google on this computer: its sign-in and one mailbox, both behind one HTTPS server. */
export interface Google {
	/** Which port of 127.0.0.1 stands in for each host, and who signed its certificate. */
	readonly routes: { readonly ports: Readonly<Record<string, number>>; readonly ca: string };
	readonly mailbox: GmailFake;
	/** Every request that arrived and how it was answered, in their order. */
	readonly requests: readonly string[];
	/** The owner says yes in the browser. */
	consent(authorizationUrl: string): Promise<{ readonly state: string; readonly code: string }>;
	close(): Promise<void>;
}

export async function openGoogle(): Promise<Google> {
	const oauth = createGoogleOAuthFake({ clients: [{ ...CLIENT, redirectUris: [REDIRECT] }] });
	const mailbox = createGmailFake({ accessGrant: (token) => oauth.accessGrant(token) });
	const hosts = new Map<string, Pick<GmailFake, "fetch">>([
		["oauth2.googleapis.com", oauth],
		["gmail.googleapis.com", mailbox],
	]);
	const requests: string[] = [];
	const { ca, cert, key } = await createTlsFixture([...hosts.keys()]);
	const server = createServer({ cert, key }, async (request, response) => {
		try {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(chunk);
			const { host = "", authorization, "content-type": type } = request.headers;
			const answer = await hosts.get(host)?.fetch(request.url ?? "", {
				method: request.method ?? "GET",
				headers: {
					...(authorization !== undefined && { authorization }),
					...(type !== undefined && { "content-type": type }),
				},
				...(chunks.length > 0 && { body: Buffer.concat(chunks) }),
			});
			const status = answer?.status ?? 421;
			requests.push(`${request.method} ${host}${request.url} ${status}`);
			response.writeHead(status, Object.fromEntries(answer?.headers ?? []));
			response.end(answer && Buffer.from(await answer.arrayBuffer()));
		} catch {
			response.destroy();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		routes: { ports: Object.fromEntries([...hosts.keys()].map((host) => [host, port])), ca },
		mailbox,
		requests,
		async consent(authorizationUrl) {
			const { pathname, search } = new URL(authorizationUrl);
			const { headers } = await oauth.fetch(`${pathname}${search}`, { redirect: "manual" });
			const { searchParams } = new URL(headers.get("location") ?? "");
			return { state: searchParams.get("state") ?? "", code: searchParams.get("code") ?? "" };
		},
		async close() {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		},
	};
}
