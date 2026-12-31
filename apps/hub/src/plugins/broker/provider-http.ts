import { addAbortListener } from "node:events";
import { type ClientRequest, request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { setImmediate as yieldTurn } from "node:timers/promises";
import {
	HOST_DRAFT_IDLE_TIMEOUT_MS,
	HOST_DRAFT_TOTAL_TIMEOUT_MS,
	HOST_MAX_ACTIVE_REQUESTS,
	HOST_MAX_HEADER_BYTES,
	HOST_MAX_STREAM_BYTES,
	HOST_REQUEST_TIMEOUT_MS,
	HostFetchResult,
	HostHeaders,
	type HostNotification,
	HostStreamChunk,
} from "@draftyak/protocol/host-channel";
import type { AiProfile } from "@draftyak/protocol/manifest/ai-http";
import { MAX_INLINE_BYTES } from "@draftyak/protocol/normalized-change";
import { Ulid } from "@draftyak/protocol/scalars";
import {
	type CredentialKindRegistry,
	type CredentialRefusalFacts,
	findProfileCredentialKind,
	isCredentialKindRegistry,
	type RegisteredCredentialKind,
	readCredentialRefusal,
} from "../../credentials/registry.ts";
import {
	type CredentialBinding,
	type CredentialUse,
	CredentialVault,
	type RegisteredCredentialBinding,
} from "../../credentials/vault.ts";
import { newId } from "../../kernel/ids.ts";
import { fields } from "./ai/boundary.ts";
import {
	type AiProfileRegistry,
	type AiRequestLifecycle,
	type AiRequestSnapshot,
	aiRequestEndpoint,
	aiRequestTransport,
	captureAiRequestInputs,
	failAiRequestCapture,
	snapshotVerifiedAiRequest,
	verifiedAiRequestLifecycle,
	verifyCapturedAiRequest,
} from "./ai/index.ts";
import { classifyResolvedEndpoint } from "./network/endpoint.ts";
import {
	captureEgressPolicy,
	createPinnedHttpConnection,
	createPinnedHttpsConnection,
	type EgressPolicy,
	type PinnedAddress,
	resolveEgressAnswers,
} from "./network/index.ts";

export class ProviderHttpError extends Error {
	readonly code = "PROVIDER_HTTP_REFUSED";
	constructor() {
		super("Provider request unavailable");
	}
}
const refused = (): ProviderHttpError => new ProviderHttpError();
const useCredential = CredentialVault.prototype.withCredential;
const describeCredential = CredentialVault.prototype.describe;

export type ProviderStreamSink = (
	notification: HostNotification,
	signal: AbortSignal,
) => Promise<void>;
/** Synchronous denial check. The native caller owns any asynchronous work it starts. */
export type ProviderNativeCurrentnessFence = () => undefined;
export interface ProviderHttpStream {
	readonly response: Promise<HostFetchResult>;
	readonly completion: Promise<void>;
	/** Begin notifications only after the native owner has delivered the host/fetch reply. */
	start(): void;
	/**
	 * Counts a progress report of the draft this stream belongs to, as a delivered part of the answer
	 * counts by itself. It ends 30 s after the last of them, and after 10 minutes in any case.
	 */
	progress?(): void;
	cancel(): void;
}
interface StreamDelivery {
	readonly streamId: string;
	readonly started: Promise<void>;
	readonly sink: ProviderStreamSink;
	readonly open: (result: HostFetchResult) => void;
	/** Does nothing until the request of a draft has its limits. */
	progress: () => void;
}
interface ResponseObservation {
	readonly maxResponseBytes: number;
	complete(status: number, body: Uint8Array): void;
	acknowledge(): void;
}

export interface ProviderHttpBroker {
	/** Native invocation data, never fields accepted from a plugin's host/fetch frame. */
	execute(
		profile: AiProfile,
		candidate: unknown,
		binding: unknown,
		reference: string | undefined,
		credential: CredentialBinding | undefined,
		signal: AbortSignal,
		assertNativeCurrent?: ProviderNativeCurrentnessFence,
	): Promise<HostFetchResult>;
	/** Never throws: a request that ends before its answer rejects both promises of its stream. */
	stream(
		profile: AiProfile,
		candidate: unknown,
		binding: unknown,
		reference: string | undefined,
		credential: CredentialBinding | undefined,
		signal: AbortSignal,
		sink: ProviderStreamSink,
		assertNativeCurrent?: ProviderNativeCurrentnessFence,
	): ProviderHttpStream;
	close(): void;
}

function untilAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const abort = addAbortListener(signal, () => reject(refused()));
		work.then(
			(value) => {
				abort[Symbol.dispose]();
				if (signal.aborted) reject(refused());
				else resolve(value);
			},
			() => {
				abort[Symbol.dispose]();
				reject(refused());
			},
		);
	});
}

/** So far apart, the pieces of a ten-minute answer stay below MAX_PROVIDER_STREAM_EVENTS. */
export const JOIN_MS = 100;

/**
 * Hands on what arrives. What comes while a piece is being delivered, or within JOIN_MS after it was
 * taken, is joined into the next one, so that one check covers all of it. MAX_INLINE_BYTES and the
 * end of the response don't wait. Once that much is held, the sender has to. A response that breaks
 * off throws after what it brought.
 */
async function* joinedPieces(response: IncomingMessage): AsyncGenerator<Buffer, void> {
	let held: Buffer[] = [];
	let size = 0;
	let open = true;
	let due = true;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let change = Promise.withResolvers<void>();
	const changed = (): void => {
		change.resolve();
		change = Promise.withResolvers<void>();
	};
	const take = (): Buffer[] => {
		const taken = held;
		held = [];
		size = 0;
		changed();
		return taken;
	};
	const reading = (async () => {
		try {
			for await (const raw of response) {
				if (!Buffer.isBuffer(raw)) throw refused();
				for (let rest = raw; rest.length > 0; ) {
					while (size === MAX_INLINE_BYTES) await change.promise;
					const part = rest.subarray(0, MAX_INLINE_BYTES - size);
					rest = rest.subarray(part.length);
					held.push(part);
					size += part.length;
					changed();
				}
			}
		} finally {
			open = false;
			changed();
		}
	})();
	void reading.catch(() => undefined);
	try {
		while (true) {
			while (open && (held.length === 0 || (!due && size < MAX_INLINE_BYTES))) await change.promise;
			if (held.length === 0) break;
			const piece = Buffer.concat(take());
			due = false;
			clearTimeout(timer);
			timer = setTimeout(() => {
				due = true;
				changed();
			}, JOIN_MS);
			try {
				yield piece;
			} finally {
				piece.fill(0);
			}
		}
		await reading;
	} finally {
		clearTimeout(timer);
		response.destroy();
		take();
	}
}

async function streamResponse(
	response: IncomingMessage,
	delivery: StreamDelivery,
	key: string | undefined,
	signal: AbortSignal,
	status: number,
	assertNativeCurrent: () => void,
	observation?: ResponseObservation,
): Promise<void> {
	const keyBytes = key === undefined ? undefined : Buffer.from(key, "ascii");
	const observed: Buffer[] = [];
	const maxBytes = observation?.maxResponseBytes ?? HOST_MAX_STREAM_BYTES;
	let tail: Buffer = Buffer.alloc(0),
		total = 0,
		sequence = 0,
		busy = false,
		terminal = false,
		released = false;
	const notify = async (bytes: Uint8Array, done: boolean, control = false): Promise<void> => {
		if (!control) signal.throwIfAborted();
		const params = HostStreamChunk.parse({
			streamId: delivery.streamId,
			sequence: sequence++,
			base64: Buffer.from(bytes).toString("base64url"),
			done,
			...(control ? { error: "DENIED" } : {}),
		});
		const notification: HostNotification = Object.freeze({
			jsonrpc: "2.0",
			method: "host/stream.chunk",
			params: Object.freeze(params),
		});
		busy = true;
		const pending = Promise.resolve().then(() => {
			if (!control) {
				signal.throwIfAborted();
				assertNativeCurrent();
				signal.throwIfAborted();
			}
			return delivery.sink(notification, signal);
		});
		// Observe the actual sink acknowledgment even if cancellation stops waiting for it.
		pending.then(
			() => {
				busy = false;
			},
			() => {
				busy = false;
			},
		);
		await untilAbort(pending, signal);
		if (done) terminal = true;
	};
	try {
		await untilAbort(delivery.started, signal);
		released = true;
		for await (const raw of joinedPieces(response)) {
			signal.throwIfAborted();
			if (raw.length > maxBytes - total) throw refused();
			total += raw.length;
			if (observation) observed.push(Buffer.from(raw));
			const joined = Buffer.concat([tail, raw]);
			tail.fill(0);
			try {
				if (keyBytes !== undefined && joined.includes(keyBytes)) throw refused();
				// Keep enough suffix to detect a key spanning any later TCP/notification boundary.
				const safe = Math.max(
					0,
					joined.length - (keyBytes === undefined ? 0 : keyBytes.length - 1),
				);
				for (let offset = 0; offset < safe; offset += MAX_INLINE_BYTES) {
					await notify(joined.subarray(offset, Math.min(safe, offset + MAX_INLINE_BYTES)), false);
					delivery.progress();
				}
				tail = Buffer.from(joined.subarray(safe));
			} finally {
				joined.fill(0);
			}
		}
		if (!response.complete) throw refused();
		assertNativeCurrent();
		if (observation) {
			const body = Buffer.concat(observed, total);
			try {
				observation.complete(status, body);
			} finally {
				body.fill(0);
			}
		}
		await notify(tail, true);
		observation?.acknowledge();
	} catch {
		response.destroy();
		// A stalled sink cannot accept an ordered terminal frame. Cancellation still releases
		// native resources; responsive sinks receive only this fixed, content-free error.
		if (released && !busy && !terminal) {
			try {
				await notify(Buffer.alloc(0), true, true);
			} catch {
				/* Delivery may already be canceled. */
			}
		}
		throw refused();
	} finally {
		for (const bytes of observed) bytes.fill(0);
		observed.length = 0;
		tail.fill(0);
		keyBytes?.fill(0);
		response.destroy();
	}
}

function outboundHeaders(
	verified: AiRequestSnapshot,
	key: string | undefined,
): Record<string, string> {
	if (key !== undefined && (!key || key.length > 8192 || !/^[!-~]+$/.test(key))) throw refused();
	const headers: Record<string, string> = Object.create(null);
	for (const [name, value] of verified.headers) headers[name.toLowerCase()] = value;
	if (key === undefined) {
		if (
			verified.profile !== "chat-completions-v1" ||
			headers.authorization !== undefined ||
			headers["x-api-key"] !== undefined
		)
			throw refused();
	} else if (verified.profile === "messages-api-v1") {
		if (headers["x-api-key"] !== "brokered" || headers.authorization !== undefined) throw refused();
		headers["x-api-key"] = key;
	} else if (verified.profile === "responses-api-v1" || verified.profile === "responses-plan-v1") {
		if (headers.authorization !== "Bearer brokered" || headers["x-api-key"] !== undefined)
			throw refused();
		headers.authorization = `Bearer ${key}`;
	} else if (verified.profile === "chat-completions-v1") {
		if (headers.authorization !== undefined || headers["x-api-key"] !== undefined) throw refused();
		headers.authorization = `Bearer ${key}`;
	} else throw refused();
	// The host protocol transports decoded bytes. Do not admit an unbounded decompression path.
	headers["accept-encoding"] = "identity";
	return headers;
}

function fetchPinned(
	verified: AiRequestSnapshot,
	host: string,
	pin: PinnedAddress,
	policy: EgressPolicy,
	key: string | undefined,
	signal: AbortSignal,
	assertNativeCurrent: () => void,
	delivery?: StreamDelivery,
	observation?: ResponseObservation,
): Promise<HostFetchResult> {
	const url = new URL(verified.url);
	if (
		(url.protocol !== "https:" && url.protocol !== "http:") ||
		url.username ||
		url.password ||
		url.hash
	)
		throw refused();
	if (url.protocol === "http:" && key !== undefined) throw refused();
	const headers = outboundHeaders(verified, key);
	const plaintext = url.protocol === "http:";
	const connection = plaintext
		? createPinnedHttpConnection(host, Number(url.port || 80), pin, policy)
		: createPinnedHttpsConnection(host, Number(url.port || 443), pin, policy);
	const request = plaintext ? httpRequest : httpsRequest;
	return new Promise((resolve, reject) => {
		let settled = false;
		let req: ClientRequest | undefined;
		let incoming: IncomingMessage | undefined;
		let length = 0;
		const chunks: Buffer[] = [];
		let streaming = false;
		const fail = (): void => {
			if (streaming) {
				// Ends the reading. What already arrived still goes out, unless the signal was aborted.
				incoming?.destroy();
				req?.destroy();
				connection.destroy();
			} else finish();
		};
		function finish(result?: HostFetchResult): void {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", fail);
			req?.destroy();
			connection.destroy();
			for (const chunk of chunks) chunk.fill(0);
			chunks.length = 0;
			if (result) resolve(result);
			else reject(refused());
		}
		try {
			signal.throwIfAborted();
			assertNativeCurrent();
			signal.throwIfAborted();
			signal.addEventListener("abort", fail, { once: true });
			req = request({
				...connection.options,
				method: verified.method,
				path: `${url.pathname}${url.search}`,
				headers: { ...headers, ...connection.options.headers },
			});
			req.once("error", fail);
			connection.guard(
				req,
				() => {
					assertNativeCurrent();
					return signal.aborted || settled;
				},
				() => {
					try {
						if (signal.aborted || settled) return fail();
						assertNativeCurrent();
						if (signal.aborted || settled) return fail();
						req?.end(verified.body);
					} catch {
						fail();
					}
				},
				fail,
			);
			req.once("response", (response) => {
				incoming = response;
				try {
					if (settled || signal.aborted) return response.destroy();
					assertNativeCurrent();
					signal.throwIfAborted();
					const status = response.statusCode;
					if (
						status === undefined ||
						status < 200 ||
						status >= 600 ||
						(status >= 300 && status < 400)
					)
						throw refused();
					if (
						response.headers["content-encoding"] &&
						response.headers["content-encoding"] !== "identity"
					)
						throw refused();
					if (
						response.rawHeaders.length > 128 ||
						Buffer.byteLength(response.rawHeaders.join("")) > HOST_MAX_HEADER_BYTES
					)
						throw refused();
					const selected: [string, string][] = [];
					const names = new Set<string>();
					for (let i = 0; i < response.rawHeaders.length; i += 2) {
						const name = response.rawHeaders[i]?.toLowerCase();
						const value = response.rawHeaders[i + 1];
						if (!name || value === undefined || (key !== undefined && value.includes(key)))
							throw refused();
						if (name !== "content-type" && name !== "retry-after") continue;
						if (names.has(name)) throw refused();
						names.add(name);
						selected.push([name, value]);
					}
					const safeHeaders = HostHeaders.parse(selected);
					response.once("aborted", fail);
					response.once("error", fail);
					if (delivery) {
						response.pause();
						streaming = true;
						const result = HostFetchResult.parse({
							status,
							headers: safeHeaders,
							streamId: delivery.streamId,
						});
						delivery.open(result);
						void streamResponse(
							response,
							delivery,
							key,
							signal,
							status,
							assertNativeCurrent,
							observation,
						).then(
							() => finish(result),
							() => finish(),
						);
						return;
					}
					response.on("data", (raw: Buffer) => {
						if (settled) return;
						if (signal.aborted || !Buffer.isBuffer(raw) || raw.length > MAX_INLINE_BYTES - length)
							return fail();
						length += raw.length;
						chunks.push(Buffer.from(raw));
					});
					response.once("end", () => {
						if (settled) return;
						let body: Buffer | undefined;
						try {
							if (!response.complete || signal.aborted) throw refused();
							assertNativeCurrent();
							signal.throwIfAborted();
							body = Buffer.concat(chunks, length);
							if (key !== undefined && body.includes(key)) throw refused();
							observation?.complete(status, body);
							observation?.acknowledge();
							finish({
								status,
								headers: safeHeaders,
								body: { base64: body.toString("base64url") },
							});
						} catch {
							fail();
						} finally {
							body?.fill(0);
						}
					});
				} catch {
					response.destroy();
					fail();
				}
			});
		} catch {
			fail();
		}
	});
}

/**
 * Sends one request with the token its credential's kind hands over, for that credential as the
 * vault holds it now. A refusal the kind throws before the send begins is returned instead.
 */
async function withKindToken(
	kind: RegisteredCredentialKind,
	vault: CredentialVault,
	reference: string,
	binding: RegisteredCredentialBinding,
	signal: AbortSignal,
	send: (bearer: string, use: CredentialUse) => Promise<HostFetchResult>,
): Promise<HostFetchResult | CredentialRefusalFacts> {
	let sent: Promise<HostFetchResult> | undefined;
	let answer: HostFetchResult | undefined;
	// Set when the send begins or the kind's call ends, so whichever comes first rules out the other.
	let decided = false;
	try {
		const result = await kind.token(reference, binding, signal, (bearer, context) => {
			// Read before the checks, so that no getter of the kind's runs between them and the send.
			const { reference: named, generation, signal: lease } = context;
			if (sent !== undefined) throw refused();
			sent = (async () => {
				// A refusal takes some microtasks to arrive, so a token can overtake it. Waiting one turn of
				// the event loop lets it arrive first.
				await yieldTurn();
				if (decided) throw refused();
				decided = true;
				const current = describeCredential.call(vault, reference, binding);
				if (typeof bearer !== "string" || named !== reference || generation !== current.generation)
					throw refused();
				answer = await send(bearer, Object.freeze({ ...current, signal: lease }));
				// The kind gets a copy, so it can't change the answer.
				return HostFetchResult.parse(answer);
			})();
			// The kind may drop this promise, so its rejection is observed here.
			void sent.catch(() => undefined);
			return sent;
		});
		// Only what the request itself answered counts, never a value the kind made up.
		if (answer === undefined || result !== (await sent)) throw refused();
		return answer;
	} catch (error) {
		const refusal = decided ? undefined : readCredentialRefusal(error);
		decided = true;
		if (refusal === undefined) throw refused();
		return refusal;
	}
}

function refusalAnswer({ status, code }: CredentialRefusalFacts): HostFetchResult {
	const body = JSON.stringify({ error: { type: "broker_refused", code } });
	return {
		status,
		headers: [
			["content-type", "application/json"],
			["x-should-retry", "false"],
		],
		body: { base64: Buffer.from(body).toString("base64url") },
	};
}

/**
 * Internal native composition. Installed-generation, account and prompt authority must be
 * established by the native invocation owner before binding this to a host channel.
 */
export function createProviderHttpBroker(options: {
	readonly registry: AiProfileRegistry;
	readonly vault?: CredentialVault;
	readonly networkPolicy: EgressPolicy;
	/** A profile that one of these kinds lists takes only that kind; any other takes a provider key. */
	readonly credentialKinds?: CredentialKindRegistry;
}): ProviderHttpBroker {
	const policy = captureEgressPolicy(options.networkPolicy);
	const registry = options.registry;
	const vault = options.vault;
	const credentialKinds = options.credentialKinds;
	if (credentialKinds !== undefined && !isCredentialKindRegistry(credentialKinds)) throw refused();
	const active = new Set<AbortController>();
	let closed = false;
	const invoke = async (
		profile: AiProfile,
		candidate: unknown,
		binding: unknown,
		reference: string | undefined,
		credential: CredentialBinding | undefined,
		signal: AbortSignal,
		nativeFence?: ProviderNativeCurrentnessFence,
		delivery?: StreamDelivery,
		originalCallSignal: AbortSignal = signal,
	): Promise<HostFetchResult> => {
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let idle: ReturnType<typeof setTimeout> | undefined;
		const abort = (): void => controller.abort();
		let lifecycle: AiRequestLifecycle | undefined;
		try {
			if (nativeFence !== undefined && typeof nativeFence !== "function") throw refused();
			const assertRequestActive = (): void => {
				if (closed) throw refused();
				signal.throwIfAborted();
				controller.signal.throwIfAborted();
			};
			const assertNativeCurrent = (): void => {
				assertRequestActive();
				if (nativeFence !== undefined) {
					const result: unknown = Reflect.apply(nativeFence, undefined, []);
					if (result instanceof Promise)
						void Promise.prototype.then.call(result, undefined, () => undefined);
					if (result !== undefined) throw refused();
				}
				assertRequestActive();
			};
			if (closed || active.size >= HOST_MAX_ACTIVE_REQUESTS) throw refused();
			active.add(controller);
			signal.throwIfAborted();
			assertNativeCurrent();
			// Capture all request and pinned prompt bytes before the first DNS/vault await.
			const captured = captureAiRequestInputs(candidate, binding);
			const transport = aiRequestTransport(captured);
			const url = new URL(aiRequestEndpoint(captured));
			if (url.protocol !== "https:" && url.protocol !== "http:") throw refused();
			if (url.protocol === "http:" && transport.authentication !== "none") throw refused();
			// URL keeps IPv6 authority brackets; DNS and TLS require the canonical bare IP.
			const host =
				url.hostname.startsWith("[") && url.hostname.endsWith("]")
					? url.hostname.slice(1, -1)
					: url.hostname;
			// Looked up for each request, so a kind registered after construction counts from then on.
			const registered = credentialKinds && findProfileCredentialKind(credentialKinds, profile);
			let keyed: Readonly<{ reference: string; binding: RegisteredCredentialBinding }> | undefined;
			if (transport.authentication === "none") {
				if (
					registered !== undefined ||
					profile !== "chat-completions-v1" ||
					transport.expectedDestination !== "local" ||
					reference !== undefined ||
					credential !== undefined
				)
					throw refused();
			} else {
				if (vault === undefined || typeof reference !== "string" || reference.length === 0)
					throw refused();
				const kind = registered?.kind ?? "provider-key";
				const selected = fields(credential, ["ownerKind", "ownerId", "kind"]);
				if (
					selected.kind !== kind ||
					selected.ownerKind !== "provider" ||
					!Ulid.safeParse(selected.ownerId).success
				)
					throw refused();
				keyed = Object.freeze({
					reference,
					binding: Object.freeze({
						ownerKind: "provider",
						ownerId: selected.ownerId as string,
						kind,
					}),
				});
			}
			signal.addEventListener("abort", abort, { once: true });
			if (delivery !== undefined && transport.draft) {
				timer = setTimeout(abort, HOST_DRAFT_TOTAL_TIMEOUT_MS);
				const waiting = setTimeout(abort, HOST_DRAFT_IDLE_TIMEOUT_MS);
				idle = waiting;
				delivery.progress = () => {
					if (!controller.signal.aborted) waiting.refresh();
				};
			} else timer = setTimeout(abort, HOST_REQUEST_TIMEOUT_MS);
			const answers = await resolveEgressAnswers(
				host,
				Number(url.port || (url.protocol === "https:" ? 443 : 80)),
				policy,
				controller.signal,
			);
			controller.signal.throwIfAborted();
			assertNativeCurrent();
			const classification = classifyResolvedEndpoint(url.origin, answers, policy);
			if (
				transport.expectedDestination !== undefined &&
				classification.destination !== transport.expectedDestination
			)
				throw refused();
			const pin = classification.addresses[0];
			if (pin === undefined) throw refused();
			const verified = verifyCapturedAiRequest(registry, profile, captured, { answers, policy });
			lifecycle = verifiedAiRequestLifecycle(verified);
			const snapshot = snapshotVerifiedAiRequest(verified);
			if (transport.authentication === "none") {
				if (classification.destination !== "local") throw refused();
				return HostFetchResult.parse(
					await fetchPinned(
						snapshot,
						host,
						pin,
						policy,
						undefined,
						lifecycle ? AbortSignal.any([controller.signal, lifecycle.signal]) : controller.signal,
						assertNativeCurrent,
						delivery,
						lifecycle,
					),
				);
			}
			if (keyed === undefined || vault === undefined) throw refused();
			const send = (key: string, use: CredentialUse): Promise<HostFetchResult> => {
				assertNativeCurrent();
				const observer = lifecycle;
				observer?.bindCredential(vault, use, originalCallSignal);
				const assertCurrent = (): void => {
					const actual = describeCredential.call(vault, use.reference, use.binding);
					if (use.signal.aborted || actual.generation !== use.generation) throw refused();
				};
				const observation: ResponseObservation | undefined = observer
					? {
							maxResponseBytes: observer.maxResponseBytes,
							complete(status, body) {
								assertCurrent();
								observer.complete(status, body);
							},
							acknowledge() {
								assertCurrent();
								observer.acknowledge();
							},
						}
					: undefined;
				return fetchPinned(
					snapshot,
					host,
					pin,
					policy,
					key,
					AbortSignal.any([controller.signal, use.signal, ...(observer ? [observer.signal] : [])]),
					assertNativeCurrent,
					delivery,
					observation,
				);
			};
			if (registered === undefined) {
				const result = await useCredential.call(
					vault,
					keyed.reference,
					keyed.binding,
					{ requestClass: "read", signal: controller.signal },
					async (value, use) => {
						if (value.kind !== "provider-key") throw refused();
						return send(value.key, use);
					},
				);
				return HostFetchResult.parse(result);
			}
			const answer = await untilAbort(
				withKindToken(registered, vault, keyed.reference, keyed.binding, controller.signal, send),
				controller.signal,
			);
			if ("code" in answer) {
				assertNativeCurrent();
				lifecycle?.fail();
				return refusalAnswer(answer);
			}
			return HostFetchResult.parse(answer);
		} catch {
			if (lifecycle) lifecycle.fail();
			else failAiRequestCapture(binding);
			throw refused();
		} finally {
			clearTimeout(timer);
			clearTimeout(idle);
			signal.removeEventListener("abort", abort);
			active.delete(controller);
			controller.abort();
		}
	};
	return Object.freeze<ProviderHttpBroker>({
		execute: invoke,
		stream(profile, candidate, binding, reference, credential, signal, sink, nativeFence) {
			const cancel = new AbortController();
			let resolveResponse: (result: HostFetchResult) => void = () => undefined;
			let rejectResponse: (error: Error) => void = () => undefined;
			let start: () => void = () => undefined;
			const response = new Promise<HostFetchResult>((resolve, reject) => {
				resolveResponse = resolve;
				rejectResponse = reject;
			});
			const started = new Promise<void>((resolve) => {
				start = resolve;
			});
			const delivery: StreamDelivery = {
				streamId: newId(),
				started,
				sink,
				open: resolveResponse,
				progress: () => undefined,
			};
			const completion = (async () => {
				try {
					if (typeof sink !== "function") throw refused();
					const result = await invoke(
						profile,
						candidate,
						binding,
						reference,
						credential,
						AbortSignal.any([signal, cancel.signal]),
						nativeFence,
						delivery,
						signal,
					);
					// Changes nothing once a stream is open; a refused token's answer has no stream.
					resolveResponse(result);
				} catch {
					failAiRequestCapture(binding);
					rejectResponse(refused());
					throw refused();
				}
			})();
			// Callers may await either lifecycle promise without unhandled background rejection.
			void response.catch(() => undefined);
			void completion.catch(() => undefined);
			return Object.freeze({
				response,
				completion,
				start,
				progress: () => delivery.progress(),
				cancel: () => cancel.abort(),
			});
		},
		close(): void {
			closed = true;
			for (const controller of active) controller.abort();
		},
	});
}
