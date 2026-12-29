import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import { type AddressInfo, isIPv4, type Socket } from "node:net";
import type { HostFetchResult, HostNotification } from "@draftyak/protocol/host-channel";
import type { AiProfile } from "@draftyak/protocol/manifest/ai-http";
import type { CredentialBinding } from "../../../src/credentials/vault.ts";
import { beginMessagesMetadataCall } from "../../../src/plugins/broker/ai/index.ts";
import { responsesSchema } from "../../../src/plugins/broker/ai/schemas.ts";
import { withNetworkTestHooks } from "../../../src/plugins/broker/network/test-context.ts";
import type {
	ProviderHttpBroker,
	ProviderNativeCurrentnessFence,
} from "../../../src/plugins/broker/provider-http.ts";
import { createTlsFixture } from "./tls-fixture.ts";

type Headers = readonly (readonly [string, string])[];
/** One request of a profile: the plugin's HTTP candidate and the hub's own binding for it. */
export interface ProviderCall {
	readonly profile: AiProfile;
	readonly candidate: unknown;
	readonly binding: unknown;
}
const responses = "https://api.openai.com/v1";
const messages = "https://api.anthropic.com";
const draft = {
	model: "model-2026-01",
	system: "DYTEST-system",
	prompt: "DYTEST-prompt",
	contextIds: ["c1"],
};
const encode = (body: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(body));

export function modelList(
	profile: AiProfile = "responses-api-v1",
	headers: Headers = [["authorization", "Bearer brokered"]],
): ProviderCall {
	return {
		profile,
		candidate: {
			method: "GET",
			url: `${responses}/models`,
			headers: [["accept", "application/json"], ...headers],
		},
		binding: {
			operation: "ai_models_list",
			configuration: { profile, endpoint: responses },
			input: {},
		},
	};
}
export function responsesDraft(profile: AiProfile = "responses-api-v1"): ProviderCall {
	const format = { type: "json_schema", name: "draft_output", strict: true };
	return {
		profile,
		candidate: {
			method: "POST",
			url: `${responses}/responses`,
			headers: [
				["content-type", "application/json"],
				["authorization", "Bearer brokered"],
			],
			body: encode({
				model: draft.model,
				instructions: draft.system,
				input: [{ role: "user", content: draft.prompt }],
				text: { format: { ...format, schema: responsesSchema() } },
				stream: true,
				store: false,
			}),
		},
		binding: { draft, settings: { kind: "responses" }, endpoint: `${responses}/responses` },
	};
}
/** One Messages call to list models or probe the draft's; it makes a request for each path. */
export function messagesMetadata(
	operation: "ai_models_list" | "ai_probe",
	signal: AbortSignal,
): (path: string) => ProviderCall {
	const call = beginMessagesMetadataCall(
		{
			operation,
			configuration: { profile: "messages-api-v1", endpoint: messages, model: draft.model },
			input: {},
		},
		signal,
	);
	return (path) => ({
		profile: "messages-api-v1",
		candidate: {
			method: "GET",
			url: `${messages}${path}`,
			headers: [
				["accept", "application/json"],
				["anthropic-version", "2023-06-01"],
				["user-agent", "Anthropic/JS 0.135.0"],
				["x-api-key", "brokered"],
				["x-stainless-retry-count", "0"],
				["x-stainless-timeout", "600"],
			],
		},
		binding: { operation, call },
	});
}
export function compatibleDraft(
	origin = "https://guard.example",
	facts: Readonly<Record<string, string>> = {},
): ProviderCall {
	const endpoint = `${origin}/v1/chat/completions`;
	return {
		profile: "chat-completions-v1",
		candidate: {
			method: "POST",
			url: endpoint,
			headers: [["content-type", "application/json"]],
			body: encode({
				model: draft.model,
				messages: [
					{ role: "system", content: draft.system },
					{ role: "user", content: draft.prompt },
				],
				response_format: { type: "json_object" },
				stream: true,
				stream_options: { include_usage: true },
			}),
		},
		binding: {
			draft,
			endpoint,
			settings: { kind: "compatible", format: "json_object", allowPlaintextLan: false },
			...facts,
		},
	};
}

export const entries = ["execute", "stream"] as const;
export type Entry = (typeof entries)[number];
export interface ProviderAnswer {
	readonly answer: HostFetchResult;
	readonly chunks: readonly HostNotification[];
}
/** Runs one request to its end through either entry of a broker. */
export async function complete(
	entry: Entry,
	broker: ProviderHttpBroker,
	{ profile, candidate, binding }: ProviderCall,
	reference: string | undefined,
	credential: CredentialBinding | undefined,
	signal: AbortSignal = new AbortController().signal,
	fence?: ProviderNativeCurrentnessFence,
): Promise<ProviderAnswer> {
	const chunks: HostNotification[] = [];
	if (entry === "execute") {
		const answer = await broker.execute(
			profile,
			candidate,
			binding,
			reference,
			credential,
			signal,
			fence,
		);
		return { answer, chunks };
	}
	const handle = broker.stream(
		profile,
		candidate,
		binding,
		reference,
		credential,
		signal,
		async (chunk) => {
			chunks.push(chunk);
		},
		fence,
	);
	handle.start();
	const [answer] = await Promise.all([handle.response, handle.completion]);
	return { answer, chunks };
}

export interface ProviderPeer {
	/** Answers each request; an empty model list until a test sets it. */
	reply: (response: ServerResponse) => void;
	/** Name lookups and connections made inside reach(). */
	lookups: number;
	dials: number;
	readonly requests: {
		readonly line: string;
		readonly headers: IncomingMessage["headers"];
	}[];
	reset(): void;
	reach<T>(work: () => T): T;
	close(): Promise<void>;
}
const emptyList = (response: ServerResponse): void => {
	response.setHeader("content-type", "application/json");
	response.end('{"object":"list","data":[]}');
};
/** An HTTPS peer on loopback that stands in for every provider host. */
export async function providerPeer(): Promise<ProviderPeer> {
	const tls = await createTlsFixture(["api.openai.com", "api.anthropic.com", "guard.example"]);
	const sockets = new Set<Socket>();
	const server = createServer({ key: tls.key, cert: tls.cert }, (request, response) => {
		peer.requests.push({ line: `${request.method} ${request.url}`, headers: request.headers });
		request.resume();
		request.once("end", () => peer.reply(response));
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const port = (server.address() as AddressInfo).port;
	const peer: ProviderPeer = {
		reply: emptyList,
		lookups: 0,
		dials: 0,
		requests: [],
		reset() {
			peer.reply = emptyList;
			peer.lookups = 0;
			peer.dials = 0;
			peer.requests.length = 0;
		},
		reach: (work) =>
			withNetworkTestHooks(
				{
					ca: tls.ca,
					resolve: async (host) => {
						peer.lookups++;
						return [{ address: isIPv4(host) ? host : "8.8.8.8", family: 4 }];
					},
					dial: () => {
						peer.dials++;
						return { address: "127.0.0.1", family: 4, port };
					},
				},
				work,
			),
		async close() {
			const closed = new Promise<void>((resolve) => server.close(() => resolve()));
			for (const socket of sockets) socket.destroy();
			await closed;
		},
	};
	return peer;
}
