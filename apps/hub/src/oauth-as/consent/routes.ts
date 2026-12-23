import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { McpScope } from "@draftyak/protocol/mcp/scopes";
import { addressFacts } from "../../plugins/broker/network/address-facts.ts";
import { CONSENT_POLICY, consentPage, NOTICE_POLICY, noticePage, shownText } from "./page.ts";
import type { ConsentFacts, ConsentState } from "./state.ts";

/** What the browser's own interaction cookie names. */
export interface ConsentInteraction {
	readonly uid: string;
	/** In UTC milliseconds. */
	readonly expiresAt: number;
	readonly clientId: string;
	/** Already matched against the client's registered ones. */
	readonly redirectUri: string;
	/** All that the client asked for, known here or not. */
	readonly scopes: readonly string[];
}
export interface ConsentClient {
	readonly name: string | undefined;
	readonly redirectUris: readonly string[];
}
/** In the form oidc-provider takes. */
export type ConsentResult =
	| {
			readonly login: { readonly accountId: string; readonly remember: false };
			readonly consent: { readonly grantId: string };
	  }
	| {
			readonly error: "access_denied" | "temporarily_unavailable";
			readonly error_description: string;
	  };
/** Each scope the client asked for is in one of these, or the provider would ask about it again. */
export interface ConsentScopes {
	readonly granted: readonly string[];
	readonly rejected: readonly string[];
}

/** What consent needs of the authorization server. */
export interface ConsentInteractions {
	/** Undefined without a valid cookie for a live interaction. */
	find(request: IncomingMessage, response: ServerResponse): Promise<ConsentInteraction | undefined>;
	client(clientId: string): Promise<ConsentClient | undefined>;
	/**
	 * Stores the result and returns the address where the sign-in resumes. Must be safe to repeat:
	 * if it fails, or the browser could not be sent on, a reload asks again with the same result.
	 */
	finish(
		request: IncomingMessage,
		response: ServerResponse,
		result: ConsentResult,
		scopes: ConsentScopes,
	): Promise<string>;
}
export interface ConsentRoutesOptions {
	readonly state: ConsentState;
	readonly interactions: ConsentInteractions;
}
/** Never rejects. A failure is answered here, and an answer that comes too late is dropped. */
export type ConsentRoutes = (
	request: IncomingMessage,
	response: ServerResponse,
	/** As the listener worked it out. Forwarding headers are not read here. */
	requesterIp: string | undefined,
) => Promise<void>;

const MAX_HOST_CHARS = 253;
const ROUTE = /^\/oauth\/interaction\/([A-Za-z0-9_-]{1,128})(?:\/(status|finish))?$/;
const NOT_APPROVED: ConsentResult = {
	error: "access_denied",
	error_description: "the owner did not approve the request",
};
const NOT_ASKED: ConsentResult = {
	error: "access_denied",
	error_description: "the request has nothing the owner can approve",
};
const BUSY: ConsentResult = {
	error: "temporarily_unavailable",
	error_description: "consent is paused or rate limited",
};

function send(
	response: ServerResponse,
	status: number,
	headers: OutgoingHttpHeaders,
	body = "",
): void {
	response.writeHead(status, {
		"cache-control": "no-store",
		"content-security-policy": NOTICE_POLICY,
		"referrer-policy": "no-referrer",
		"x-content-type-options": "nosniff",
		"x-frame-options": "DENY",
		"content-length": Buffer.byteLength(body),
		...headers,
	});
	response.end(body);
}
const HTML = "text/html; charset=utf-8";
const notice = (response: ServerResponse, status: number, text: string): void =>
	send(response, status, { "content-type": HTML }, noticePage(text));
const json = (response: ServerResponse, status: number, body: object): void =>
	send(response, status, { "content-type": "application/json" }, JSON.stringify(body));

function isLoopback(uri: string): boolean {
	const host = URL.parse(uri)?.hostname ?? "";
	if (/(?:^|\.)localhost\.?$/i.test(host)) return true;
	const address = host.replace(/^\[|\]$/g, "");
	return isIP(address) !== 0 && addressFacts(address).locality === "loopback";
}

/**
 * The host of a web address, whole or not at all, because its end says whose it is. In an app's own
 * scheme that part is free text, and no real host is longer than a DNS name can be.
 */
function webHost(uri: string): string | undefined {
	const url = URL.parse(uri);
	if (url === null || !["https:", "http:"].includes(url.protocol)) return undefined;
	return url.hostname.length <= MAX_HOST_CHARS ? url.host : undefined;
}

/** Undefined when it leaves the owner nothing to judge. */
function factsOf(
	interaction: ConsentInteraction,
	client: ConsentClient,
	userAgent: string | undefined,
	requesterIp: string | undefined,
): ConsentFacts | undefined {
	const { clientId, redirectUri } = interaction;
	const clientName = shownText(client.name) ?? shownText(clientId);
	const redirectHost = webHost(redirectUri);
	const scopes = McpScope.options.filter((scope) => interaction.scopes.includes(scope));
	if (!clientName || !redirectHost || scopes.length === 0) return undefined;
	return {
		clientId,
		clientName,
		redirectHost,
		loopbackOnly: client.redirectUris.length > 0 && client.redirectUris.every(isLoopback),
		scopes,
		requesterIp: requesterIp ?? null,
		userAgent: shownText(userAgent) ?? null,
	};
}

/** The public half of consent: `/oauth/interaction/:uid` with its `/status` and `/finish`. */
export function createConsentRoutes(options: ConsentRoutesOptions): ConsentRoutes {
	const { state, interactions } = options;

	async function resume(
		request: IncomingMessage,
		response: ServerResponse,
		interaction: ConsentInteraction,
		result: ConsentResult,
		granted: readonly string[] = [],
	): Promise<void> {
		const rejected = [...new Set(interaction.scopes)].filter((scope) => !granted.includes(scope));
		const address = await interactions.finish(request, response, result, { granted, rejected });
		// The provider builds the address from the request, so only its path is used.
		const { pathname } = new URL(address);
		if (!/^\/(?!\/)/.test(pathname)) throw new Error("The sign-in resumes outside the hub");
		if (response.destroyed) throw new Error("The browser has gone");
		send(response, 303, { location: pathname });
	}

	async function show(
		request: IncomingMessage,
		response: ServerResponse,
		interaction: ConsentInteraction,
		requesterIp: string | undefined,
	): Promise<void> {
		const { uid, expiresAt, clientId } = interaction;
		let view = state.view(uid);
		if (view === undefined) {
			const client = await interactions.client(clientId);
			const userAgent = request.headers["user-agent"];
			const facts = client && factsOf(interaction, client, userAgent, requesterIp);
			if (facts === undefined) return resume(request, response, interaction, NOT_ASKED);
			view = state.open(uid, expiresAt, facts);
		}
		if (view.state === "gone")
			return notice(response, 410, "This sign-in has finished or expired.");
		const headers = { "content-type": HTML, "content-security-policy": CONSENT_POLICY };
		send(response, 200, headers, consentPage(uid, view));
	}

	async function finish(
		request: IncomingMessage,
		response: ServerResponse,
		interaction: ConsentInteraction,
	): Promise<void> {
		const { uid } = interaction;
		// Taken before the provider is asked, so of two finishes at once only one gets it.
		const outcome = state.finish(uid);
		if (outcome === undefined)
			return notice(response, 410, "This sign-in has finished or expired.");
		if (outcome.state === "pending")
			return notice(response, 409, "Answer on your paired desktop first, then reload this page.");
		try {
			if (outcome.state === "approved") {
				const { owner, grantId, scopes } = outcome;
				const login = { accountId: owner, remember: false } as const;
				await resume(request, response, interaction, { login, consent: { grantId } }, scopes);
			} else {
				const result = outcome.state === "refused" ? BUSY : NOT_APPROVED;
				await resume(request, response, interaction, result);
			}
		} catch (error) {
			// The browser was not sent on, so reloading has to find the outcome again.
			state.putBack(uid);
			throw error;
		}
	}

	return async (request, response, requesterIp) => {
		const path = (request.url ?? "").split("?", 1)[0] ?? "";
		const [, uid, step] = ROUTE.exec(path) ?? [];
		try {
			if (uid === undefined) return json(response, 404, { error: "not_found" });
			// Even the GETs act here, so none of them answers HEAD.
			if (request.method !== "GET") return send(response, 405, { allow: "GET" });
			// The cookie ties every step to the browser that started this sign-in.
			const found = await interactions.find(request, response);
			const interaction = found?.uid === uid ? found : undefined;
			if (step === "status") {
				const csrf = request.headers["x-draftyak-csrf"]?.toString();
				const status = interaction && state.status(uid, csrf);
				if (status === undefined) return json(response, 403, { error: "forbidden" });
				return json(response, 200, { state: status });
			}
			if (interaction === undefined)
				return notice(
					response,
					400,
					"This sign-in has expired, or it was started in another browser. Go back to the app and start again.",
				);
			if (step === "finish") return await finish(request, response, interaction);
			await show(request, response, interaction, requesterIp);
		} catch {
			// The listener has answered already, for example at its own deadline.
			if (response.headersSent) return;
			if (step === "status") return json(response, 503, { error: "unavailable" });
			notice(response, 503, "DraftYak can't answer right now. Reload this page to try again.");
		}
	};
}
