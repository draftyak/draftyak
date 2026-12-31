import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import type { Fake } from "@draftyak/fakes";
import type { ChannelHubUnderTest, MockHubOptions } from "@draftyak/plugin-testkit";
import { headersSha256, sha256Hex } from "@draftyak/protocol/hash";
import type { HostFetchParams } from "@draftyak/protocol/host-channel";
import { type PluginManifestV1, validateManifest } from "@draftyak/protocol/manifest";
import { SEND_TICKET_META, type SendTicket } from "@draftyak/protocol/send-ticket";
import { HostError } from "@draftyak/sdk";
import { expect } from "vitest";
import { probeRequest } from "../../../../../packages/plugin-testkit/test/fixtures/ai-provider-compatible-http/fixture.ts";
import { AuditChain } from "../../../src/audit/chain.ts";
import {
	type CredentialBinding,
	type CredentialValue,
	CredentialVault,
} from "../../../src/credentials/vault.ts";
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
	type ProviderHostCall,
} from "../../../src/plugins/broker/host.ts";
import {
	type ChannelHostBinding,
	createChannelHostFetch,
} from "../../../src/plugins/broker/host-fetch.ts";
import { withNetworkTestHooks } from "../../../src/plugins/broker/network/test-context.ts";
import { createProviderHttpBroker } from "../../../src/plugins/broker/provider-http.ts";
import { validateDiscovery } from "../../../src/plugins/discovery/index.ts";
import {
	createPluginSupervisor,
	LIVENESS_INTERVAL_MS,
	LIVENESS_TIMEOUT_MS,
	type PluginActivation,
	type PluginHostHandler,
	PluginHostRefusal,
	type PluginSurface,
	READING_TIMEOUT_MS,
	RSS_INTERVAL_MS,
	STARTUP_MS,
	type SupervisedProcess,
} from "../../../src/plugins/supervisor/index.ts";
import { HubStore } from "../../../src/store/store.ts";
import { FakeClock } from "../../kernel/fake-clock.ts";
import { migrations, nativeBinding } from "../../store/helpers.ts";
import { createTlsFixture } from "../broker/tls-fixture.ts";
import { sdkBundle } from "../supervisor-bundles.ts";
import { epoch, makeRoots, ulid, until } from "../supervisor-helpers.ts";
import { HUB_REQUEST } from "./recorder.ts";

const ANTHROPIC = "api.anthropic.com";
/** Every provider of the examples. All of them are dialled on this machine. */
const HOSTS = [
	"gmail.googleapis.com",
	"slack.com",
	"api.openai.com",
	ANTHROPIC,
	"compatible.example.invalid",
];
/** What belongs to one connection, and the credential that only the hub may add. */
const NOT_PASSED_ON = [
	"authorization",
	"connection",
	"content-length",
	"host",
	"transfer-encoding",
	"x-api-key",
];
const networkPolicy = { deniedAddresses: [], deniedPorts: [] };
/** Real time for a look at a plugin. The first memory reading starts a program on Windows. */
const LOOK_MS = 60_000;

/** The plugin that runs now, with the credential that the hub holds for it. */
interface Running {
	readonly manifest: Exclude<PluginManifestV1, { readonly kind: "tool" }>;
	readonly activation: PluginActivation;
	readonly process: SupervisedProcess;
	/** What it answered each time the supervisor looked at it. */
	readonly surfaces: readonly PluginSurface[];
	readonly credential: CredentialBinding;
	readonly reference: string;
}

/** One case: its fakes, its approved sends and what the hub refused meanwhile. */
interface Session {
	readonly fakes: ReadonlyMap<string, Fake>;
	readonly tickets: string[];
	readonly blobs: Map<string, Uint8Array>;
	/** Host requests of the plugin that have no answer yet. */
	readonly open: Set<Promise<unknown>>;
	/** The provider requests among them that haven't reached a fake. */
	readonly asked: string[];
	readonly auditedBefore: number;
	refused: number;
	disabled: boolean;
}

export interface ContractHub {
	/** Runs the plugin of one case; the cases of a plugin share its process. */
	readonly createHub: (options: MockHubOptions) => Promise<ChannelHubUnderTest>;
	/** How many processes a plugin has needed. */
	started(pluginId: string): number;
	/** What the hub asked a plugin's provider for by itself, in order. */
	requestsOfItsOwn(pluginId: string): readonly string[];
}

/** The AI call that the hub would have fixed for what the case compares the request with. */
function providerCall(
	options: MockHubOptions,
	operation: string,
	signal: AbortSignal,
): ProviderHostCall | undefined {
	const responses = options.responsesHttp?.find((row) => row.operation === operation);
	if (responses?.operation === "ai_draft_generate")
		return {
			profile: "responses-api-v1",
			binding: {
				draft: responses.draft,
				endpoint: `${responses.origin}/v1/responses`,
				settings: { kind: "responses" },
			},
		};
	if (responses !== undefined) {
		const profile = "responses-api-v1";
		const input = responses.operation === "ai_probe" ? { model: responses.model } : {};
		const configuration = { profile, endpoint: `${responses.origin}/v1` };
		return { profile, binding: { operation, configuration, input } };
	}
	const messages = options.messagesHttp?.find((row) => row.operation === operation);
	if (messages?.operation === "ai_draft_generate")
		return {
			profile: "messages-api-v1",
			binding: {
				draft: messages.draft,
				endpoint: `${messages.origin}/v1/messages`,
				settings: {
					kind: "messages",
					effort: "medium",
					maxTokens: 16_000,
					stream: "omit",
					fallback: true,
				},
			},
		};
	if (messages !== undefined) {
		const configuration = { profile: "messages-api-v1", endpoint: messages.origin } as const;
		const call = beginMessagesMetadataCall(
			messages.operation === "ai_probe"
				? { operation: messages.operation, configuration, input: { model: messages.model } }
				: { operation: messages.operation, configuration, input: {} },
			signal,
		);
		return {
			profile: "messages-api-v1",
			binding: { operation, call },
			metadataSignal: signal,
		};
	}
	const compatible = options.compatibleHttp?.find((row) => row.operation === operation);
	// The broker can compare drafts alone, so it has nothing for the model list of such a server.
	if (compatible === undefined || compatible.operation === "ai_models_list") return undefined;
	const { endpoint, format } = compatible.config;
	return {
		profile: "chat-completions-v1",
		binding: {
			draft: compatible.operation === "ai_draft_generate" ? compatible.draft : probeRequest(),
			endpoint,
			settings: { kind: "compatible", format, allowPlaintextLan: false },
		},
	};
}

/**
 * The hub's supervisor, broker, vault, ticket ledger and audit log behind the kit's contract cases.
 * The plugins are real processes, and every provider request of theirs goes through TLS to the
 * fakes of the case that runs. What it opens is closed by `cleanups`, in reverse order.
 */
export async function openContractHub(cleanups: (() => unknown)[]): Promise<ContractHub> {
	const secret = `DYTEST-${randomBytes(20).toString("hex")}`;
	const roots = makeRoots();
	cleanups.push(() => roots.cleanup());
	const staging = path.join(roots.base, "staging");
	mkdirSync(staging);
	const bundle = await sdkBundle(
		"../../contracts/server.ts",
		path.join(roots.bundles, "contracts"),
		staging,
	);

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
	const ledger = new SendTicketLedger(store, audit, vault, masterKey);
	const attempts = new SendTicketStorage(store, audit, vault, masterKey, systemClock);
	cleanups.push(() => attempts.destroy());

	let running: Running | undefined;
	let session: Session | undefined;
	const processes = new Map<string, number>();
	const ownRequests = new Map<string, string[]>();

	/** Answers as the provider does, once the request carries the credential from the vault. */
	async function provide(request: IncomingMessage): Promise<Response> {
		const { method = "", url: target = "", headers } = request;
		const body = await buffer(request);
		const host = headers.host?.replace(/:443$/, "") ?? "";
		const fake = session?.fakes.get(host);
		if (session === undefined || running === undefined || fake === undefined)
			return new Response(null, { status: 421 });
		const presented = host === ANTHROPIC ? headers["x-api-key"] : headers.authorization;
		if (presented !== (host === ANTHROPIC ? secret : `Bearer ${secret}`))
			return new Response(null, { status: 401 });
		const passed = new Headers();
		for (const [name, value] of Object.entries(headers))
			if (typeof value === "string" && !NOT_PASSED_ON.includes(name)) passed.set(name, value);
		const url = `https://${host}${target}`;
		const asked = session.asked.indexOf(`${method} ${url}`);
		if (asked >= 0) session.asked.splice(asked, 1);
		else {
			passed.set(HUB_REQUEST, "1");
			const { id } = running.manifest;
			ownRequests.set(id, [...(ownRequests.get(id) ?? []), `${method} ${target}`]);
		}
		return await fake.fetch(url, {
			method,
			headers: passed,
			redirect: "manual",
			...(body.length > 0 ? { body } : {}),
		});
	}

	const tls = await createTlsFixture(HOSTS);
	const server = createServer({ key: tls.key, cert: tls.cert }, (request, response) => {
		void provide(request)
			.then(async (reply) => {
				response.writeHead(reply.status, Object.fromEntries(reply.headers));
				response.end(Buffer.from(await reply.arrayBuffer()));
			})
			.catch(() => response.destroy());
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	cleanups.push(() => {
		server.closeAllConnections();
		server.close();
	});
	const { port } = server.address() as AddressInfo;
	const hooks = {
		ca: tls.ca,
		resolve: async () => [{ address: "8.8.8.8", family: 4 as const }],
		dial: () => ({ address: "127.0.0.1", family: 4 as const, port }),
	};

	const broker = createProviderHttpBroker({
		vault,
		registry: createBuiltinAiProfileRegistry(),
		networkPolicy,
	});
	cleanups.push(() => broker.close());
	const channelFetch = createChannelHostFetch({
		store,
		audit,
		vault,
		clock: systemClock,
		networkPolicy,
		tickets: ledger,
		bindingFor: ({ instanceId }): ChannelHostBinding | undefined => {
			if (running?.manifest.kind !== "channel" || !("profile" in running.manifest.egress))
				return undefined;
			if (running.process.instanceId !== instanceId) return undefined;
			return {
				accountId: running.credential.ownerId,
				profile: running.manifest.egress.profile,
				accountMode: "full",
				credential: running.reference,
			};
		},
		async readBlob(_binding, { ref }) {
			const bytes = session?.blobs.get(ref);
			if (bytes === undefined) throw new Error("DYTEST unknown blob");
			return bytes;
		},
		// What the hub is to do with a plugin that breaks the send rules: it is disabled at once.
		onMisuse() {
			if (session !== undefined) session.disabled = true;
			void running?.activation.revoke("disable");
		},
	});
	const handler = createPluginHostHandler({
		processFor: () => running?.process,
		channelFetch: (...args) => withNetworkTestHooks(hooks, () => channelFetch(...args)),
		provider: {
			execute: (...args) => withNetworkTestHooks(hooks, () => broker.execute(...args)),
			stream: (...args) => withNetworkTestHooks(hooks, () => broker.stream(...args)),
		},
		providerCallFor: ({ invocation }) => invocation as ProviderHostCall | undefined,
		onChanged: async () => {},
		clock: systemClock,
	});
	const host: PluginHostHandler = {
		async request(method, params, context) {
			const current = session;
			if (current === undefined) throw new PluginHostRefusal("DENIED");
			const fetched = method === "host/fetch" ? (params as HostFetchParams) : undefined;
			const line = `${fetched?.method} ${fetched?.url}`;
			if (fetched !== undefined) current.asked.push(line);
			const answer = handler.request(method, params, context);
			current.open.add(answer);
			try {
				return await answer;
			} catch (error) {
				// A TIMEOUT says that the provider gave no usable answer; any other code is a refusal.
				if (!(error instanceof PluginHostRefusal) || error.code !== "TIMEOUT") current.refused++;
				throw error;
			} finally {
				current.open.delete(answer);
				const unsent = current.asked.indexOf(line);
				if (unsent >= 0) current.asked.splice(unsent, 1);
			}
		},
	};

	// Its time moves only when a look at the plugin is due, so no case waits for one.
	const clock = new FakeClock();
	const supervisor = await createPluginSupervisor({
		dataRoot: roots.dataRoot,
		stdioRoot: roots.stdioRoot,
		host,
		clock,
		onEvent(event) {
			if (event.type === "spawned")
				processes.set(event.pluginId, (processes.get(event.pluginId) ?? 0) + 1);
		},
	});
	cleanups.push(async () => {
		expect((await supervisor.close()).cleanupFailures).toBe(0);
	});

	const credentials = new Map<string, Pick<Running, "credential" | "reference">>();
	/** The credential of a plugin's account or provider, made when it is first needed. */
	function credentialOf(manifest: Running["manifest"], ownerId: string) {
		const known = credentials.get(manifest.id);
		if (known !== undefined) return known;
		const value: CredentialValue =
			manifest.kind === "ai-provider"
				? { kind: "provider-key", key: secret }
				: manifest.send?.render === "slack-postmessage"
					? { kind: "slack-token", accessToken: secret, expiresAt: null }
					: {
							kind: "gmail-oauth",
							accessToken: secret,
							refreshToken: `${secret}-refresh`,
							expiresAt: Date.now() + 3_600_000,
						};
		const credential: CredentialBinding =
			value.kind === "provider-key"
				? { ownerKind: "provider", ownerId, kind: value.kind }
				: { ownerKind: "account", ownerId, kind: value.kind };
		const reference = store.write((tx) => vault.createInTransaction(tx, credential, value));
		const made = { credential, reference };
		credentials.set(manifest.id, made);
		return made;
	}

	/** The plugin of a case: the one that runs already, or a new process in the place of another. */
	async function pluginOf(options: MockHubOptions): Promise<Running> {
		const checked = validateManifest(options.plugin.manifest);
		if (!checked.ok || checked.manifest.kind === "tool")
			throw new Error("DYTEST this hub can't run the plugin");
		const { manifest } = checked;
		if (running?.manifest.id === manifest.id && !running.activation.revoked) return running;
		await running?.activation.revoke("uninstall");
		const surfaces: PluginSurface[] = [];
		let approved: string | undefined;
		const activation = await supervisor.activate(
			{
				pluginId: manifest.id,
				generation: "g1",
				bundle,
				manifest,
				// As an activated plugin is held to it: the surface that was approved, each time.
				acceptSurface(surface) {
					const found = validateDiscovery(manifest.kind, surface.discover, surface.tools);
					if (!found.ok) return false;
					approved ??= found.digest;
					surfaces.push(surface);
					return found.digest === approved;
				},
			},
			{ epoch: epoch() },
		);
		running = {
			manifest,
			activation,
			process: activation.instance(ulid()),
			surfaces,
			...credentialOf(manifest, options.account?.id ?? newId()),
		};
		return running;
	}

	/** Moves time to the supervisor's next look at the plugin, and gives what the plugin answered. */
	async function look({ surfaces }: Running): Promise<PluginSurface> {
		// Time that passes during a memory reading or another look would count against the plugin.
		const busy = [READING_TIMEOUT_MS, LIVENESS_TIMEOUT_MS, STARTUP_MS];
		await until(() => {
			const waits = clock.pending().map(({ ms }) => ms);
			return waits.includes(RSS_INTERVAL_MS) && !waits.some((ms) => busy.includes(ms));
		}, LOOK_MS);
		const seen = surfaces.length;
		clock.advance(LIVENESS_INTERVAL_MS);
		await until(() => surfaces.length > seen, LOOK_MS);
		return surfaces.at(-1) as PluginSurface;
	}

	const lastAudited = (): number =>
		store.read(
			(db) => db.get<{ seq: number | null }>("SELECT max(seq) AS seq FROM main.audit_events")?.seq,
		) ?? 0;
	const stateOf = (ticketId: string): string | undefined =>
		attempts.read((tx) => attempts.find(tx, "ticket_id", ticketId))?.state;

	async function createHub(options: MockHubOptions): Promise<ChannelHubUnderTest> {
		if (session !== undefined) throw new Error("DYTEST one case at a time");
		const plugin = await pluginOf(options);
		const { manifest, process: handle, credential, reference } = plugin;
		const current: Session = {
			fakes: new Map(options.upstreams.map((fake) => [fake.host, fake])),
			tickets: [],
			blobs: new Map(),
			open: new Set(),
			asked: [],
			auditedBefore: lastAudited(),
			refused: 0,
			disabled: false,
		};
		session = current;

		const hub: ChannelHubUnderTest = {
			manifest,
			discover: async () => (await look(plugin)).discover as Record<string, unknown>,
			listTools: async () => (await look(plugin)).tools as Record<string, unknown>,
			async call(name, args, meta = {}, { onProgress } = {}) {
				const { [SEND_TICKET_META]: sendTicket, progressToken, ...others } = meta;
				if (session !== current || Object.keys(others).length > 0)
					throw new Error("DYTEST the hub can't make this call");
				const ended = new AbortController();
				const invocation = providerCall(options, name, ended.signal);
				try {
					return (await handle.callTool(name, args, {
						...(invocation ? { invocation: { ...invocation, reference, credential } } : {}),
						...(sendTicket === undefined ? {} : { sendTicket: sendTicket as SendTicket }),
						...(onProgress === undefined
							? {}
							: {
									onProgress: (update) =>
										onProgress({
											jsonrpc: "2.0",
											method: "notifications/progress",
											params: { progressToken: progressToken as string, ...update },
										}),
								}),
					})) as Record<string, unknown>;
				} catch (error) {
					throw current.disabled ? new HostError("DENIED") : error;
				} finally {
					ended.abort();
				}
			},
			host: {
				get auditComplete() {
					try {
						store.read((db) => audit.verify(db));
					} catch {
						return false;
					}
					// A redeemed ticket always gets an outcome, an unknown one included.
					return !current.tickets.some((id) =>
						["REDEEMED", "SENDING"].includes(stateOf(id) ?? "REDEEMED"),
					);
				},
				get denials() {
					const rows = store.read((db) =>
						db.all<{ action: string }>(
							"SELECT action FROM main.audit_events WHERE seq > ? AND actor_id = ? AND action LIKE 'broker.denied.%' ORDER BY seq",
							[current.auditedBefore, handle.instanceId],
						),
					);
					const reasons = rows.map(({ action }) => action.slice("broker.denied.".length));
					// Some refusals have no row of their own, such as one of a redirect.
					while (reasons.length < current.refused) reasons.push("denied");
					return reasons.map((reason) => ({
						reason: reason === "ticket_missing" ? "TICKET_UNKNOWN" : reason.toUpperCase(),
					}));
				},
				get disabled() {
					return current.disabled;
				},
				mintTicket({ outboxId, method, url, headers, body, deliverBy }) {
					if (credential.kind !== "gmail-oauth" && credential.kind !== "slack-token")
						throw new Error("DYTEST only a channel sends");
					const { kind: credentialKind, ownerId: accountId } = credential;
					const ticket = store.write((tx) =>
						attempts.insertInTransaction(tx, {
							accountId,
							credentialReference: reference,
							credentialGeneration: 1,
							credentialKind,
							epoch: 1,
							contentHash: sha256Hex("DYTEST content"),
							flagsHash: sha256Hex("DYTEST flags"),
							notBefore: null,
							deliverBy,
							outboxId,
							instanceId: handle.instanceId,
							method,
							url,
							contentType: headers[0]?.[1] ?? "",
							headers,
							body,
							approvedHeadersSha256: headersSha256(headers),
							approvedBodySha256: sha256Hex(body),
						}),
					);
					current.tickets.push(ticket.id);
					return ticket;
				},
				hasTicket: (ticketId) => stateOf(ticketId) === "ISSUED",
				putBlob(bytes) {
					const ref = newId();
					current.blobs.set(ref, Uint8Array.from(bytes));
					return { ref };
				},
			},
			async close() {
				if (session !== current) return;
				await Promise.allSettled(current.open);
				session = undefined;
			},
		};
		try {
			// A process starts with its first call, and only a running one can be looked at.
			await hub.call(manifest.kind === "channel" ? "channel_describe" : "ai_describe", {});
		} catch (error) {
			await hub.close();
			throw error;
		}
		return hub;
	}

	return {
		createHub,
		started: (pluginId) => processes.get(pluginId) ?? 0,
		requestsOfItsOwn: (pluginId) => ownRequests.get(pluginId) ?? [],
	};
}
