import { addAbortListener } from "node:events";
import { request as httpsRequest } from "node:https";
import { parseStrict } from "@draftyak/protocol/jcs";
import type { GmailFlowClient } from "@draftyak/protocol/oauth-relay";
import { systemClock, type TimerClock, timeoutSignal } from "../../../kernel/clock.ts";
import {
	captureEgressPolicy,
	createPinnedHttpsConnection,
	type EgressPolicy,
	resolveEgress,
} from "../../../plugins/broker/network/index.ts";
import { readProfileAddress, readTokenAnswer, type TokenAnswer } from "./google-oauth.ts";

const REQUEST_TIMEOUT_MS = 15_000;
const TOKEN_HOST = "oauth2.googleapis.com";
const GMAIL_HOST = "gmail.googleapis.com";
const PROFILE_PATH = "/gmail/v1/users/me/profile?fields=emailAddress";
const MAX_RESPONSE_BYTES = 24_576;

/** Where and what is fixed here; a caller only supplies the form or the bearer token. */
type FixedRequest =
	| { readonly path: "/token" | "/revoke"; readonly form: Buffer }
	| { readonly path: typeof PROFILE_PATH; readonly accessToken: string };
/** `unsent`: Google never got the request. `lost`: it may have acted, but no whole answer came. */
type Outcome = { readonly status: number; readonly body: unknown } | "unsent" | "lost";

export interface CodeExchange {
	readonly client: GmailFlowClient;
	readonly code: string;
	readonly verifier: string;
	readonly redirectUri: string;
}

function form(values: Readonly<Record<string, string>>): Buffer {
	return Buffer.from(new URLSearchParams(values).toString());
}

/** Google's three fixed sign-in requests: pinned DNS, TLS, no redirects, bounded time and bytes. */
export class GoogleSignInRequests {
	readonly #policy: EgressPolicy;
	readonly #clock: TimerClock;
	constructor(policy: EgressPolicy, clock: TimerClock = systemClock) {
		this.#policy = captureEgressPolicy({ ...captureEgressPolicy(policy), allowLocal: false });
		this.#clock = clock;
	}

	/** Presents the code once. It is never sent again, whatever the answer. */
	async exchange(input: CodeExchange, signal: AbortSignal): Promise<TokenAnswer> {
		const { clientId, clientSecret } = input.client;
		const outcome = await this.#ask(
			{
				path: "/token",
				form: form({
					grant_type: "authorization_code",
					client_id: clientId,
					...(clientSecret === null ? {} : { client_secret: clientSecret }),
					code: input.code,
					code_verifier: input.verifier,
					redirect_uri: input.redirectUri,
				}),
			},
			signal,
		);
		if (outcome === "unsent") return Object.freeze({ kind: "refused" });
		if (outcome === "lost") return Object.freeze({ kind: "unusable", held: null });
		return readTokenAnswer(outcome.status, outcome.body);
	}

	/** The address of the mailbox the token opens, or undefined when Gmail doesn't say. */
	async address(accessToken: string, signal: AbortSignal): Promise<string | undefined> {
		const outcome = await this.#ask({ path: PROFILE_PATH, accessToken }, signal);
		return typeof outcome === "object" && outcome.status === 200
			? readProfileAddress(outcome.body)
			: undefined;
	}

	/** Ends the account's whole grant to the client. True only when Google confirmed it. */
	async revoke(token: string, signal: AbortSignal): Promise<boolean> {
		const outcome = await this.#ask({ path: "/revoke", form: form({ token }) }, signal);
		return typeof outcome === "object" && outcome.status === 200;
	}

	async #ask(fixed: FixedRequest, parent: AbortSignal): Promise<Outcome> {
		const timeout = timeoutSignal(this.#clock, REQUEST_TIMEOUT_MS, parent);
		try {
			return await send(fixed, this.#policy, timeout.signal);
		} catch {
			return "unsent";
		} finally {
			timeout.cancel();
			if ("form" in fixed) fixed.form.fill(0);
		}
	}
}

async function send(
	fixed: FixedRequest,
	policy: EgressPolicy,
	signal: AbortSignal,
): Promise<Outcome> {
	const host = "form" in fixed ? TOKEN_HOST : GMAIL_HOST;
	const pin = await resolveEgress(host, 443, policy, signal);
	signal.throwIfAborted();
	const connection = createPinnedHttpsConnection(host, 443, pin, policy);
	return new Promise((resolve) => {
		let settled = false;
		let sent = false;
		let length = 0;
		const chunks: Buffer[] = [];
		const finish = (answer?: Outcome): void => {
			if (settled) return;
			settled = true;
			abort[Symbol.dispose]();
			request.destroy();
			connection.destroy();
			for (const chunk of chunks) chunk.fill(0);
			resolve(answer ?? (sent ? "lost" : "unsent"));
		};
		const request = httpsRequest({
			...connection.options,
			method: "form" in fixed ? "POST" : "GET",
			path: fixed.path,
			headers: {
				...connection.options.headers,
				accept: "application/json",
				"accept-encoding": "identity",
				...("form" in fixed
					? {
							"content-type": "application/x-www-form-urlencoded",
							"content-length": fixed.form.length,
						}
					: { authorization: `Bearer ${fixed.accessToken}` }),
			},
		});
		const abort = addAbortListener(signal, () => finish());
		request.on("error", () => finish());
		request.once("close", () => finish());
		request.once("response", (response) => {
			response.on("error", () => finish());
			if (
				(response.headers["content-encoding"] ?? "identity") !== "identity" ||
				!/^application\/json(?:;|$)/i.test(response.headers["content-type"] ?? "")
			)
				return finish();
			response.on("data", (chunk: Buffer) => {
				length += chunk.length;
				if (length > MAX_RESPONSE_BYTES) return finish();
				chunks.push(chunk);
			});
			response.once("end", () => {
				if (settled) return;
				const bytes = Buffer.concat(chunks);
				try {
					finish(
						response.complete
							? { status: response.statusCode ?? 0, body: parseStrict(bytes) }
							: undefined,
					);
				} catch {
					finish();
				} finally {
					bytes.fill(0);
				}
			});
		});
		connection.guard(
			request,
			() => settled || signal.aborted,
			() => {
				sent = true;
				request.end("form" in fixed ? fixed.form : undefined);
			},
			() => finish(),
		);
	});
}
