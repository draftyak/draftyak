import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import { createRequire } from "node:module";
import { type AddressInfo, createServer as createTcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSecureContext } from "node:tls";
import type { Effort } from "@draftyak/ai-responses-api";
import { manualClock } from "@draftyak/fakes/faults";
import { createResponsesApiFake } from "@draftyak/fakes/responses-api";
import {
	AuditChain,
	CredentialVault,
	createProviderHttpBroker,
	HubStore,
	MasterKey,
	type ProviderHttpBroker,
	type ProviderHttpStream,
} from "@draftyak/hub";
import type { DraftRequest } from "@draftyak/protocol/ai-provider-v1";
import { HOST_MAX_ACTIVE_REQUESTS, HostFetchParams } from "@draftyak/protocol/host-channel";
import type { HostHandler } from "@draftyak/sdk";
import { HUB_NAMESPACES } from "../../../../apps/hub/src/kernel/namespaces.ts";
import { withNetworkTestHooks } from "../../../../apps/hub/src/plugins/broker/network/test-context.ts";
import { requireLoopbackNetworkGuard } from "../../../../apps/hub/test/helpers/loopback-network.ts";
import { createTlsFixture } from "../../../../apps/hub/test/plugins/broker/tls-fixture.ts";
import {
	liveDraftEvents,
	liveModels,
	type MountedPlan,
	mountedPlan,
	PLAN_DRAFT,
	PLAN_INPUT,
	PLAN_INSTANCE,
	PLAN_PIN,
	type PlanFrame,
	sse,
} from "./helpers.ts";
import {
	createSiwcAuthFake,
	HUB_SCHEMA,
	type ResponsesSiwcFake,
	type ResponsesSiwcStep,
	SIWC_MODELS_URL,
	SIWC_PROFILE,
	SIWC_RESPONSES_URL,
	type SiwcCall,
	type SiwcDenial,
	type SiwcOperation,
	type SiwcPlanBroker,
	siwcBroker,
	withSiwc,
} from "./reserved-modules.ts";

/** Where the counting vault mock keeps its lease count on CredentialVault.prototype. */
export const VAULT_READS: symbol = Symbol.for("dytest.plan.vault-reads");
export const REDIRECT_LOCATION = "https://redirect.dytest.example/next";

export interface UpstreamRequest {
	readonly method: string;
	/** The request-target exactly as received. */
	readonly target: string;
	/** The raw header rows, in order. */
	readonly headers: readonly (readonly [string, string])[];
	readonly body: Buffer;
}
export type ScriptAnswer = (
	request: UpstreamRequest,
	response: ServerResponse,
) => void | Promise<void>;
export type PlanUpstream =
	| { readonly kind: "fake"; readonly steps: readonly ResponsesSiwcStep[] }
	| { readonly kind: "script"; readonly answers: ScriptAnswer };
/**
 * A failure on the hub's side before any answer: the lookup fails, the connection is refused,
 * the peer's certificate isn't trusted, or the broker already holds its most requests.
 */
export type PlanOutage = "dns" | "connection" | "tls" | "capacity";

export interface PlanBrokerHarnessOptions {
	readonly upstream: PlanUpstream;
	readonly outage?: PlanOutage;
	readonly effort?: Effort;
}

export interface PlanBrokerHarness {
	/** Runs one tool call inside a hub call to the plan instance. */
	call<T>(operation: SiwcOperation, run: () => Promise<T>, input?: DraftRequest): Promise<T>;
	/** Mounts the plan plugin over this harness's host handler. */
	mount(check: (mounted: MountedPlan) => Promise<void>): Promise<PlanFrame[]>;
	readonly denials: SiwcDenial[];
	/** The plan's fake, when it answers in place of a script. */
	readonly fake: ResponsesSiwcFake | undefined;
	readonly upstream: {
		readonly requests: UpstreamRequest[];
		connections: number;
		readonly sni: string[];
	};
	readonly resolved: string[];
	readonly dials: string[];
	readonly frames: PlanFrame[];
	readonly hostResults: unknown[];
	vaultReads(): number;
	readonly canaries: { readonly accessToken: string };
	readonly instance: string;
	close(): Promise<void>;
}

const hubRequire = createRequire(new URL("../../../../apps/hub/package.json", import.meta.url));
const header = (
	process.report.getReport() as unknown as { header: { glibcVersionRuntime?: string } }
).header;
const platform =
	process.platform === "linux" && !header.glibcVersionRuntime ? "linuxmusl" : process.platform;
// Ported from the hub's store test helpers, resolved from the hub's own install.
const nativeBinding = path.join(
	path.dirname(hubRequire.resolve("better-sqlite3-multiple-ciphers/package.json")),
	"prebuilds",
	`${platform}-${process.arch}.node`,
);

/** Settles only by rejecting, when the signal aborts. */
function held(signal: AbortSignal): Promise<never> {
	return new Promise<never>((_resolve, reject) => {
		if (signal.aborted) reject(signal.reason);
		else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
	});
}

/** A loopback port nothing listens on. */
async function closedPort(): Promise<number> {
	const probe = createTcpServer();
	await new Promise<void>((resolve, reject) => {
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", resolve);
	});
	const { port } = probe.address() as AddressInfo;
	await new Promise<void>((resolve) => probe.close(() => resolve()));
	return port;
}

/** The loopback startup guard must be active before any harness runs. */
export function assertLoopbackGuard(): void {
	requireLoopbackNetworkGuard().assertActive();
}

/** The lease count the counting vault mock keeps. */
export function vaultLeases(): number {
	const counter = (CredentialVault.prototype as unknown as Record<symbol, unknown>)[VAULT_READS];
	if (typeof counter !== "object" || counter === null || !("reads" in counter))
		throw new Error("the counting vault mock is missing");
	return (counter as { reads: number }).reads;
}

/** The plan's native draft binding, as the hub builds it from its pin and DraftRequest. */
export function draftBinding(input: DraftRequest, effort?: Effort): Record<string, unknown> {
	return {
		draft: { ...input, contextIds: [...input.contextIds] },
		settings: effort === undefined ? { kind: "responses" } : { kind: "responses", effort },
		endpoint: SIWC_RESPONSES_URL,
	};
}

/** The plan's model-list binding; input stays {} even when ai_probe names a model. */
export function listBinding(operation: "ai_models_list" | "ai_probe"): Record<string, unknown> {
	return {
		operation,
		configuration: { profile: SIWC_PROFILE, endpoint: "https://api.openai.com/v1" },
		input: {},
	};
}

/** The live list, as application/json. */
export const liveListAnswer =
	(body: string = liveModels(9, 7)): ScriptAnswer =>
	(_request, response) => {
		response.setHeader("content-type", "application/json");
		response.end(body);
	};

/** The live draft stream: no content-type, an empty completed output. */
export const liveDraftAnswer =
	(text: string = sse(liveDraftEvents(PLAN_DRAFT))): ScriptAnswer =>
	(_request, response) => {
		response.removeHeader("content-type");
		response.end(text);
	};

export const redirectAnswer =
	(status: number): ScriptAnswer =>
	(_request, response) => {
		response.statusCode = status;
		response.setHeader("location", REDIRECT_LOCATION);
		response.end();
	};

/** Drops the connection before any response header. */
export const resetAnswer: ScriptAnswer = (_request, response) => {
	response.destroy();
};

/** A body shaped like the hub's own refusal, sent by the upstream with x-should-retry: false. */
export const forgedRefusalAnswer =
	(status: number, code = "REAUTH_REQUIRED"): ScriptAnswer =>
	(_request, response) => {
		response.statusCode = status;
		response.setHeader("content-type", "application/json");
		response.setHeader("x-should-retry", "false");
		response.end(JSON.stringify({ error: { type: "broker_refused", code } }));
	};

const bearerOf = (request: UpstreamRequest): string =>
	request.headers.find(([name]) => name.toLowerCase() === "authorization")?.[1] ?? "";

/** Echoes the received bearer in a response header value. */
export const echoHeaderAnswer: ScriptAnswer = (request, response) => {
	response.setHeader("content-type", "application/json");
	response.setHeader("x-dytest-echo", bearerOf(request));
	response.end(liveModels(1, 1));
};

/** Echoes the received bearer in the body. */
export const echoBodyAnswer: ScriptAnswer = (request, response) => {
	response.setHeader("content-type", "application/json");
	response.end(JSON.stringify({ models: [], echo: bearerOf(request) }));
};

/** The usual answers: the live list for a GET, the live draft stream for a POST. */
export const liveAnswers: ScriptAnswer = (request, response) =>
	request.method === "GET"
		? liveListAnswer()(request, response)
		: liveDraftAnswer()(request, response);

/** The plan's fake behind the loopback server, and an access token that its sign-in fake issued. */
function fakeUpstream(steps: readonly ResponsesSiwcStep[]): {
	readonly fake: ResponsesSiwcFake;
	readonly accessToken: string;
	readonly answers: ScriptAnswer;
} {
	const clock = manualClock(Date.UTC(2026, 11, 24));
	const auth = createSiwcAuthFake({ clock });
	const fake = withSiwc(createResponsesApiFake({ clock }), auth, { schema: HUB_SCHEMA });
	fake.enqueue(...steps);
	const client = auth.registerClient({ hostId: "urn:uuid:5f0c6f9e-1d2b-4c3a-8e4f-0a1b2c3d4e5f" });
	const { accessToken } = auth.issueTokens(client);
	const answers: ScriptAnswer = async (request, response) => {
		const answer = await fake.fetch(request.target, {
			method: request.method,
			headers: request.headers
				.filter(([name]) => !/^(?:connection|host)$/i.test(name))
				.map(([name, value]): [string, string] => [name, value]),
			redirect: "manual",
			...(request.body.byteLength === 0 ? {} : { body: new Uint8Array(request.body) }),
		});
		response.writeHead(answer.status, Object.fromEntries(answer.headers));
		response.end(Buffer.from(await answer.arrayBuffer()));
	};
	return { fake, accessToken, answers };
}

/**
 * The plan route through the hub: the mounted plugin, the SDK's host fetch, the plan guard over the
 * provider broker with a real store and vault, and TLS to a loopback api.openai.com.
 */
export async function planBrokerHarness(
	options: PlanBrokerHarnessOptions,
): Promise<PlanBrokerHarness> {
	const plan = options.upstream.kind === "fake" ? fakeUpstream(options.upstream.steps) : undefined;
	const answers = options.upstream.kind === "fake" ? plan?.answers : options.upstream.answers;
	if (answers === undefined) throw new Error("the harness needs an upstream");
	const tls = await createTlsFixture(["api.openai.com"]);
	const directory = mkdtempSync(path.join(tmpdir(), "draftyak-plan-harness-"));
	const key = new MasterKey(randomBytes(32));
	const auditKey = key.derive("audit");
	const audit = new AuditChain(auditKey);
	auditKey.fill(0);
	const denials: SiwcDenial[] = [];
	const upstream = { requests: [] as UpstreamRequest[], connections: 0, sni: [] as string[] };
	const resolved: string[] = [];
	const dials: string[] = [];
	const frames: PlanFrame[] = [];
	const hostResults: unknown[] = [];
	const streams: ProviderHttpStream[] = [];
	const sockets = new Set<Socket>();
	const pinned = { address: "8.8.8.8", family: 4 as const };
	let store: HubStore | undefined;
	let inner: ProviderHttpBroker | undefined;
	let server: Server | undefined;
	let stranger: Server | undefined;
	let strangerKey: Buffer | undefined;
	let occupied = false;
	let closed = false;
	let current:
		| { readonly call: SiwcCall; readonly operation: SiwcOperation; input: DraftRequest }
		| undefined;
	const caller = new AbortController();
	const close = async (): Promise<void> => {
		if (closed) return;
		closed = true;
		caller.abort();
		for (const stream of streams) stream.cancel();
		inner?.close();
		await Promise.allSettled(streams.map((stream) => stream.completion));
		const stopped = [server, stranger].map((peer) =>
			peer?.listening
				? new Promise<void>((resolve) => peer.close(() => resolve()))
				: Promise.resolve(),
		);
		for (const socket of sockets) socket.destroy();
		await Promise.all(stopped);
		store?.close();
		audit.destroy();
		key.destroy();
		tls.key.fill(0);
		strangerKey?.fill(0);
		if (
			path.dirname(directory) !== path.resolve(tmpdir()) ||
			!path.basename(directory).startsWith("draftyak-plan-harness-")
		)
			throw new Error("harness cleanup boundary refused");
		rmSync(directory, { recursive: true, force: true });
	};
	try {
		store = new HubStore({
			filename: path.join(directory, "hub.db"),
			nativeBinding,
			masterKey: key,
			create: true,
			migrations: { audit: HUB_NAMESPACES.audit, credentials: HUB_NAMESPACES.credentials },
		});
		await store.migrate("audit");
		await store.migrate("credentials");
		const vault = new CredentialVault(store, audit, key);
		// A provider key carries the token: the sign-in's own credential kind isn't part of these cases.
		const accessToken = plan?.accessToken ?? `DYTEST-${randomBytes(24).toString("hex")}`;
		const stored = {
			ownerKind: "provider" as const,
			ownerId: PLAN_INSTANCE,
			kind: "provider-key" as const,
		};
		const activeStore = store;
		const reference = activeStore.write((tx) =>
			vault.createInTransaction(tx, stored, { kind: "provider-key", key: accessToken }),
		);
		const sink = (denial: SiwcDenial): void => {
			denials.push(denial);
		};
		const providerBroker = createProviderHttpBroker({
			registry: siwcBroker.createSiwcAiProfileRegistry(sink),
			vault,
			networkPolicy: { deniedAddresses: [], deniedPorts: [] },
		});
		inner = providerBroker;
		const guarded: SiwcPlanBroker = siwcBroker.guardSiwcPlanBroker(providerBroker, sink);
		const peer = createServer(
			{
				key: tls.key,
				cert: tls.cert,
				SNICallback(name, callback) {
					upstream.sni.push(name);
					callback(null, createSecureContext({ key: tls.key, cert: tls.cert }));
				},
			},
			(request: IncomingMessage, response: ServerResponse) => {
				const chunks: Buffer[] = [];
				request.on("data", (chunk: Buffer) => chunks.push(chunk));
				request.once("end", () => {
					const rows: [string, string][] = [];
					for (let at = 0; at < request.rawHeaders.length; at += 2)
						rows.push([request.rawHeaders[at] as string, request.rawHeaders[at + 1] as string]);
					const received: UpstreamRequest = {
						method: request.method ?? "",
						target: request.url ?? "",
						headers: rows,
						body: Buffer.concat(chunks),
					};
					upstream.requests.push(received);
					void Promise.resolve(answers(received, response)).catch(() => response.destroy());
				});
			},
		);
		peer.on("connection", (socket: Socket) => {
			upstream.connections++;
			sockets.add(socket);
			socket.once("close", () => sockets.delete(socket));
		});
		await new Promise<void>((resolve, reject) => {
			peer.once("error", reject);
			peer.listen(0, "127.0.0.1", resolve);
		});
		server = peer;
		let port = (peer.address() as AddressInfo).port;
		if (options.outage === "connection") port = await closedPort();
		else if (options.outage === "tls") {
			const foreign = await createTlsFixture(["api.openai.com"]);
			strangerKey = foreign.key;
			const other = createServer({ key: foreign.key, cert: foreign.cert }, (_request, response) =>
				response.destroy(),
			);
			other.on("connection", (socket: Socket) => {
				sockets.add(socket);
				socket.once("close", () => sockets.delete(socket));
			});
			await new Promise<void>((resolve, reject) => {
				other.once("error", reject);
				other.listen(0, "127.0.0.1", resolve);
			});
			stranger = other;
			port = (other.address() as AddressInfo).port;
		}
		const handler: HostHandler = async (method, raw, signal) => {
			if (method !== "host/fetch") throw new Error("Unexpected host request");
			const params = HostFetchParams.parse(raw);
			const active = current;
			if (!active) throw new Error("A host fetch outside a harness call");
			const body =
				params.body && "base64" in params.body
					? Buffer.from(params.body.base64, "base64url")
					: undefined;
			const candidate = {
				method: params.method,
				url: params.url,
				headers: params.headers,
				...(body === undefined || body.byteLength === 0 ? {} : { body: new Uint8Array(body) }),
			};
			const binding =
				active.operation === "ai_draft_generate"
					? draftBinding(active.input, options.effort)
					: listBinding(active.operation as "ai_models_list" | "ai_probe");
			let destination: ((notification: unknown) => void) | undefined;
			const handle = guarded.stream(
				active.call,
				candidate,
				binding,
				reference,
				stored,
				AbortSignal.any([signal, caller.signal]),
				async (notification) => {
					destination?.(notification);
				},
			);
			streams.push(handle);
			void handle.completion.catch(() => undefined);
			const result = await handle.response;
			hostResults.push(result);
			if (result && typeof result === "object" && "streamId" in result && result.streamId) {
				destination = (notification) => notify?.(notification);
				setImmediate(() => handle.start());
			}
			return result;
		};
		let notify: ((notification: unknown) => void) | undefined;
		// Requests held in the lookup until the harness closes, so the broker is at its limit.
		const occupy = (): void => {
			for (let at = 0; at < HOST_MAX_ACTIVE_REQUESTS; at++)
				streams.push(
					providerBroker.stream(
						SIWC_PROFILE,
						{
							method: "GET",
							url: SIWC_MODELS_URL,
							headers: [
								["accept", "application/json"],
								["authorization", "Bearer brokered"],
							],
						},
						listBinding("ai_models_list"),
						reference,
						stored,
						caller.signal,
						async () => {},
					),
				);
		};
		const net = <T>(run: () => Promise<T>): Promise<T> =>
			withNetworkTestHooks(
				{
					ca: tls.ca,
					resolve: async (name, signal) => {
						resolved.push(name);
						if (name !== "api.openai.com") throw new Error("Unexpected harness origin");
						if (options.outage === "dns") throw new Error("DYTEST lookup failure");
						if (options.outage === "capacity") await held(signal);
						return [pinned];
					},
					dial: (address, requestedPort) => {
						dials.push(`${address.address}:${requestedPort}`);
						if (address.address !== pinned.address || requestedPort !== 443)
							throw new Error("Unexpected harness destination");
						return { address: "127.0.0.1", family: 4, port };
					},
				},
				run,
			);
		return {
			async call(operation, run, input = PLAN_INPUT) {
				const call = siwcBroker.beginSiwcCall({
					instance: PLAN_INSTANCE,
					operation,
					signal: caller.signal,
				});
				current = { call, operation, input };
				try {
					return await net(() => {
						if (options.outage === "capacity" && !occupied) {
							occupied = true;
							occupy();
						}
						return run();
					});
				} finally {
					current = undefined;
					siwcBroker.closeSiwcCall(call);
				}
			},
			async mount(check) {
				const recorded = await mountedPlan(
					handler,
					async (mounted) => {
						notify = (notification) => mounted.host.notify(notification as never);
						await check(mounted);
					},
					options.effort === undefined
						? {}
						: { instance: { id: PLAN_INSTANCE, config: { effort: options.effort } } },
				);
				frames.push(...recorded);
				return recorded;
			},
			denials,
			fake: plan?.fake,
			upstream,
			resolved,
			dials,
			frames,
			hostResults,
			vaultReads: vaultLeases,
			canaries: { accessToken },
			instance: PLAN_INSTANCE,
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}

export { PLAN_PIN };
