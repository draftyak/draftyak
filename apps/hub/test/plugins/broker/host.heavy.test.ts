import { randomBytes } from "node:crypto";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import { headersSha256, sha256Hex } from "@draftyak/protocol/hash";
import type { HostFetchParams, HostNotification } from "@draftyak/protocol/host-channel";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { AuditChain } from "../../../src/audit/chain.ts";
import { type CredentialBinding, CredentialVault } from "../../../src/credentials/vault.ts";
import { systemClock } from "../../../src/kernel/clock.ts";
import { newId } from "../../../src/kernel/ids.ts";
import { MasterKey } from "../../../src/kernel/master-key.ts";
import { SendTicketStorage } from "../../../src/outbox/ticket-storage.ts";
import { SendTicketLedger } from "../../../src/outbox/tickets.ts";
import {
	beginMessagesMetadataCall,
	createBuiltinAiProfileRegistry,
} from "../../../src/plugins/broker/ai/index.ts";
import {
	createPluginHostHandler,
	type PluginHostHandlerOptions,
	type ProviderHostCall,
} from "../../../src/plugins/broker/host.ts";
import { createChannelHostFetch } from "../../../src/plugins/broker/host-fetch.ts";
import { withNetworkTestHooks } from "../../../src/plugins/broker/network/test-context.ts";
import {
	createProviderHttpBroker,
	type ProviderHttpStream,
} from "../../../src/plugins/broker/provider-http.ts";
import {
	type CallToolOptions,
	createPluginSupervisor,
	type PluginKind,
	type SupervisedProcess,
} from "../../../src/plugins/supervisor/index.ts";
import { HubStore } from "../../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../../helpers/loopback-network.ts";
import { migrations, nativeBinding } from "../../store/helpers.ts";
import {
	epoch,
	generation,
	lineBundle,
	makeRoots,
	type Roots,
	ulid,
	until,
} from "../supervisor-helpers.ts";
import { createTlsFixture } from "./tls-fixture.ts";

let tls: Awaited<ReturnType<typeof createTlsFixture>>;
const cleanups: (() => void | Promise<void>)[] = [];
const networkPolicy = { deniedAddresses: [], deniedPorts: [] };

beforeAll(async () => {
	requireLoopbackNetworkGuard().assertActive();
	tls = await createTlsFixture(["guard.example", "api.anthropic.com", "slack.com"]);
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Seen {
	readonly path: string;
	readonly headers: IncomingHttpHeaders;
	body: string;
	closed: boolean;
}

/** A TLS provider on this machine: every fixture host name is dialled here. */
async function localProvider(reply: (response: ServerResponse, path: string) => void) {
	const sockets = new Set<Socket>();
	const requests: Seen[] = [];
	const server = createServer({ key: tls.key, cert: tls.cert }, (request, response) => {
		const { url: target = "", headers } = request;
		const seen: Seen = { path: target, headers, body: "", closed: false };
		requests.push(seen);
		response.once("close", () => {
			seen.closed = true;
		});
		request.setEncoding("utf8").on("data", (text: string) => {
			seen.body += text;
		});
		request.once("end", () => reply(response, seen.path));
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(async () => {
		const stopped = new Promise((resolve) => server.close(resolve));
		for (const socket of sockets) socket.destroy();
		await stopped;
	});
	const { port } = server.address() as AddressInfo;
	const hooks = {
		ca: tls.ca,
		resolve: async () => [{ address: "8.8.8.8", family: 4 as const }],
		dial: () => ({ address: "127.0.0.1", family: 4 as const, port }),
	};
	return { requests, hooks };
}

async function openStore() {
	const roots = makeRoots();
	cleanups.push(() => roots.cleanup());
	const masterKey = new MasterKey(randomBytes(32));
	const audit = new AuditChain(masterKey.derive("audit"));
	const store = new HubStore({
		filename: path.join(roots.base, "hub.db"),
		nativeBinding,
		masterKey,
		create: true,
		migrations: {
			audit: path.join(migrations, "audit"),
			credentials: path.resolve(import.meta.dirname, "../../../src/credentials/migrations"),
			tickets: path.resolve(import.meta.dirname, "../../../src/outbox/migrations"),
		},
	});
	cleanups.push(() => {
		store.close();
		audit.destroy();
		masterKey.destroy();
	});
	for (const migration of ["audit", "credentials", "tickets"]) await store.migrate(migration);
	const vault = new CredentialVault(store, audit, masterKey);
	const secret = `DYTEST-${randomBytes(20).toString("hex")}`;
	return { roots, masterKey, audit, store, vault, secret };
}

/** A supervised plugin whose host requests the handler answers through these ports. */
async function startPlugin(
	roots: Roots,
	kind: PluginKind,
	ports: Pick<PluginHostHandlerOptions, "channelFetch" | "provider" | "providerCallFor">,
) {
	const handles = new Map<string, SupervisedProcess>();
	const supervisor = await createPluginSupervisor({
		dataRoot: roots.dataRoot,
		stdioRoot: roots.stdioRoot,
		host: createPluginHostHandler({
			...ports,
			processFor: (context) => handles.get(context.instanceId),
			onChanged: async () => {},
			clock: systemClock,
		}),
	});
	cleanups.push(async () => {
		expect((await supervisor.close()).cleanupFailures).toBe(0);
	});
	const bundle = lineBundle(path.join(roots.bundles, "plugin"));
	const activation = await supervisor.activate(generation(bundle, { kind }), { epoch: epoch() });
	const handle = activation.instance(ulid());
	handles.set(handle.instanceId, handle);
	/** Has the plugin send one fetch and hand back all it received. */
	const fetch = async (
		params: HostFetchParams,
		options: CallToolOptions = {},
		notifications = 0,
	): Promise<unknown[]> => {
		const steps = [
			{ request: { method: "host/fetch", params } },
			...Array.from({ length: notifications }, () => ({ notification: true })),
		];
		const answer = await handle.callTool("run", { do: "host-steps", steps }, options);
		return (answer as { outcomes: unknown[] }).outcomes;
	};
	return { handle, fetch };
}

function unreached(): never {
	throw new Error("DYTEST unreached");
}

/** An AI plugin behind the hub's real provider broker, with one key in the vault. */
async function aiFixture(reply: (response: ServerResponse, path: string) => void) {
	const { roots, store, vault, secret } = await openStore();
	const credential: CredentialBinding = {
		ownerKind: "provider",
		ownerId: newId(),
		kind: "provider-key",
	};
	const reference = store.write((tx) =>
		vault.createInTransaction(tx, credential, { kind: "provider-key", key: secret }),
	);
	const { requests, hooks } = await localProvider(reply);
	const registry = createBuiltinAiProfileRegistry();
	const broker = createProviderHttpBroker({ vault, registry, networkPolicy });
	cleanups.push(() => broker.close());
	const streams: ProviderHttpStream[] = [];
	const { handle, fetch } = await startPlugin(roots, "ai-provider", {
		channelFetch: unreached,
		provider: {
			execute: (...args) => withNetworkTestHooks(hooks, () => broker.execute(...args)),
			stream(...args) {
				const stream = withNetworkTestHooks(hooks, () => broker.stream(...args));
				streams.push(stream);
				return stream;
			},
		},
		// Each test makes its AI call the invocation of the plugin call.
		providerCallFor: ({ invocation }) => ({
			...(invocation as ProviderHostCall),
			reference,
			credential,
		}),
	});
	const revokeKey = () =>
		store.write((tx) => vault.invalidateInTransaction(tx, reference, credential, "revoke"));
	return { handle, fetch, requests, revokeKey, secret, streams };
}

const base64 = (text: string): string => Buffer.from(text).toString("base64url");

describe("a supervised plugin behind the host handler", () => {
	it("gives an AI plugin its answer whole or as a stream, never the key, and stops with it", async () => {
		const answer = JSON.stringify({ text: `DYTEST-${"x".repeat(500)}` });
		const f = await aiFixture((response) => {
			response.writeHead(200, { "content-type": "application/json", "x-dytest": "not passed on" });
			response.end(answer);
		});
		const draft = {
			model: "model-2026-01",
			system: "DYTEST-system",
			prompt: "DYTEST-prompt",
			contextIds: ["c1"],
		};
		const endpoint = "https://guard.example/v1/chat/completions";
		const invocation: ProviderHostCall = {
			profile: "chat-completions-v1",
			binding: {
				draft,
				endpoint,
				settings: { kind: "compatible", format: "json_object", allowPlaintextLan: false },
			},
		};
		const request: HostFetchParams = {
			method: "POST",
			url: endpoint,
			headers: [["content-type", "application/json"]],
			body: {
				base64: base64(
					JSON.stringify({
						model: draft.model,
						messages: [
							{ role: "system", content: draft.system },
							{ role: "user", content: draft.prompt },
						],
						response_format: { type: "json_object" },
						stream: false,
					}),
				),
			},
		};
		const headers = [["content-type", "application/json"]];

		const whole = await f.fetch(request, { invocation });
		expect(whole).toEqual([{ result: { status: 200, headers, body: { base64: base64(answer) } } }]);

		const [opened, ...chunks] = await f.fetch({ ...request, stream: true }, { invocation }, 2);
		const streamId = expect.any(String);
		expect(opened).toEqual({ result: { status: 200, headers, streamId } });
		const params = (chunks as HostNotification[]).map((chunk) => chunk.params);
		expect(params).toMatchObject([
			{ sequence: 0, done: false },
			{ sequence: 1, done: true },
		]);
		const parts = params.map((chunk) => ("base64" in chunk ? chunk.base64 : ""));
		expect(Buffer.concat(parts.map((part) => Buffer.from(part, "base64url"))).toString()).toBe(
			answer,
		);
		await expect(f.streams[0]?.completion).resolves.toBeUndefined();

		expect(f.requests.map((seen) => seen.headers.authorization)).toEqual([
			`Bearer ${f.secret}`,
			`Bearer ${f.secret}`,
		]);
		const facts = await f.handle.callTool("run", { do: "facts" });
		expect(JSON.stringify([whole, opened, chunks, facts])).not.toContain(f.secret);

		// Another endpoint than the hub's own call, then a revoked key: no byte leaves for either.
		const elsewhere = { ...request, url: "https://guard.example/v1/other" };
		expect(await f.fetch(elsewhere, { invocation })).toEqual([{ error: "DENIED" }]);
		f.revokeKey();
		expect(await f.fetch(request, { invocation })).toEqual([{ error: "DENIED" }]);
		expect(f.requests).toHaveLength(2);
	});

	it("follows a model list page by page and drops a hanging page when its own call ends", async () => {
		const model = { id: "DYTEST-model", display_name: "DYTEST", lifecycle: "active" };
		const first = {
			data: [{ ...model, max_input_tokens: null }],
			has_more: true,
			last_id: model.id,
		};
		const f = await aiFixture((response, target) => {
			if (!target.includes("after_id")) response.end(JSON.stringify(first));
		});
		const list = new AbortController();
		const binding = {
			operation: "ai_models_list",
			call: beginMessagesMetadataCall(
				{
					operation: "ai_models_list",
					configuration: { profile: "messages-api-v1", endpoint: "https://api.anthropic.com" },
					input: {},
				},
				list.signal,
			),
		};
		const invocation: ProviderHostCall = {
			profile: "messages-api-v1",
			binding,
			metadataSignal: list.signal,
		};
		const page = (query: string): HostFetchParams => ({
			method: "GET",
			url: `https://api.anthropic.com/v1/models?limit=100${query}`,
			headers: [
				["accept", "application/json"],
				["anthropic-version", "2023-06-01"],
				["user-agent", "Anthropic/JS 0.135.0"],
				["x-api-key", "brokered"],
				["x-stainless-retry-count", "0"],
				["x-stainless-timeout", "600"],
			],
		});
		expect(await f.fetch(page(""), { invocation })).toMatchObject([{ result: { status: 200 } }]);

		const caller = new AbortController();
		const hanging = expect(
			f.fetch(page("&after_id=DYTEST-model"), { invocation, signal: caller.signal }),
		).rejects.toMatchObject({ code: "CALL_CANCELLED" });
		await until(() => f.requests.length === 2);
		expect(f.requests[1]).toMatchObject({ headers: { "x-api-key": f.secret }, closed: false });
		caller.abort();
		await hanging;
		// Well under the broker's own 30 s limit, and although the list's signal never fired.
		await until(() => f.requests[1]?.closed === true, 10_000);
		expect(list.signal.aborted).toBe(false);
	});

	it("lets a channel plugin read its own account and send only what was approved, once", async () => {
		const { roots, store, audit, vault, masterKey, secret } = await openStore();
		const accountId = newId();
		const owner = { ownerKind: "account", ownerId: accountId, kind: "slack-token" } as const;
		const credential = store.write((tx) =>
			vault.createInTransaction(tx, owner, {
				kind: "slack-token",
				accessToken: secret,
				expiresAt: null,
			}),
		);
		const answer = JSON.stringify({ ok: true, messages: [] });
		const { requests, hooks } = await localProvider((response) => {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(answer);
		});
		const url = "https://slack.com/api/chat.postMessage";
		const contentType = "application/json";
		const headers = [["content-type", contentType]] as const;
		const approved = Buffer.from('{"channel":"C0DYTEST","text":"DYTEST approved"}');
		const stored = { ref: newId() };
		const channelFetch = createChannelHostFetch({
			store,
			audit,
			vault,
			clock: systemClock,
			networkPolicy,
			tickets: new SendTicketLedger(store, audit, vault, masterKey),
			bindingFor: ({ instanceId }) =>
				instanceId === handle.instanceId
					? { accountId, profile: "slack-v1", accountMode: "full", credential }
					: undefined,
			readBlob: async (_binding, { ref }) => (ref === stored.ref ? approved : unreached()),
		});
		const { handle, fetch } = await startPlugin(roots, "channel", {
			channelFetch: (...args) => withNetworkTestHooks(hooks, () => channelFetch(...args)),
			provider: { execute: unreached, stream: unreached },
			providerCallFor: unreached,
		});
		const read = await fetch({
			method: "GET",
			url: "https://slack.com/api/conversations.history?channel=C0DYTEST",
			headers: [],
		});
		expect(read).toMatchObject([{ result: { status: 200, body: { base64: base64(answer) } } }]);
		expect(JSON.stringify(read)).not.toContain(secret);

		const send = { method: "POST", url, headers, body: stored } as const;
		expect(await fetch(send)).toEqual([{ error: "DENIED" }]);
		const storage = new SendTicketStorage(store, audit, vault, masterKey, systemClock);
		cleanups.push(() => storage.destroy());
		const sendTicket = store.write((tx) =>
			storage.insertInTransaction(tx, {
				accountId,
				credentialReference: credential,
				credentialGeneration: 1,
				credentialKind: owner.kind,
				epoch: 1,
				contentHash: sha256Hex("DYTEST snapshot"),
				flagsHash: sha256Hex("DYTEST flags"),
				notBefore: null,
				deliverBy: Date.now() + 120_000,
				outboxId: newId(),
				instanceId: handle.instanceId,
				method: "POST",
				url,
				contentType,
				headers,
				body: approved,
				approvedHeadersSha256: headersSha256(headers),
				approvedBodySha256: sha256Hex(approved),
			}),
		);
		expect(await fetch({ ...send, sendTicket })).toMatchObject([{ result: { status: 200 } }]);
		expect(await fetch({ ...send, sendTicket })).toEqual([{ error: "DENIED" }]);
		const authorization = `Bearer ${secret}`;
		expect(requests).toMatchObject([
			{ path: "/api/conversations.history?channel=C0DYTEST", headers: { authorization } },
			{ path: "/api/chat.postMessage", headers: { authorization }, body: approved.toString() },
		]);
	});
});
