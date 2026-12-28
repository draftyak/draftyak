import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { type CompatibleFormat, createPlugin } from "@draftyak/ai-chat-completions";
import {
	COMPATIBLE_MODEL,
	type CompatibleFakeOptions,
	createCompatibleFake,
} from "@draftyak/fakes";
import { HostFetchParams } from "@draftyak/protocol/host-channel";
import { createPluginContext, memoryHost } from "@draftyak/sdk";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CredentialVault } from "../../../src/credentials/vault.ts";
import { newId } from "../../../src/kernel/ids.ts";
import {
	type CompatibleMetadataBindingWithoutNetwork,
	createBuiltinAiProfileRegistry,
} from "../../../src/plugins/broker/ai/index.ts";
import { withNetworkTestHooks } from "../../../src/plugins/broker/network/test-context.ts";
import {
	createProviderHttpBroker,
	ProviderHttpError,
	type ProviderStreamSink,
} from "../../../src/plugins/broker/provider-http.ts";
import { canary, cleanupFixtures, provider, vaultFixture } from "../../credentials/helpers.ts";
import { requireLoopbackNetworkGuard } from "../../helpers/loopback-network.ts";
import { createTlsFixture } from "./tls-fixture.ts";

const MAIL = "DYTEST mail text";
const LOOPBACK = "127.0.0.1";
const PUBLIC = "8.8.8.8";
const plain = "http://models.example:8080";
const secure = "https://models.example";
const formats = ["json_schema", "json_object", "ollama"] as const;
const listPath = (format: CompatibleFormat): string =>
	format === "ollama" ? "/api/tags" : "/v1/models";
const signal = (): AbortSignal => new AbortController().signal;

const credential = provider();
const secret = canary();
let tls: Awaited<ReturnType<typeof createTlsFixture>>;
let vault: CredentialVault;
let reference: string;
const cleanups: (() => void | Promise<void>)[] = [];
beforeAll(async () => {
	requireLoopbackNetworkGuard().assertActive();
	tls = await createTlsFixture(["models.example"]);
	const stored = await vaultFixture();
	vault = stored.vault;
	reference = stored.create(credential, { kind: "provider-key", key: secret });
});
afterEach(async () => {
	for (const close of cleanups.splice(0).reverse()) await close();
});
afterAll(cleanupFixtures);

interface Setup extends CompatibleFakeOptions {
	readonly format?: CompatibleFormat;
	readonly withKey?: boolean;
}
/** The broker and one configured scripted server; `dials` holds what the broker asked for. */
async function connect(origin: string, first: string, setup: Setup = {}) {
	const { format = "json_schema", withKey = false, ...scripted } = setup;
	const fake = createCompatibleFake(scripted);
	const seen: unknown[] = [];
	const dials: string[] = [];
	let address = first;
	const reply = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
		const body: Buffer[] = [];
		for await (const chunk of request) body.push(chunk);
		const { connection: _connection, ...headers } = request.headers;
		const line = `${request.method} ${request.url}`;
		seen.push({ line, headers, body: Buffer.concat(body).toString() });
		const answer = await fake.fetch(request.url ?? "", { redirect: "manual" });
		response.writeHead(answer.status, Object.fromEntries(answer.headers));
		response.end(Buffer.from(await answer.arrayBuffer()));
	};
	const server =
		origin === secure
			? createHttpsServer({ key: tls.key, cert: tls.cert }, reply)
			: createServer(reply);
	await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
	const { port } = server.address() as AddressInfo;
	const broker = createProviderHttpBroker({
		registry: createBuiltinAiProfileRegistry(),
		networkPolicy: { deniedAddresses: [], deniedPorts: [], allowLocal: true },
		vault,
	});
	cleanups.push(() => {
		broker.close();
		server.closeAllConnections();
		return new Promise((resolve) => server.close(() => resolve()));
	});
	const destination = first === PUBLIC ? "cloud" : "local";
	const endpoint = `${origin}${format === "ollama" ? "/api/chat" : "/v1/chat/completions"}`;
	const binding: CompatibleMetadataBindingWithoutNetwork = {
		operation: "ai_models_list",
		configuration: { profile: "chat-completions-v1", endpoint, format, allowPlaintextLan: false },
		input: {},
		authentication: withKey ? "provider-key" : "none",
		expectedDestination: destination,
	};
	const stream = (request: unknown, abort: AbortSignal, sink: ProviderStreamSink) =>
		broker.stream(
			"chat-completions-v1",
			request,
			binding,
			withKey ? reference : undefined,
			withKey ? credential : undefined,
			abort,
			sink,
		);
	const run = <T>(work: () => Promise<T>): Promise<T> =>
		withNetworkTestHooks(
			{
				ca: tls.ca,
				resolve: async () => [{ address, family: 4 }],
				dial: (pin, wanted) => {
					dials.push(`${pin.address}:${wanted}`);
					return { address: LOOPBACK, family: 4, port };
				},
			},
			work,
		);
	return {
		seen,
		dials,
		move(next: string): void {
			address = next;
		},
		/** One request as given, read to its end. */
		send: (changes: object = {}): Promise<number> =>
			run(async () => {
				const request = { method: "GET", url: `${origin}${listPath(format)}`, headers: [] };
				const handle = stream({ ...request, ...changes }, signal(), async () => undefined);
				handle.start();
				await handle.completion;
				return (await handle.response).status;
			}),
		/** The real plugin's model list. */
		list: (): Promise<unknown> =>
			run(async () => {
				const resolution = { hostname: "models.example", destination };
				const config = { endpoint, model: COMPATIBLE_MODEL, format, resolution };
				const instance = { id: newId(), config };
				const entry = createPlugin(instance);
				const host = memoryHost(async (method, raw, abort) => {
					if (method !== "host/fetch") throw new Error("DYTEST-unexpected-method");
					const { stream: _stream, ...request } = HostFetchParams.parse(raw);
					const handle = stream(request, abort, async (chunk) => host.notify(chunk));
					const result = await handle.response;
					setImmediate(() => handle.start());
					return result;
				});
				cleanups.push(() => host.close());
				const context = createPluginContext({ plugin: entry.plugin, instance }, host, signal());
				const tool = entry.tools.find(({ name }) => name === "ai_models_list");
				return await tool?.handler({}, context, {});
			}),
	};
}

describe("a compatible server's model list through the HTTP broker", () => {
	it.each(formats)("lists the models of a local server without a key in %s", async (format) => {
		const models = [COMPATIBLE_MODEL, "DYTEST-other"];
		const hub = await connect(plain, LOOPBACK, { format, models });
		expect(await hub.list()).toEqual({ models: models.map((id) => ({ id, fallbacks: false })) });
		expect(hub.dials).toEqual(["127.0.0.1:8080"]);
		const headers = { host: "models.example:8080", "accept-encoding": "identity" };
		expect(hub.seen).toEqual([{ line: `GET ${listPath(format)}`, headers, body: "" }]);
	});

	it.each(formats)("adds the stored key over HTTPS and never returns it in %s", async (format) => {
		const hub = await connect(secure, PUBLIC, { format, withKey: true });
		expect(await hub.list()).toEqual({ models: [{ id: COMPATIBLE_MODEL, fallbacks: false }] });
		expect(hub.dials).toEqual(["8.8.8.8:443"]);
		const authorization = `Bearer ${secret}`;
		const headers = { host: "models.example", "accept-encoding": "identity", authorization };
		expect(hub.seen).toEqual([{ line: `GET ${listPath(format)}`, headers, body: "" }]);
	});

	it.each([
		{ mode: "without a key", origin: plain, withKey: false },
		{ mode: "with a key", origin: secure, withKey: true },
	])(
		"refuses a name that moves from a local to a public address $mode before connecting",
		async ({ origin, withKey }) => {
			const hub = await connect(origin, LOOPBACK, { withKey });
			expect(await hub.send()).toBe(200);
			hub.move(PUBLIC);
			await expect(hub.send()).rejects.toThrow(ProviderHttpError);
			expect(hub.dials).toHaveLength(1);
			expect(hub.seen).toHaveLength(1);
		},
	);

	it("never sends a key over plain HTTP", async () => {
		const hub = await connect(plain, LOOPBACK, { withKey: true });
		await expect(hub.send()).rejects.toThrow(ProviderHttpError);
		expect(hub.dials).toEqual([]);
	});

	it.each([
		{ place: "the body", changes: { body: Buffer.from(MAIL) } },
		{ place: "a header", changes: { headers: [["x-note", MAIL]] } },
		{ place: "the query", changes: { url: `${plain}/v1/models?q=${encodeURIComponent(MAIL)}` } },
		{
			place: "a completion",
			changes: {
				method: "POST",
				url: `${plain}/v1/chat/completions`,
				headers: [["content-type", "application/json"]],
				body: Buffer.from(JSON.stringify({ messages: [{ role: "user", content: MAIL }] })),
			},
		},
	])("connects to nothing when a request carries mail text in $place", async ({ changes }) => {
		const hub = await connect(plain, LOOPBACK);
		await expect(hub.send(changes)).rejects.toThrow(ProviderHttpError);
		expect(hub.dials).toEqual([]);
	});

	it.each([
		{ answer: "a redirect", status: 307, body: {} },
		{ answer: "501 models", body: { data: Array.from({ length: 501 }, () => ({ id: "DYTEST" })) } },
		{ answer: "over 1 MiB", body: { data: [{ id: "DYTEST", note: "x".repeat(1_048_576) }] } },
	])("refuses $answer with and without a key", async ({ status = 200, body }) => {
		const listing = { kind: "json", status, headers: { location: "/api/tags" }, body } as const;
		for (const hub of [
			await connect(secure, PUBLIC, { withKey: true, listing }),
			await connect(plain, LOOPBACK, { listing }),
		]) {
			await expect(hub.send()).rejects.toThrow(ProviderHttpError);
			expect(hub.seen).toHaveLength(1);
		}
	});
});
