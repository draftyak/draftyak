import { Buffer } from "node:buffer";
import { ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { DraftOutcome, DraftRequest } from "@draftyak/protocol/ai-provider-v1";
import {
	HOST_DRAFT_IDLE_TIMEOUT_MS,
	HOST_DRAFT_TOTAL_TIMEOUT_MS,
	HOST_MAX_FRAME_BYTES,
	HostFetchParams,
} from "@draftyak/protocol/host-channel";
import { PluginManifestV1 } from "@draftyak/protocol/manifest";
import { HostError } from "@draftyak/sdk/host";
import { type CredentialBinding, CredentialVault } from "../credentials/vault.ts";
import { captureDraftData } from "../drafts/revisions.ts";
import { WorkDatabase, type WorkScope } from "../jobs/database.ts";
import { fields } from "../jobs/values.ts";
import {
	type AiProviderSettings,
	createBuiltinAiProfileRegistry,
} from "../plugins/broker/ai/index.ts";
import { captureEgressPolicy, type EgressPolicy } from "../plugins/broker/network/index.ts";
import {
	createProviderHttpBroker,
	type ProviderHttpBroker,
	type ProviderHttpStream,
} from "../plugins/broker/provider-http.ts";
import { type PluginCallWatch, watchPluginCall } from "../plugins/supervisor/call-watchdog.ts";
import { createPluginOutputPump } from "../plugins/supervisor/output-pump.ts";
import {
	encodePluginBootstrapFrame,
	encodePluginHostFrame,
	type PluginWireFrame,
} from "../plugins/supervisor/tagged-wire.ts";
import type { EndpointClassification } from "../policy/classification.ts";
import { captureProviderConsentTarget, type ProviderConsentTarget } from "../policy/consent.ts";
import {
	type DraftProvider,
	type DraftProviderCall,
	DraftProviderError,
	readDraftResult,
} from "./provider.ts";

export interface CompatibleDraftSettings {
	readonly model: string;
	readonly format: "json_schema" | "json_object" | "ollama";
	readonly allowPlaintextLan: boolean;
}
export interface CompatibleDraftProcessOptions {
	readonly child: ChildProcessWithoutNullStreams;
	readonly database: WorkDatabase;
	readonly network: EgressPolicy;
	readonly target: ProviderConsentTarget;
	readonly settings: CompatibleDraftSettings;
	readonly manifest: PluginManifestV1;
	/** The instance's stored key. Without one, only a server on this computer is asked. */
	readonly key?: { readonly vault: CredentialVault; readonly reference: string };
}
interface Key {
	readonly vault: CredentialVault;
	readonly reference: string;
	readonly binding: CredentialBinding;
}
interface Call {
	readonly id: number;
	readonly request: DraftRequest;
	readonly host: DraftProviderCall;
	readonly controller: AbortController;
	readonly resolve: (value: unknown) => void;
	readonly reject: (error: DraftProviderError) => void;
	readonly streams: Set<ProviderHttpStream>;
	watch: PluginCallWatch<unknown> | undefined;
	/** The monotonic time of the last sign of work, once the child has the call. */
	progressAt: number;
	fetched: boolean;
	responseDelivered: boolean;
	disclosed: boolean;
	answered: boolean;
	/** The hub ended the call, or the child broke it off. */
	stopped: boolean;
}
/** The child's own timers can end a call this much before the hub's do. */
const TIMER_SKEW_MS = 1_000;
const sqlFor = WorkDatabase.prototype.sql;
const killChild = ChildProcess.prototype.kill;
const describeCredential = CredentialVault.prototype.describeInTransaction;

/**
 * The compatible plugin in a child process of its own. The caller has launched the child with the
 * right entry and permissions and hands it over: from then on only this provider reads, writes and
 * stops it. If the constructor throws, the caller still has to stop the child.
 */
export class NativeCompatibleDraftProcess implements DraftProvider {
	readonly target: ProviderConsentTarget;
	readonly model: string;
	readonly #child: ChildProcessWithoutNullStreams;
	readonly #database: WorkDatabase;
	readonly #broker: ProviderHttpBroker;
	readonly #key: Key | undefined;
	readonly #settings: CompatibleDraftSettings;
	readonly #manifest: PluginManifestV1;
	readonly #closed: Promise<void>;
	readonly #pump: ReturnType<typeof createPluginOutputPump>;
	readonly #work = new Set<Promise<unknown>>();
	readonly #hostControllers = new Map<string, AbortController>();
	#writes: Promise<void> = Promise.resolve();
	#call: Call | undefined;
	#keyGeneration: number | undefined;
	#sequence = 0;
	#bootstrapped = false;
	#closing = false;
	#physicalClosed = false;
	#closePromise: Promise<void> | undefined;
	#failed = false;

	constructor({
		child,
		database,
		network,
		target,
		settings,
		manifest,
		key,
	}: CompatibleDraftProcessOptions) {
		if (
			!(child instanceof ChildProcess) ||
			child.exitCode !== null ||
			child.signalCode !== null ||
			!child.stdin ||
			!child.stdout ||
			!child.stderr ||
			child.stdout === child.stderr
		)
			throw new DraftProviderError();
		this.#child = child;
		this.#database = database;
		this.target = captureProviderConsentTarget(target);
		const selected = fields(captureDraftData(settings), ["model", "format", "allowPlaintextLan"]);
		if (
			typeof selected.model !== "string" ||
			selected.model.length < 1 ||
			selected.model.length > 256 ||
			/[^!-~]/.test(selected.model) ||
			!["json_schema", "json_object", "ollama"].includes(selected.format as string) ||
			typeof selected.allowPlaintextLan !== "boolean"
		)
			throw new DraftProviderError();
		this.model = selected.model;
		this.#settings = Object.freeze({
			model: selected.model,
			format: selected.format as CompatibleDraftSettings["format"],
			allowPlaintextLan: selected.allowPlaintextLan,
		});
		const declared = PluginManifestV1.parse(captureDraftData(manifest));
		if (
			declared.kind !== "ai-provider" ||
			declared.egress.profile !== "chat-completions-v1" ||
			this.target.profileId !== declared.egress.profile ||
			declared.credentials.mode !== "brokered" ||
			declared.auth.kind !== "none"
		)
			throw new DraftProviderError();
		this.#manifest = declared;
		if (key) {
			if (!key.vault || typeof key.reference !== "string" || key.reference.length > 256)
				throw new DraftProviderError();
			this.#key = Object.freeze({
				vault: key.vault,
				reference: key.reference,
				binding: Object.freeze({
					ownerKind: "provider",
					ownerId: this.target.instanceId,
					kind: "provider-key",
				}),
			});
		}
		this.#broker = createProviderHttpBroker({
			registry: createBuiltinAiProfileRegistry(),
			...(this.#key === undefined ? {} : { vault: this.#key.vault }),
			networkPolicy: captureEgressPolicy(network),
		});
		this.#closed = new Promise<void>((resolve) =>
			child.once("close", () => {
				this.#physicalClosed = true;
				this.#fail();
				resolve();
			}),
		);
		child.once("exit", () => this.#fail());
		child.on("error", () => this.#fail());
		child.stdin.on("error", () => this.#fail());
		this.#pump = createPluginOutputPump([child.stdout, child.stderr], (frame) => {
			this.#frame(frame);
		});
		this.#retain(
			this.#pump.failure.then((error) => {
				if (error) this.#fail();
			}),
		);
	}
	#over(): boolean {
		return (
			this.#closing ||
			this.#failed ||
			this.#physicalClosed ||
			this.#child.exitCode !== null ||
			this.#child.signalCode !== null
		);
	}
	/** The process still runs and the key is the one the last request went out with. */
	revalidate(scope: WorkScope): void {
		if (this.#over()) throw new DraftProviderError();
		if (!this.#key) return;
		let generation: number;
		try {
			({ generation } = describeCredential.call(
				this.#key.vault,
				sqlFor.call(this.#database, scope),
				this.#key.reference,
				this.#key.binding,
			));
		} catch {
			throw new DraftProviderError("KEY_REFUSED");
		}
		this.#keyGeneration ??= generation;
		if (this.#keyGeneration !== generation) throw new DraftProviderError("KEY_REFUSED");
	}
	#retain<T>(work: Promise<T>): Promise<T> {
		this.#work.add(work);
		void work.then(
			() => this.#work.delete(work),
			() => this.#work.delete(work),
		);
		return work;
	}
	#stop(call: Call): void {
		call.stopped = true;
		call.controller.abort();
	}
	/** The call's report counts for its streams too, a delivered chunk only for the stream it is from. */
	#progress(call: Call, reported: boolean): void {
		if (call.controller.signal.aborted) return;
		call.progressAt = performance.now();
		call.host.onProgress();
		call.watch?.progress();
		if (reported) for (const stream of call.streams) stream.progress?.();
	}
	#fail(): void {
		this.#failed = true;
		if (this.#call) {
			this.#stop(this.#call);
			this.#call.reject(new DraftProviderError());
		}
		for (const controller of this.#hostControllers.values()) controller.abort();
	}
	#write(bytes: Uint8Array, disclosure?: Call): Promise<void> {
		if (bytes.byteLength > HOST_MAX_FRAME_BYTES + 2)
			return Promise.reject(new DraftProviderError());
		const pending = this.#writes.then(
			() =>
				new Promise<void>((resolve, reject) => {
					if (this.#closing || this.#failed || this.#physicalClosed) {
						reject(new DraftProviderError());
						return;
					}
					try {
						if (disclosure) this.#assertCurrent(disclosure);
					} catch {
						reject(new DraftProviderError());
						return;
					}
					this.#child.stdin.write(bytes, (error) =>
						error ? reject(new DraftProviderError()) : resolve(),
					);
				}),
		);
		this.#writes = pending;
		this.#retain(pending);
		void pending.catch(() => this.#fail());
		return pending;
	}
	#hostFrame(value: unknown, disclosure?: Call): Promise<void> {
		return this.#write(encodePluginHostFrame(Buffer.from(JSON.stringify(value))), disclosure);
	}
	#assertCurrent(call: Call): void {
		call.controller.signal.throwIfAborted();
		if (this.#call !== call || this.#over()) throw new DraftProviderError();
		call.host.assertCurrent();
	}
	async #current(call: Call): Promise<EndpointClassification["resolution"]> {
		call.controller.signal.throwIfAborted();
		const resolution = await call.host.authorize();
		if (!this.#key && resolution.destination !== "local") throw new DraftProviderError();
		this.#assertCurrent(call);
		return resolution;
	}
	#frame(frame: PluginWireFrame): void {
		if (this.#closing || this.#failed) return;
		if (frame.kind === "host") {
			if (frame.message.method === "host/cancel") {
				this.#hostControllers.get(frame.message.params.requestId)?.abort();
				return;
			}
			const request = frame.message;
			if (this.#hostControllers.has(request.id) || this.#hostControllers.size >= 16) {
				this.#fail();
				return;
			}
			const controller = new AbortController();
			this.#hostControllers.set(request.id, controller);
			const original = Promise.resolve().then(async () => {
				const call = this.#call;
				// This hub issues no listener yet, so it knows none of them.
				if (
					!call ||
					request.method !== "host/fetch" ||
					request.listener !== undefined ||
					call.fetched
				)
					throw new HostError("DENIED");
				call.fetched = true;
				const params = HostFetchParams.parse(request.params);
				if (
					params.method !== "POST" ||
					params.url !== this.target.endpoint ||
					params.stream !== true ||
					params.saveAs !== undefined ||
					params.sendTicket !== undefined ||
					params.lookupPermit !== undefined ||
					!params.body ||
					!("base64" in params.body)
				)
					throw new HostError("DENIED");
				const { destination } = await this.#current(call);
				const signal = AbortSignal.any([controller.signal, call.controller.signal]);
				signal.throwIfAborted();
				const settings: AiProviderSettings = {
					kind: "compatible",
					format: this.#settings.format,
					allowPlaintextLan: this.#settings.allowPlaintextLan,
				};
				const assertNativeCurrent = (): undefined => {
					this.#assertCurrent(call);
					return undefined;
				};
				const stream = this.#broker.stream(
					"chat-completions-v1",
					{
						method: params.method,
						url: params.url,
						headers: params.headers,
						body: Buffer.from(params.body.base64, "base64url"),
					},
					{
						draft: call.request,
						settings,
						endpoint: this.target.endpoint,
						authentication: this.#key ? "provider-key" : "none",
						expectedDestination: destination,
					},
					this.#key?.reference,
					this.#key?.binding,
					signal,
					// Cancellation can end the broker's wait before the sink has settled.
					(notification) =>
						this.#retain(
							Promise.resolve().then(async () => {
								await this.#current(call);
								await this.#hostFrame(notification, call);
								this.#progress(call, false);
							}),
						),
					assertNativeCurrent,
				);
				call.streams.add(stream);
				this.#retain(stream.completion);
				try {
					const result = await stream.response;
					await this.#current(call);
					await this.#hostFrame({ jsonrpc: "2.0", id: request.id, result }, call);
					call.responseDelivered = true;
					stream.start();
				} catch {
					stream.cancel();
					throw new HostError("DENIED");
				}
			});
			this.#retain(original);
			this.#retain(
				original
					.catch(async () => {
						try {
							await this.#hostFrame({
								jsonrpc: "2.0",
								id: request.id,
								error: { code: -32000, message: "Host request refused", data: { code: "DENIED" } },
							});
						} catch {
							this.#fail();
						}
					})
					.finally(() => this.#hostControllers.delete(request.id)),
			);
			return;
		}
		const value = frame.value;
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			this.#fail();
			return;
		}
		const message = value as Record<string, unknown>;
		const call = this.#call;
		if (message.method === "notifications/progress") {
			const params = message.params as { progressToken?: unknown } | null | undefined;
			if (call && params?.progressToken === call.id) this.#progress(call, true);
			return;
		}
		if (
			!call ||
			message.jsonrpc !== "2.0" ||
			message.id !== call.id ||
			message.error !== undefined
		) {
			this.#fail();
			return;
		}
		call.resolve(message.result);
	}

	async generate(request: DraftRequest, host: DraftProviderCall): Promise<DraftOutcome> {
		if (
			this.#over() ||
			this.#call ||
			this.#sequence >= Number.MAX_SAFE_INTEGER ||
			request.model !== this.model ||
			request.contextIds.length !== 0
		)
			throw new DraftProviderError();
		const controller = new AbortController();
		let resolve!: (value: unknown) => void, reject!: (error: DraftProviderError) => void;
		const terminal = new Promise<unknown>((yes, no) => {
			resolve = yes;
			reject = no;
		});
		const call: Call = {
			id: ++this.#sequence,
			request,
			host,
			controller,
			resolve,
			reject,
			streams: new Set(),
			watch: undefined,
			progressAt: Number.POSITIVE_INFINITY,
			fetched: false,
			responseDelivered: false,
			disclosed: false,
			answered: false,
			stopped: false,
		};
		this.#call = call;
		this.#keyGeneration = undefined;
		let askedAt = Number.POSITIVE_INFINITY;
		void terminal.catch(() => {});
		const onAbort = () => {
			for (const stream of call.streams) stream.cancel();
			if (!call.disclosed) return;
			const cancel = Buffer.from(
				`${JSON.stringify({
					jsonrpc: "2.0",
					method: "notifications/cancelled",
					params: { requestId: call.id, reason: "Cancelled" },
				})}\n`,
			);
			this.#retain(this.#write(cancel));
		};
		controller.signal.addEventListener("abort", onAbort, { once: true });
		const abort = () => this.#stop(call);
		host.signal.addEventListener("abort", abort, { once: true });
		try {
			if (host.signal.aborted) abort();
			const resolution = await this.#current(call);
			if (!this.#bootstrapped) {
				await this.#write(
					encodePluginBootstrapFrame(
						Buffer.from(
							JSON.stringify({
								jsonrpc: "2.0",
								method: "host/bootstrap",
								params: {
									instance: {
										id: this.target.instanceId,
										config: {
											provider: { endpoint: this.target.endpoint, ...this.#settings },
											resolution,
											manifest: this.#manifest,
										},
									},
								},
							}),
						),
					),
				);
				this.#bootstrapped = true;
			}
			// Bootstrap/pipe IO is an await: revalidate before disclosing the actual prompt frame.
			await this.#current(call);
			const watch = watchPluginCall(controller, terminal, "draft", () => closeProcess.call(this));
			call.watch = watch;
			call.disclosed = true;
			askedAt = performance.now();
			call.progressAt = askedAt;
			await this.#write(
				Buffer.from(
					`${JSON.stringify({
						jsonrpc: "2.0",
						id: call.id,
						method: "tools/call",
						params: {
							name: "ai_draft_generate",
							arguments: request,
							_meta: {
								"io.modelcontextprotocol/protocolVersion": "2026-07-28",
								"io.modelcontextprotocol/clientCapabilities": {},
								progressToken: call.id,
							},
						},
					})}\n`,
				),
				call,
			);
			const result = await watch.terminal;
			controller.signal.throwIfAborted();
			call.answered = true;
			const outcome = readDraftResult(result, request.contextIds);
			if (
				outcome.model !== this.model ||
				outcome.fallback ||
				!call.fetched ||
				!call.responseDelivered
			)
				throw new DraftProviderError();
			await Promise.all([...call.streams].map((stream) => stream.completion));
			controller.signal.throwIfAborted();
			await this.#current(call);
			return outcome;
		} catch (error) {
			const failure = error instanceof DraftProviderError ? error : new DraftProviderError();
			// The plugin reports the end of its time like any other failure.
			const now = performance.now() + TIMER_SKEW_MS;
			const late =
				!call.stopped &&
				(now - askedAt >= HOST_DRAFT_TOTAL_TIMEOUT_MS ||
					now - call.progressAt >= HOST_DRAFT_IDLE_TIMEOUT_MS);
			for (const stream of call.streams) stream.cancel();
			// The plugin can take another request after it reported an error, but not after a cut call.
			if (!call.answered) {
				this.#stop(call);
				await closeProcess.call(this);
			}
			throw late && failure.reason === "UNAVAILABLE"
				? new DraftProviderError("TIMED_OUT")
				: failure;
		} finally {
			host.signal.removeEventListener("abort", abort);
			controller.signal.removeEventListener("abort", onAbort);
			// An early SDK/RPC answer never releases retained underlying HTTP work.
			await Promise.allSettled([...call.streams].map((stream) => stream.completion));
			await call.watch?.close();
			if (this.#call === call) this.#call = undefined;
		}
	}

	close(): Promise<void> {
		if (this.#closePromise) return this.#closePromise;
		this.#closing = true;
		this.#fail();
		this.#closePromise = Promise.resolve().then(async () => {
			for (const stream of this.#call?.streams ?? []) stream.cancel();
			this.#broker.close();
			let stopFailed = false;
			if (!this.#physicalClosed) {
				try {
					this.#child.stdin.end();
				} catch {
					stopFailed = true;
				}
				try {
					// A child can ignore any other signal, and the hub waits for its end.
					killChild.call(this.#child, "SIGKILL");
				} catch {
					stopFailed = true;
				}
			}
			// The pump also rejects for a bad frame. Its call has failed for that already.
			await Promise.allSettled([this.#closed, this.#pump.drained]);
			while (this.#work.size) await Promise.allSettled([...this.#work]);
			if (stopFailed) throw new DraftProviderError();
		});
		return this.#closePromise;
	}
}

const closeProcess = NativeCompatibleDraftProcess.prototype.close;
