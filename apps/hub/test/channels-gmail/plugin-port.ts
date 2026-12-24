import { syncGmailInitial } from "@draftyak/channel-gmail/history/initial";
import { syncGmailHistory } from "@draftyak/channel-gmail/sync-history";
import { createGmailFake, GMAIL_READONLY_SCOPE, type GmailFake } from "@draftyak/fakes";
import type { SyncRequest } from "@draftyak/protocol/channel-v1";
import { HostFetchParams } from "@draftyak/protocol/host-channel";
import {
	createPluginContext,
	HostError,
	memoryHost,
	type PluginContext,
	PluginError,
} from "@draftyak/sdk";
import type {
	GmailChannelCall,
	GmailChannelPort,
	GmailChannelReply,
} from "../../src/channels/gmail/sync-binding.ts";

const API = "/gmail/v1/users/me/";
const TOKEN = "DYTEST-access-token";

function cost(url: URL): number {
	const path = url.pathname.slice(API.length);
	if (path === "profile") return 1;
	if (path === "history") return 2;
	if (path === "messages") return 5;
	return url.searchParams.get("format") === "raw" ? 60 : 20;
}

/** The real Gmail plugin over the Gmail fake, called in place of its installed process. */
export class PluginChannel implements GmailChannelPort {
	readonly fake: GmailFake;
	readonly requests: SyncRequest[] = [];
	/** Every provider read, by its path below the mailbox. */
	readonly reads: string[] = [];
	revoked = false;
	readonly #kv = new Map<string, unknown>();
	constructor(now: () => number) {
		this.fake = createGmailFake({
			clock: { now },
			accessGrant: (token) =>
				token === TOKEN && !this.revoked
					? { scopes: [GMAIL_READONLY_SCOPE], expiresAt: Number.MAX_SAFE_INTEGER }
					: undefined,
		});
	}
	sync(call: GmailChannelCall & { readonly request: SyncRequest }): Promise<GmailChannelReply> {
		const { request } = call;
		this.requests.push(request);
		return this.#run(call.signal, (context) =>
			request.mode === "delta"
				? syncGmailHistory(context, request)
				: syncGmailInitial(context, request),
		);
	}
	async #run(
		signal: AbortSignal,
		tool: (context: PluginContext) => Promise<unknown>,
	): Promise<GmailChannelReply> {
		let units = 0;
		const host = memoryHost(async (method, params) => {
			if (method === "host/kv.get")
				return { value: this.#kv.get((params as { key: string }).key) ?? null };
			if (method === "host/kv.set") {
				const { key, value } = params as { key: string; value: unknown };
				this.#kv.set(key, value);
				return null;
			}
			if (method !== "host/fetch") throw new HostError("UNSUPPORTED");
			const request = HostFetchParams.parse(params);
			const url = new URL(request.url);
			units += cost(url);
			this.reads.push(url.pathname.slice(API.length));
			const response = await this.fake.fetch(url, {
				method: request.method,
				headers: [
					...request.headers.map(([name, value]) => [name, value] as [string, string]),
					["authorization", `Bearer ${TOKEN}`],
				],
			});
			const body = Buffer.from(await response.arrayBuffer());
			return {
				status: response.status,
				headers: [["content-type", "application/json"]],
				body: { base64: body.toString("base64url") },
			};
		});
		try {
			const value = await tool(
				createPluginContext({ plugin: "@draftyak/channel-gmail" }, host, signal),
			);
			return { kind: "result", value, units };
		} catch (error) {
			if (!(error instanceof PluginError)) throw error;
			const { code, retryAfterMs } = error.result;
			return {
				kind: "error",
				error: { code, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) },
				units,
			};
		} finally {
			host.close();
		}
	}
}

/** A complete, synthetic message as Gmail stores it. */
export function rawMail(subject: string, body = "DYTEST body"): Uint8Array {
	return Buffer.from(
		[
			"From: DYTEST Sender <sender@draftyak.example>",
			"To: DYTEST Owner <owner@draftyak.example>",
			`Subject: ${subject}`,
			`Message-ID: <${subject.replaceAll(/[^A-Za-z0-9]/g, "-")}@draftyak.example>`,
			"Content-Type: text/plain; charset=utf-8",
			"",
			body,
			"",
		].join("\r\n"),
	);
}
