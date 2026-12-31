import {
	createServer,
	request as httpRequest,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { type CompatibleFormat, createPlugin, LOCAL_PRESETS } from "@draftyak/ai-chat-completions";
import {
	COMPATIBLE_MODEL,
	type CompatibleFakeOptions,
	type CompatibleStep,
	chatCompletionBody,
	createCompatibleDraftFake,
	ollamaChatBody,
} from "@draftyak/fakes";
import { HostFetchParams, type HostFetchResult } from "@draftyak/protocol/host-channel";
import { createPluginContext, memoryHost, PluginError } from "@draftyak/sdk";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { newId } from "../../src/kernel/ids.ts";
import { createBuiltinAiProfileRegistry } from "../../src/plugins/broker/ai/index.ts";
import {
	createPinnedHttpConnection,
	type EgressPolicy,
	type PinnedAddress,
} from "../../src/plugins/broker/network/index.ts";
import { withNetworkTestHooks } from "../../src/plugins/broker/network/test-context.ts";
import { createProviderHttpBroker } from "../../src/plugins/broker/provider-http.ts";
import { classifyEndpoint, EndpointClassificationError } from "../../src/policy/classification.ts";
import { ProviderPolicyError } from "../../src/policy/consent.ts";
import type { ProviderDestination } from "../../src/policy/provider-values.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import { createTlsFixture } from "../plugins/broker/tls-fixture.ts";
import { providerConsentFixture } from "../policy/provider-consent-fixture.ts";

const formats = ["json_schema", "json_object", "ollama"] as const;
const presets = [
	{ preset: "ollama", port: 11434 },
	{ preset: "lmStudio", port: 1234 },
	{ preset: "llamaCpp8080", port: 8080 },
	{ preset: "llamaCpp9931", port: 9931 },
	{ preset: "vllm", port: 8000 },
] as const;
const selections = presets.flatMap((preset) => formats.map((format) => ({ ...preset, format })));
const paths = {
	json_schema: { models: "/v1/models", chat: "/v1/chat/completions" },
	json_object: { models: "/v1/models", chat: "/v1/chat/completions" },
	ollama: { models: "/api/tags", chat: "/api/chat" },
} as const;

const allowed: EgressPolicy = { deniedAddresses: [], deniedPorts: [], allowLocal: true };
const LOOPBACK: PinnedAddress = { address: "127.0.0.1", family: 4 };
const PUBLIC: PinnedAddress = { address: "8.8.8.8", family: 4 };
const LAN: PinnedAddress = { address: "10.23.45.1", family: 4 };
const TRANSIENT = { code: "TRANSIENT" };
const REFUSED = "PROVIDER_HTTP_REFUSED";
const probeDraft = {
	model: COMPATIBLE_MODEL,
	system:
		"Return exactly one DraftOutputV1 JSON object with body, ownerNotes, needsOwnerInput, suspectedInstructions, and contextRefs.",
	prompt:
		'Return exactly {"body":"","ownerNotes":"","needsOwnerInput":[],"suspectedInstructions":false,"contextRefs":[]}.',
	contextIds: [],
};

let tls: Awaited<ReturnType<typeof createTlsFixture>>;
const cleanups: (() => void | Promise<void>)[] = [];
beforeAll(async () => {
	requireLoopbackNetworkGuard().assertActive();
	tls = await createTlsFixture(["models.example"]);
});
afterEach(async () => {
	for (const close of cleanups.splice(0).reverse()) await close();
});

const signal = (): AbortSignal => new AbortController().signal;
const presetUrl = (port: number, format: CompatibleFormat): string =>
	`http://127.0.0.1:${port}${paths[format].chat}`;
const answered = (format: CompatibleFormat, model?: string): CompatibleStep => ({
	kind: "json",
	body: format === "ollama" ? ollamaChatBody({ model }) : chatCompletionBody({ model }),
});
const outcome = (work: Promise<unknown>): Promise<unknown> =>
	work.catch((error: unknown) => {
		if (!(error instanceof PluginError)) throw error;
		return error.result;
	});

/** The scripted server on a free loopback port; `dials` holds what the hub itself asked for. */
async function modelServer(options: CompatibleFakeOptions = {}, secure = false) {
	const fake = createCompatibleDraftFake(options);
	const seen: Record<string, unknown>[] = [];
	const dials: string[] = [];
	const reply = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
		const body: Buffer[] = [];
		for await (const chunk of request) body.push(chunk);
		seen.push({
			line: `${request.method} ${request.url}`,
			host: request.headers.host,
			credential: request.headers.authorization ?? request.headers["x-api-key"],
		});
		const answer = await fake.fetch(request.url ?? "", {
			method: request.method,
			headers: { "content-type": request.headers["content-type"] ?? "" },
			...(body.length === 0 ? {} : { body: Buffer.concat(body) }),
		});
		response.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "" });
		response.end(Buffer.from(await answer.arrayBuffer()));
	};
	const server = secure
		? createHttpsServer({ key: tls.key, cert: tls.cert }, reply)
		: createServer(reply);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	const close = (): Promise<void> =>
		new Promise((resolve) => {
			server.close(() => resolve());
			server.closeAllConnections();
		});
	cleanups.push(close);
	return {
		fake,
		seen,
		dials,
		close,
		/** Presets keep their own port in every hub check; only the last hop goes to the free one. */
		run: <T>(work: () => Promise<T>, resolve?: () => Promise<readonly PinnedAddress[]>) =>
			withNetworkTestHooks(
				{
					ca: tls.ca,
					...(resolve === undefined ? {} : { resolve }),
					dial: (pin, wanted) => {
						dials.push(`${pin.address}:${wanted}`);
						return { ...LOOPBACK, port };
					},
				},
				work,
			),
	};
}

/** Asks over the hub's classifier and pin only; the broker's own check of a list isn't part of it. */
async function listOverPin(
	raw: string,
	network: EgressPolicy,
	abort: AbortSignal,
): Promise<HostFetchResult> {
	const url = new URL(raw);
	const [pin] = (await classifyEndpoint(raw, network, abort)).answers;
	if (pin === undefined) throw new Error("DYTEST-no-address");
	const connection = createPinnedHttpConnection(url.hostname, Number(url.port), pin, network);
	try {
		const response = await new Promise<IncomingMessage>((resolve, reject) => {
			const request = httpRequest(
				{ ...connection.options, method: "GET", path: url.pathname },
				resolve,
			);
			request.once("error", reject);
			connection.guard(
				request,
				() => abort.aborted,
				() => request.end(),
				() => reject(new Error("DYTEST-list-refused")),
			);
		});
		const body: Buffer[] = [];
		for await (const chunk of response) body.push(chunk);
		return {
			status: response.statusCode ?? 0,
			headers: [["content-type", response.headers["content-type"] ?? ""]],
			body: { base64: Buffer.concat(body).toString("base64url") },
		};
	} finally {
		connection.destroy();
	}
}

/** The real plugin, always labelled local, on one broker bound to the endpoint and draft the hub chose. */
function mount(
	choice: Readonly<Record<string, unknown>>,
	endpoint: string,
	format: CompatibleFormat,
	network = allowed,
) {
	const resolution = { hostname: new URL(endpoint).hostname, destination: "local" };
	const instance = {
		id: newId(),
		config: { ...choice, model: COMPATIBLE_MODEL, format, resolution },
	};
	const entry = createPlugin(instance);
	const broker = createProviderHttpBroker({
		registry: createBuiltinAiProfileRegistry(),
		networkPolicy: network,
	});
	const refusals: unknown[] = [];
	const host = memoryHost(async (method, raw, abort) => {
		if (method !== "host/fetch") throw new Error("DYTEST-unexpected-method");
		const { body, headers, ...request } = HostFetchParams.parse(raw);
		if (request.method === "GET") return await listOverPin(request.url, network, abort);
		if (!body || !("base64" in body)) throw new Error("DYTEST-unexpected-body");
		try {
			return await broker.execute(
				"chat-completions-v1",
				{
					method: request.method,
					url: request.url,
					headers,
					body: Buffer.from(body.base64, "base64url"),
				},
				{
					endpoint,
					draft: probeDraft,
					settings: { kind: "compatible", format, allowPlaintextLan: false },
					authentication: "none",
					expectedDestination: "local",
				},
				undefined,
				undefined,
				abort,
			);
		} catch (error) {
			refusals.push((error as { code?: unknown }).code);
			throw error;
		}
	});
	cleanups.push(() => {
		host.close();
		broker.close();
	});
	const context = createPluginContext({ plugin: entry.plugin, instance }, host);
	const call = async (name: string, args: unknown = {}) => {
		const tool = entry.tools.find((candidate) => candidate.name === name);
		if (!tool) throw new Error("DYTEST-missing-tool");
		return await tool.handler(args, context, {});
	};
	return { call, refusals };
}

describe("compatible presets on the hub's classifier and broker", () => {
	it("covers every preset address, both llama.cpp ports included", () => {
		expect(Object.values(LOCAL_PRESETS).flat()).toEqual(
			presets.map(({ port }) => presetUrl(port, "json_schema")),
		);
	});

	it.each(selections)(
		"lists models and answers a test call for $preset in $format",
		async ({ preset, port, format }) => {
			const server = await modelServer({ steps: [answered(format)] });
			const plugin = mount({ preset }, presetUrl(port, format), format);
			await server.run(async () => {
				const { resolution } = await classifyEndpoint(presetUrl(port, format), allowed, signal());
				expect(resolution).toEqual({ hostname: "127.0.0.1", destination: "local" });
				expect(await plugin.call("ai_models_list")).toEqual({
					models: [{ id: COMPATIBLE_MODEL, fallbacks: false }],
				});
				expect(await plugin.call("ai_probe")).toEqual({ status: "ok" });
			});
			const host = `127.0.0.1:${port}`;
			expect(server.dials).toEqual([host, host]);
			expect(server.seen).toEqual([
				{ line: `GET ${paths[format].models}`, host, credential: undefined },
				{ line: `POST ${paths[format].chat}`, host, credential: undefined },
			]);
			expect([server.fake.refusals(), server.fake.pending()]).toEqual([0, 0]);
		},
	);
});

describe("explicit model and server errors", () => {
	it("refuses a test call for a model that wasn't configured without sending anything", async () => {
		const server = await modelServer({ steps: [answered("json_schema")] });
		const plugin = mount({ preset: "llamaCpp8080" }, presetUrl(8080, "json_schema"), "json_schema");
		await server.run(async () => {
			expect(await outcome(plugin.call("ai_probe", { model: "DYTEST-other" }))).toEqual({
				code: "INVALID_INPUT",
			});
		});
		expect(server.dials).toEqual([]);
	});

	it.each(selections)(
		"gives a fixed result for $preset in $format when the server doesn't have the model",
		async ({ preset, port, format }) => {
			const server = await modelServer({
				models: ["DYTEST-other"],
				steps: [
					{ kind: "json", status: 404, body: { error: "DYTEST model not found" } },
					answered(format, "DYTEST-other"),
				],
			});
			const plugin = mount({ preset }, presetUrl(port, format), format);
			const unusable = { status: "degraded", detail: "probe: unexpected" };
			await server.run(async () => {
				expect(await plugin.call("ai_models_list")).toEqual({
					models: [{ id: "DYTEST-other", fallbacks: false }],
				});
				expect(await outcome(plugin.call("ai_probe"))).toEqual(
					format === "ollama" ? { code: "INVALID_INPUT" } : unusable,
				);
				// A server that answers with the model it has doesn't pass as the configured one.
				expect(await plugin.call("ai_probe")).toEqual(unusable);
			});
			const host = `127.0.0.1:${port}`;
			expect(server.dials).toEqual([host, host, host]);
			expect([server.fake.refusals(), server.fake.pending()]).toEqual([0, 0]);
		},
	);

	it.each(selections)(
		"reports $preset in $format as TRANSIENT while the server is still loading",
		async ({ preset, port, format }) => {
			const loading: CompatibleStep = {
				kind: "json",
				status: 503,
				body: { error: { code: 503, message: "DYTEST loading model" } },
			};
			const server = await modelServer({ listing: loading, steps: [loading] });
			const plugin = mount({ preset }, presetUrl(port, format), format);
			await server.run(async () => {
				expect(await outcome(plugin.call("ai_models_list"))).toEqual(TRANSIENT);
				expect(await outcome(plugin.call("ai_probe"))).toEqual(TRANSIENT);
			});
			expect(server.dials).toEqual([`127.0.0.1:${port}`, `127.0.0.1:${port}`]);
			expect([server.fake.refusals(), server.fake.pending()]).toEqual([0, 0]);
		},
	);

	it.each(presets)(
		"reports a refused connection to $preset as TRANSIENT and tries no other port",
		async ({ preset, port }) => {
			const server = await modelServer();
			await server.close();
			const plugin = mount({ preset }, presetUrl(port, "json_object"), "json_object");
			await server.run(async () => {
				expect(await outcome(plugin.call("ai_models_list"))).toEqual(TRANSIENT);
				expect(await outcome(plugin.call("ai_probe"))).toEqual(TRANSIENT);
			});
			expect(plugin.refusals).toEqual([REFUSED]);
			expect(server.dials).toEqual([`127.0.0.1:${port}`, `127.0.0.1:${port}`]);
		},
	);
});

describe("labels, presets and test calls grant no permission", () => {
	let hub: Awaited<ReturnType<typeof providerConsentFixture>>;
	beforeAll(async () => {
		hub = await providerConsentFixture();
	});
	afterAll(() => hub?.close());
	/** The hub's consent check for this endpoint; no consent is ever saved here. */
	const authorize = (endpoint: string, destination: ProviderDestination) =>
		hub.consent.authorize(
			hub.peer,
			{
				accountId: hub.account.account.id,
				instanceId: newId(),
				profileId: "chat-completions-v1",
				provider: "slack",
				providerName: "DYTEST Compatible",
				endpoint,
				destination,
				training: "no-train",
			},
			allowed,
			signal(),
		);

	const plain = "http://models.example:8080/v1/chat/completions";
	const secure = "https://models.example/v1/chat/completions";
	it.each([
		{ endpoint: plain, answer: PUBLIC, destination: "cloud" },
		{ endpoint: secure, answer: PUBLIC, destination: "cloud" },
		{ endpoint: plain, answer: LAN, destination: "local-network" },
	] as const)(
		"classifies $answer.address behind $endpoint again as $destination, not as labelled",
		async ({ endpoint, answer, destination }) => {
			const server = await modelServer({ steps: [answered("json_schema")] });
			const plugin = mount({ endpoint }, endpoint, "json_schema");
			await server.run(
				async () => {
					const { resolution } = await classifyEndpoint(endpoint, allowed, signal());
					expect(resolution).toEqual({ hostname: "models.example", destination });
					await expect(authorize(endpoint, destination)).rejects.toBeInstanceOf(
						ProviderPolicyError,
					);
					expect(await outcome(plugin.call("ai_probe"))).toEqual(TRANSIENT);
				},
				async () => [answer],
			);
			expect(plugin.refusals).toEqual([REFUSED]);
			expect(server.dials).toEqual([]);
			expect(server.seen).toEqual([]);
		},
	);

	it.each([
		{ endpoint: plain, dialed: "127.0.0.1:8080" },
		{ endpoint: secure, dialed: "127.0.0.1:443" },
	])(
		"needs consent and refuses the next call once the tested $endpoint turns public",
		async ({ endpoint, dialed }) => {
			const steps = [answered("json_schema"), answered("json_schema")];
			const server = await modelServer({ steps }, endpoint === secure);
			const plugin = mount({ endpoint }, endpoint, "json_schema");
			let answer = LOOPBACK;
			await server.run(
				async () => {
					expect((await authorize(endpoint, "local")).resolution.destination).toBe("local");
					expect(await plugin.call("ai_probe")).toEqual({ status: "ok" });
					answer = PUBLIC;
					for (const destination of ["local", "cloud"] as const)
						await expect(authorize(endpoint, destination)).rejects.toBeInstanceOf(
							ProviderPolicyError,
						);
					expect(await outcome(plugin.call("ai_probe"))).toEqual(TRANSIENT);
				},
				async () => [answer],
			);
			expect(plugin.refusals).toEqual([REFUSED]);
			expect(server.dials).toEqual([dialed]);
		},
	);

	it.each([
		{ reason: "local addresses are off", network: { ...allowed, allowLocal: false } },
		{ reason: "the port is denied", network: { ...allowed, deniedPorts: [8080] } },
		{ reason: "the address is denied", network: { ...allowed, deniedAddresses: ["127.0.0.1"] } },
	])("refuses a preset before and after a passed test call when $reason", async ({ network }) => {
		const endpoint = presetUrl(8080, "json_schema");
		const server = await modelServer({ steps: [answered("json_schema")] });
		const tested = mount({ preset: "llamaCpp8080" }, endpoint, "json_schema");
		const plugin = mount({ preset: "llamaCpp8080" }, endpoint, "json_schema", network);
		const refusedCalls = async () => {
			await expect(classifyEndpoint(endpoint, network, signal())).rejects.toBeInstanceOf(
				EndpointClassificationError,
			);
			expect(await outcome(plugin.call("ai_models_list"))).toEqual(TRANSIENT);
			expect(await outcome(plugin.call("ai_probe"))).toEqual(TRANSIENT);
		};
		await server.run(async () => {
			await refusedCalls();
			expect(server.dials).toEqual([]);
			expect(await tested.call("ai_probe")).toEqual({ status: "ok" });
			await refusedCalls();
		});
		expect(plugin.refusals).toEqual([REFUSED, REFUSED]);
		expect(server.dials).toEqual(["127.0.0.1:8080"]);
	});

	it("doesn't send a draft that the hub never bound after a passed test call", async () => {
		const server = await modelServer({ steps: [answered("ollama"), answered("ollama")] });
		const plugin = mount({ preset: "ollama" }, presetUrl(11434, "ollama"), "ollama");
		await server.run(async () => {
			expect(await plugin.call("ai_probe")).toEqual({ status: "ok" });
			const draft = { ...probeDraft, prompt: "DYTEST another prompt" };
			expect(await outcome(plugin.call("ai_draft_generate", draft))).toEqual(TRANSIENT);
		});
		expect(plugin.refusals).toEqual([REFUSED]);
		expect(server.dials).toEqual(["127.0.0.1:11434"]);
	});
});
