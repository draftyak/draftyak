import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { DecompressionStream, ReadableStream as NodeReadableStream } from "node:stream/web";
import { types } from "node:util";
import type { Fake } from "@draftyak/fakes";
import {
	admitJsonMemberFetch,
	createJsonMemberDecoder,
	createJsonMemberErrorBody,
	type JsonMember,
	JsonMemberRefusal,
	type JsonMemberWriter,
	writeJsonMember,
} from "@draftyak/json-member";
import { type HeaderList, headersSha256, sha256Hex } from "@draftyak/protocol/hash";
import {
	HOST_JSON_MEMBER_MAX_DECODED_BYTES,
	HOST_JSON_MEMBER_MAX_ENTITY_BYTES,
	HOST_MAX_ACTIVE_REQUESTS,
	HOST_MAX_STREAM_BYTES,
	HOST_METHOD_SCHEMAS,
	HOST_REQUEST_TIMEOUT_MS,
	type HostErrorCode,
	type HostFetchParams,
	type HostFetchResult,
	HostHeaders,
	type HostMethod,
	type HostMethods,
	type HostStreamChunk,
	jsonCopy,
	parseHostResult,
} from "@draftyak/protocol/host-channel";
import type { ListenerRef } from "@draftyak/protocol/listener-v1";
import type { PluginManifestV1 } from "@draftyak/protocol/manifest";
import {
	createResponsesHttpBinding,
	type ResponsesHttpBinding,
	type ResponsesHttpBindingInput,
} from "@draftyak/protocol/manifest/responses-http";
import { MAX_INLINE_BYTES } from "@draftyak/protocol/normalized-change";
import { Ulid } from "@draftyak/protocol/scalars";
import {
	presentedTicketId,
	SendTicket,
	sendTicketExp,
	TICKET_DISABLES_PLUGIN,
	type TicketMismatch,
	ticketMismatch,
} from "@draftyak/protocol/send-ticket";
import {
	checkUrlSecret,
	keepToolHeaders,
	TOOL_PROBE_TIMEOUT_MS,
	TOOL_REQUEST_HEADERS,
	TOOL_REQUESTS_PER_LOOKUP,
	TOOL_RESPONSE_HEADERS,
	type ToolKind,
	toolKindsV1,
} from "@draftyak/protocol/tool-v1";
import { HostError, type HostHandler, type HostRequestOptions, memoryHost } from "@draftyak/sdk";
import {
	type CompatibleHttpBinding,
	type CompatibleHttpBindingInput,
	createCompatibleHttpBinding,
} from "./compatible-http.ts";
import { createListeners, type Listeners, type PrepareArguments } from "./listeners.ts";
import {
	createMessagesHttpBinding,
	type MessagesHttpBinding,
	type MessagesHttpBindingInput,
} from "./messages-http.ts";
import {
	copyMockSocketUpstreams,
	createMockSocketManager,
	type MockSocketManager,
	type MockSocketUpstream,
} from "./mock-socket-upstream.ts";
import { matchRequest } from "./policy.ts";
import {
	copyCompatibleHttpInputs,
	copyMessagesHttpInputs,
	copyResponsesHttpInputs,
	type Denial,
	type MockAccount,
	type MockHost,
	MockHubError,
	type RenderedRequest,
} from "./types.ts";

/** The authority of one running call, or of the listener one left behind. */
export interface Lookup {
	readonly id: number;
	readonly generation: symbol;
	readonly instance: string;
	readonly account: MockAccount | undefined;
	readonly kind: ToolKind | "tool_probe" | undefined;
	readonly argumentsDigest: string;
	readonly controller: AbortController;
	readonly startedAt: number;
	readonly deadline: number;
	readonly permit: string | undefined;
	readonly listener?: ListenerRef;
	active: boolean;
	requests: number;
	pending: number;
}
interface Attempt {
	scope?: Lookup;
	reason?: string;
	signal?: AbortSignal;
	deadline?: number;
}
class Refusal extends HostError {
	readonly reason: string;
	constructor(reason: string, code: HostErrorCode = "DENIED") {
		super(code);
		this.reason = reason;
	}
}
const STATE_LIMIT = 1024;
const BODY_LIMIT = 35 * 1024 ** 2;
const STATE_BYTES = 64 * 1024 ** 2;
const STREAM_DATA_CHUNK_LIMIT = 65_536;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const streamBuffer = Object.getOwnPropertyDescriptor(typedArrayPrototype, "buffer")?.get;
const streamOffset = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteOffset")?.get;
const streamLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")?.get;
const validateStreamView = Uint8Array.prototype.values;
const copyStreamBytes = Uint8Array.prototype.set;

function captureStreamChunk(value: unknown, remaining: number): Uint8Array<ArrayBuffer> {
	try {
		if (types.isProxy(value) || !types.isUint8Array(value)) throw new HostError("BAD_REQUEST");
		// Iterator creation validates detached and out-of-bounds views without reading caller fields.
		Reflect.apply(validateStreamView, value, []);
		const buffer: unknown = streamBuffer && Reflect.apply(streamBuffer, value, []);
		const offset: unknown = streamOffset && Reflect.apply(streamOffset, value, []);
		const length: unknown = streamLength && Reflect.apply(streamLength, value, []);
		if (
			!types.isAnyArrayBuffer(buffer) ||
			types.isSharedArrayBuffer(buffer) ||
			typeof offset !== "number" ||
			typeof length !== "number"
		)
			throw new HostError("BAD_REQUEST");
		if (length > remaining) throw new HostError("TOO_LARGE");
		const copy = new Uint8Array(length);
		Reflect.apply(copyStreamBytes, copy, [new Uint8Array(buffer as ArrayBuffer, offset, length)]);
		return copy;
	} catch (error) {
		throw error instanceof HostError ? error : new HostError("BAD_REQUEST");
	}
}
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function id(): string {
	let number = BigInt(`0x${randomBytes(16).toString("hex")}`);
	let text = "";
	for (let index = 0; index < 26; index++) {
		text = ALPHABET[Number(number & 31n)] + text;
		number >>= 5n;
	}
	return text;
}
function copyHeaders(input: HeaderList): HeaderList {
	return Object.freeze(HostHeaders.parse(jsonCopy(input)).map((row) => Object.freeze(row)));
}
// The channel parses a reply only after the handler returns; check status and headers first.
function representable(reply: { readonly status: number; readonly headers: HeaderList }): boolean {
	try {
		parseHostResult("host/fetch", { ...reply, body: { base64: "" } });
		return true;
	} catch {
		return false;
	}
}
async function interrupted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) throw signal.reason;
	let stop: () => void = () => {};
	try {
		const value = await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				stop = () => reject(signal.reason);
				signal.addEventListener("abort", stop, { once: true });
			}),
		]);
		if (signal.aborted) throw signal.reason;
		return value;
	} finally {
		signal.removeEventListener("abort", stop);
	}
}

export function createMockHost(
	options: {
		readonly manifest: PluginManifestV1;
		readonly account?: MockAccount;
		readonly instance: string;
		readonly upstreams: readonly Fake[];
		readonly socketUpstreams?: readonly MockSocketUpstream[];
		readonly secrets?: Readonly<Record<string, string>>;
		readonly responsesHttp?: readonly ResponsesHttpBindingInput[];
		readonly compatibleHttp?: readonly CompatibleHttpBindingInput[];
		readonly messagesHttp?: readonly MessagesHttpBindingInput[];
	},
	controls: { readonly entropy?: () => Uint8Array } = {},
): {
	readonly host: MockHost;
	settled(): Promise<void>;
	/** Sends the running lookup's channel_listen call. */
	listen(
		send: (prepare: PrepareArguments) => Promise<Record<string, unknown>>,
	): Promise<Record<string, unknown>>;
	/** Ends every listener, once its plugin process is gone. */
	endListeners(): void;
	lookup<T>(
		action: (signal: AbortSignal, permit?: string) => Promise<T>,
		kind?: ToolKind | "tool_probe",
		args?: unknown,
		caller?: AbortSignal,
	): Promise<T>;
} {
	if (types.isProxy(options)) throw new MockHubError("INVALID_MESSAGES_BINDINGS");
	const messagesSlot = Object.getOwnPropertyDescriptor(options, "messagesHttp");
	if (messagesSlot && (!messagesSlot.enumerable || !Object.hasOwn(messagesSlot, "value")))
		throw new MockHubError("INVALID_MESSAGES_BINDINGS");
	const messagesInputs =
		messagesSlot?.value === undefined ? [] : copyMessagesHttpInputs(messagesSlot.value);
	const messagesBindings: MessagesHttpBinding[] = [];
	for (const input of messagesInputs) {
		const issued = createMessagesHttpBinding(input);
		if (!issued.ok) throw new MockHubError("INVALID_MESSAGES_BINDINGS");
		messagesBindings.push(issued.binding);
	}
	Object.freeze(messagesBindings);
	const compatibleSlot = Object.getOwnPropertyDescriptor(options, "compatibleHttp");
	if (compatibleSlot && (!compatibleSlot.enumerable || !Object.hasOwn(compatibleSlot, "value")))
		throw new MockHubError("INVALID_COMPATIBLE_BINDINGS");
	const compatibleInputs =
		compatibleSlot?.value === undefined ? [] : copyCompatibleHttpInputs(compatibleSlot.value);
	const compatibleBindings: CompatibleHttpBinding[] = [];
	for (const input of compatibleInputs) {
		const issued = createCompatibleHttpBinding(input);
		if (!issued.ok) throw new MockHubError("INVALID_COMPATIBLE_BINDINGS");
		compatibleBindings.push(issued.binding);
	}
	Object.freeze(compatibleBindings);
	const manifest = options.manifest;
	if (
		messagesBindings.length > 0 &&
		(manifest.kind !== "ai-provider" || manifest.egress.profile !== "messages-api-v1")
	)
		throw new MockHubError("INVALID_MESSAGES_BINDINGS");
	if (
		compatibleBindings.length > 0 &&
		(manifest.kind !== "ai-provider" || manifest.egress.profile !== "chat-completions-v1")
	)
		throw new MockHubError("INVALID_COMPATIBLE_BINDINGS");
	const bindingSlot = Object.getOwnPropertyDescriptor(options, "responsesHttp");
	if (bindingSlot && !Object.hasOwn(bindingSlot, "value"))
		throw new MockHubError("INVALID_RESPONSES_BINDINGS");
	const inputs = bindingSlot?.value === undefined ? [] : copyResponsesHttpInputs(bindingSlot.value);
	if (
		inputs.length > 0 &&
		(manifest.kind !== "ai-provider" || manifest.egress.profile !== "responses-api-v1")
	)
		throw new MockHubError("INVALID_RESPONSES_BINDINGS");
	const responsesBindings: ResponsesHttpBinding[] = [];
	for (const input of inputs) {
		const issued = createResponsesHttpBinding(input);
		if (!issued.ok) throw new MockHubError("INVALID_RESPONSES_BINDINGS");
		responsesBindings.push(issued.binding);
	}
	Object.freeze(responsesBindings);
	const socketSlot = Object.getOwnPropertyDescriptor(options, "socketUpstreams");
	if (socketSlot && (!socketSlot.enumerable || !Object.hasOwn(socketSlot, "value")))
		throw new MockHubError("INVALID_SOCKET_UPSTREAM");
	const socketInputs =
		socketSlot?.value === undefined ? undefined : copyMockSocketUpstreams(socketSlot.value);
	if (
		socketInputs !== undefined &&
		socketInputs.length > 0 &&
		(manifest.kind !== "channel" ||
			!("profile" in manifest.egress) ||
			manifest.egress.profile !== "slack-v1")
	)
		throw new MockHubError("INVALID_SOCKET_PROFILE");
	const generation = Symbol();
	const account = options.account ? Object.freeze({ ...options.account }) : undefined;
	if (!Ulid.safeParse(options.instance).success) throw new MockHubError("INVALID_INSTANCE");
	const upstreams = new Map(options.upstreams.map((upstream) => [upstream.host, upstream]));
	if (upstreams.size !== options.upstreams.length || upstreams.size > 64)
		throw new MockHubError("INVALID_UPSTREAMS");
	const secrets = new Map<string, string>();
	for (const [name, value] of Object.entries(options.secrets ?? {})) {
		if (!manifest.credentials.urlSecrets.some((row) => row.name === name))
			throw new MockHubError("UNDECLARED_SECRET");
		const checked = checkUrlSecret(value);
		if (!checked.ok) throw new MockHubError(checked.refusal);
		secrets.set(name, checked.url);
	}
	const scopes = new AsyncLocalStorage<Lookup | undefined>();
	const attempts = new AsyncLocalStorage<Attempt>();
	const retained = new Set<Lookup>();
	const ownedWork = new Set<Promise<unknown>>();
	const grants = new Map<string, Lookup>();
	const reserved = new Set<string>();
	const tickets = new Map<string, { ticket: SendTicket; headers: HeaderList }>();
	const blobs = new Map<string, Uint8Array>();
	let stagedBlobBytes = 0;
	let stagedBlobCount = 0;
	const kv = new Map<string, unknown>();
	const denials: Denial[] = [];
	const alerts: { readonly reason: TicketMismatch }[] = [];
	const logs: { level: string; message: string }[] = [];
	const progress: { token: string | number; progress: number; total?: number }[] = [];
	let closed = false,
		disabled = false,
		auditComplete = true,
		nextLookup = 0,
		blobBytes = 0;
	const streams = new Set<() => void>();
	const incrementalStreams = new Set<object>();
	const elapsed = (): number => performance.now();
	const release = (scope: Lookup): void => {
		if (scope.active || scope.pending !== 0) return;
		retained.delete(scope);
		if (scope.permit !== undefined) reserved.delete(scope.permit);
	};
	const own = <T>(scope: Lookup | undefined, work: Promise<T>): Promise<T> => {
		if (!scope) return work;
		scope.pending++;
		ownedWork.add(work);
		const settled = (): void => {
			ownedWork.delete(work);
			scope.pending--;
			release(scope);
		};
		void work.then(settled, settled);
		return work;
	};
	const retire = (scope: Lookup, reason: HostError): void => {
		scope.active = false;
		if (scope.permit !== undefined) grants.delete(scope.permit);
		scope.controller.abort(reason);
		release(scope);
	};
	const disable = (): void => {
		disabled = true;
		for (const scope of retained) retire(scope, new HostError("DENIED"));
	};
	const recordDenial = (method: HostMethod, reason: string, scope?: Lookup): void => {
		if (denials.length < 4096)
			denials.push(
				Object.freeze({
					sequence: denials.length,
					method: Object.hasOwn(HOST_METHOD_SCHEMAS, method) ? method : "unknown",
					reason,
					lookup: scope?.id ?? null,
				}),
			);
		else {
			auditComplete = false;
			disable();
		}
	};
	const deny = (reason: string, code?: HostErrorCode): never => {
		const attempt = attempts.getStore();
		if (attempt) attempt.reason = reason;
		throw new Refusal(reason, code);
	};
	const draw = (taken: (id: string) => boolean): string => {
		try {
			for (let attempt = 0; attempt < 4; attempt++) {
				const bytes = controls.entropy ? controls.entropy() : randomBytes(32);
				if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 32) break;
				const drawn = Buffer.from(bytes).toString("base64url");
				if (!taken(drawn)) return drawn;
			}
		} catch {
			// Refused below, like bytes that are unusable or all taken.
		}
		throw new HostError("DENIED");
	};
	const sendChunk = (scope: Lookup | undefined, params: HostStreamChunk): void => {
		base.notify({
			jsonrpc: "2.0",
			...(scope?.listener ? { listener: scope.listener } : {}),
			method: "host/stream.chunk",
			params,
		});
	};
	const putBlob = (bytes: Uint8Array): { readonly ref: string } => {
		if (
			closed ||
			!(bytes instanceof Uint8Array) ||
			bytes.byteLength > BODY_LIMIT ||
			blobs.size + stagedBlobCount >= STATE_LIMIT ||
			bytes.byteLength > STATE_BYTES - blobBytes - stagedBlobBytes
		)
			throw new MockHubError("BLOB_LIMIT");
		const ref = id();
		blobs.set(ref, Uint8Array.from(bytes));
		blobBytes += bytes.byteLength;
		return Object.freeze({ ref });
	};
	const bodyOf = (body: HostFetchParams["body"]): Uint8Array => {
		if (!body) return new Uint8Array();
		if ("base64" in body) return Buffer.from(body.base64, "base64url");
		const bytes = blobs.get(body.ref);
		return bytes ? Uint8Array.from(bytes) : deny("BODY_REF_UNKNOWN");
	};
	const takeTicket = (
		params: HostFetchParams,
	): { ticket: SendTicket; headers: HeaderList } | undefined => {
		const presented = presentedTicketId(params.sendTicket);
		const found = presented === undefined ? undefined : tickets.get(presented);
		if (presented !== undefined && found) tickets.delete(presented);
		return found;
	};
	const consumeTicket = (
		params: HostFetchParams,
		bytes: Uint8Array,
		found?: { ticket: SendTicket; headers: HeaderList },
	): HeaderList => {
		const contentTypes = params.headers.filter(([name]) => name.toLowerCase() === "content-type");
		const headers = found?.headers ?? [];
		const mismatch = ticketMismatch(
			found?.ticket,
			{
				ticket: params.sendTicket,
				instanceId: options.instance,
				method: params.method,
				url: params.url,
				contentType: contentTypes.length === 1 ? (contentTypes[0]?.[1] ?? "") : "",
				headers,
				body: bytes,
			},
			Date.now(),
		);
		if (mismatch) {
			if (TICKET_DISABLES_PLUGIN.includes(mismatch)) {
				const attempt = attempts.getStore();
				if (attempt) attempt.reason = mismatch;
				disable();
				alerts.push(Object.freeze({ reason: mismatch }));
			}
			return deny(mismatch);
		}
		return headers;
	};
	const queueStream = (
		bytes: Uint8Array,
		signal: AbortSignal,
		deadline: number,
		scope?: Lookup,
	): string => {
		const streamId = id();
		let position = 0,
			sequence = 0;
		let immediate: NodeJS.Immediate | undefined;
		const done = Promise.withResolvers<void>();
		own(scope, done.promise);
		const cancel = (): void => {
			if (immediate) clearImmediate(immediate);
			streams.delete(cancel);
			signal.removeEventListener("abort", cancel);
			done.resolve();
		};
		const schedule = (): void => {
			immediate = setImmediate(() => {
				if (closed || signal.aborted || (scope && !scope.active)) {
					cancel();
					return;
				}
				if (elapsed() >= deadline) {
					sendChunk(scope, {
						streamId,
						sequence: sequence++,
						base64: "",
						done: true,
						error: "TIMEOUT",
					});
					cancel();
					if (scope && elapsed() >= scope.deadline)
						retire(scope, new Refusal("LOOKUP_TIMEOUT", "TIMEOUT"));
					return;
				}
				const chunk = bytes.subarray(position, position + MAX_INLINE_BYTES);
				position += chunk.length;
				sendChunk(scope, {
					streamId,
					sequence: sequence++,
					base64: Buffer.from(chunk).toString("base64url"),
					done: position === bytes.length,
				});
				if (position < bytes.length) schedule();
				else cancel();
			});
		};
		streams.add(cancel);
		signal.addEventListener("abort", cancel, { once: true });
		schedule();
		return streamId;
	};
	const fetch = async (
		params: HostFetchParams,
		parentSignal: AbortSignal,
		scope: Lookup | undefined,
	): Promise<HostFetchResult> => {
		const foundTicket = takeTicket(params);
		if (manifest.kind !== "tool" && params.lookupPermit !== undefined)
			return deny("LOOKUP_PERMIT_FORBIDDEN");
		if (manifest.kind === "tool") {
			if (
				!["GET", "HEAD"].includes(params.method) ||
				params.saveAs !== undefined ||
				params.sendTicket !== undefined
			)
				return deny("TOOL_FETCH_FORBIDDEN");
		}
		const body = bodyOf(params.body);
		// Presented tickets are consumed even when a subsequent policy check refuses the request.
		let ticketHeaders =
			params.sendTicket === undefined ? undefined : consumeTicket(params, body, foundTicket);
		const matched = matchRequest(
			manifest,
			params.url,
			params.method,
			secrets,
			{ bindings: responsesBindings, headers: params.headers, body },
			{ bindings: compatibleBindings, headers: params.headers, body },
			{ bindings: messagesBindings, headers: params.headers, body },
		);
		if (!matched) return deny("OFF_RULE");
		const { rule, url } = matched;
		let member: JsonMember | undefined;
		if (params.saveAs !== undefined && params.saveAs !== "blob") {
			try {
				member = admitJsonMemberFetch({
					pluginKind: manifest.kind,
					requestClass: rule.class,
					params,
				});
			} catch (error) {
				if (error instanceof JsonMemberRefusal) return deny(error.code, error.hostError);
				throw error;
			}
		}
		if (rule.class === "organize" && account?.mode !== "full") return deny("FULL_MODE_REQUIRED");
		if (rule.class === "send") {
			if (manifest.kind !== "channel" || !manifest.send) return deny("RENDERER_REQUIRED");
			ticketHeaders ??= consumeTicket(params, body);
		}
		if (body.byteLength > rule.maxBytes) return deny("REQUEST_TOO_LARGE", "TOO_LARGE");
		const upstream = upstreams.get(new URL(url).hostname);
		if (!upstream) return deny("UPSTREAM_UNAVAILABLE");
		const now = elapsed();
		const attempt = attempts.getStore();
		const deadline = Math.min(
			now + rule.timeoutMs,
			scope?.deadline ?? Infinity,
			attempt?.deadline ?? now + HOST_REQUEST_TIMEOUT_MS,
		);
		const budget = deadline - now;
		if (budget <= 0) return deny("FETCH_TIMEOUT", "TIMEOUT");
		const timeout = new AbortController();
		const originalSignal = attempt?.signal;
		const signal = AbortSignal.any([
			parentSignal,
			...(originalSignal ? [originalSignal] : []),
			timeout.signal,
			...(scope ? [scope.controller.signal] : []),
		]);
		const timer = setTimeout(() => timeout.abort(new Refusal("FETCH_TIMEOUT", "TIMEOUT")), budget);
		const reservation = params.stream === true && params.saveAs === undefined ? {} : undefined;
		if (reservation && incrementalStreams.size >= HOST_MAX_ACTIVE_REQUESTS) {
			clearTimeout(timer);
			return deny("STREAM_LIMIT", "TOO_LARGE");
		}
		if (reservation) incrementalStreams.add(reservation);
		let pending = 0;
		let retired = false;
		const releaseStream = (): void => {
			if (reservation && retired && pending === 0) incrementalStreams.delete(reservation);
		};
		const track = <T>(work: Promise<T>): Promise<T> => {
			pending++;
			const settled = (): void => {
				pending--;
				releaseStream();
			};
			void work.then(settled, settled);
			return own(scope, work);
		};
		const admit = (): void => {
			if (signal.aborted) throw signal.reason;
			if (elapsed() >= deadline) {
				const attempt = attempts.getStore();
				if (attempt) attempt.reason = "FETCH_TIMEOUT";
				const failure = new Refusal("FETCH_TIMEOUT", "TIMEOUT");
				if (scope && elapsed() >= scope.deadline) retire(scope, failure);
				throw failure;
			}
			if (scope && !scope.active) deny("LOOKUP_ENDED");
		};
		let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
		let transferred = false;
		try {
			const allowed =
				manifest.kind === "tool"
					? TOOL_REQUEST_HEADERS
					: ["accept", "content-type", "if-none-match", "if-modified-since"];
			const headers =
				manifest.kind === "ai-provider" &&
				(manifest.egress.profile === "responses-api-v1" ||
					manifest.egress.profile === "messages-api-v1")
					? params.headers
					: (ticketHeaders ?? keepToolHeaders(params.headers, allowed));
			admit();
			const response = await interrupted(
				track(
					Promise.resolve()
						.then(() => {
							admit();
							return upstream.fetch(url, {
								method: params.method,
								headers: headers as [string, string][],
								...(body.length ? { body: body as BodyInit } : {}),
								redirect: "manual",
								signal,
							});
						})
						.then((response) => {
							if (closed || signal.aborted || elapsed() >= deadline || (scope && !scope.active))
								track(response.body?.cancel().catch(() => {}) ?? Promise.resolve());
							return response;
						}),
				),
				signal,
			);
			reader = response.body?.getReader();
			admit();
			if (response.status >= 300 && response.status < 400 && response.status !== 304)
				return deny("REDIRECT_REFUSED");
			const responseHeaders = keepToolHeaders(
				[...response.headers.entries()],
				manifest.kind === "tool"
					? TOOL_RESPONSE_HEADERS
					: [
							"content-type",
							"etag",
							"last-modified",
							"content-length",
							...(manifest.kind === "channel" ? ["retry-after"] : []),
						],
			);
			const common = { status: response.status, headers: responseHeaders };
			if (!representable(common)) return deny("RESPONSE_INVALID", "BAD_REQUEST");
			admit();
			if (member !== undefined) {
				const limit = Math.min(rule.maxBytes, HOST_JSON_MEMBER_MAX_ENTITY_BYTES);
				const limits = { compressedEntityBytes: limit, decompressedEntityBytes: limit };
				const success = response.status >= 200 && response.status < 300;
				const decoder = success
					? createJsonMemberDecoder(member, {
							...limits,
							decodedBytes: Math.min(rule.maxBytes, HOST_JSON_MEMBER_MAX_DECODED_BYTES),
						})
					: undefined;
				const errorBody = success ? undefined : createJsonMemberErrorBody(limits);
				const counter = decoder ?? errorBody;
				if (!counter) return deny("RESPONSE_INVALID", "BAD_REQUEST");
				const upstreamReader = reader;
				let transportFailure: unknown;
				// Fake transports supply wire bytes. Count them before Content-Encoding is removed.
				const raw = new NodeReadableStream<NodeJS.BufferSource>(
					{
						async pull(controller) {
							try {
								admit();
								const next = upstreamReader
									? await interrupted(track(upstreamReader.read()), signal)
									: { done: true as const, value: undefined };
								admit();
								if (next.done) controller.close();
								else {
									const chunk = captureStreamChunk(next.value, limit);
									counter.countCompressed(chunk.byteLength);
									controller.enqueue(chunk);
								}
							} catch (error) {
								transportFailure ??= error;
								controller.error(error);
							}
						},
						cancel() {
							return track(upstreamReader?.cancel().catch(() => {}) ?? Promise.resolve());
						},
					},
					{ highWaterMark: 0 },
				);
				const encoding = response.headers.get("content-encoding")?.trim().toLowerCase();
				const format =
					encoding === "gzip" || encoding === "deflate"
						? encoding
						: encoding === "br"
							? "brotli"
							: undefined;
				if (encoding && encoding !== "identity" && format === undefined)
					return deny("CONTENT_ENCODING_UNSUPPORTED", "UNSUPPORTED");
				const entityReader = (
					format ? raw.pipeThrough(new DecompressionStream(format)) : raw
				).getReader();
				const entity = async function* (): AsyncGenerator<Uint8Array> {
					for (;;) {
						const next = await interrupted(track(entityReader.read()), signal);
						admit();
						if (next.done) return;
						if (!types.isUint8Array(next.value)) throw new JsonMemberRefusal("ENTITY_FAILED");
						yield next.value;
					}
				};
				try {
					if (errorBody) {
						for await (const chunk of entity()) errorBody.push(chunk);
						admit();
						return {
							...common,
							body: { base64: Buffer.from(errorBody.end()).toString("base64url") },
						};
					}
					if (!decoder) return deny("RESPONSE_INVALID", "BAD_REQUEST");
					if (blobs.size + stagedBlobCount >= STATE_LIMIT) return deny("BLOB_LIMIT", "TOO_LARGE");
					stagedBlobCount++;
					const chunks: Uint8Array[] = [];
					let bytes = 0;
					let staging = true;
					let committed: string | undefined;
					const release = (): void => {
						if (!staging) return;
						staging = false;
						stagedBlobCount--;
						stagedBlobBytes -= bytes;
						for (const chunk of chunks) chunk.fill(0);
						chunks.length = 0;
					};
					const writer: JsonMemberWriter = {
						async write(chunk) {
							admit();
							if (!staging) throw new JsonMemberRefusal("STORAGE_FAILED");
							if (chunk.byteLength > STATE_BYTES - blobBytes - stagedBlobBytes)
								throw new JsonMemberRefusal("DECODED_TOO_LARGE");
							// Coalesce tiny transport writes into bounded 64 KiB storage blocks.
							for (let offset = 0; offset < chunk.byteLength; ) {
								const used = bytes % MAX_INLINE_BYTES;
								if (used === 0) chunks.push(new Uint8Array(MAX_INLINE_BYTES));
								const tail = chunks[chunks.length - 1];
								if (!tail) throw new JsonMemberRefusal("STORAGE_FAILED");
								const size = Math.min(chunk.byteLength - offset, MAX_INLINE_BYTES - used);
								tail.set(chunk.subarray(offset, offset + size), used);
								offset += size;
								bytes += size;
								stagedBlobBytes += size;
							}
						},
						async commit() {
							admit();
							if (!staging) throw new JsonMemberRefusal("STORAGE_FAILED");
							const body = Buffer.concat(chunks, bytes);
							// Release this reservation and publish synchronously, without an intervening await.
							release();
							try {
								const result = putBlob(body);
								committed = result.ref;
								admit();
								return result;
							} finally {
								body.fill(0);
							}
						},
						async abort() {
							release();
							const stored = committed === undefined ? undefined : blobs.get(committed);
							if (committed !== undefined && stored) {
								blobs.delete(committed);
								blobBytes -= stored.byteLength;
								stored.fill(0);
							}
						},
					};
					try {
						const body = await writeJsonMember(decoder, entity(), writer, signal);
						admit();
						return { ...common, body };
					} catch (error) {
						await writer.abort();
						throw error;
					}
				} catch (error) {
					if (transportFailure instanceof HostError)
						return deny(
							transportFailure.code === "TOO_LARGE" ? "RESPONSE_TOO_LARGE" : "ENTITY_FAILED",
							transportFailure.code,
						);
					if (transportFailure instanceof JsonMemberRefusal)
						return deny(transportFailure.code, transportFailure.hostError);
					if (error instanceof JsonMemberRefusal) return deny(error.code, error.hostError);
					throw error;
				} finally {
					// Also release the entity reader when quota refuses before iteration starts.
					void track(entityReader.cancel().catch(() => {}))
						.then(() => entityReader.releaseLock())
						.catch(() => {});
				}
			}
			if (reservation) {
				const streamId = id();
				const ownedReader = reader;
				let sequence = 0;
				let total = 0;
				let dataChunks = 0;
				let emittedChunks = 0;
				let ended = false;
				let immediate: NodeJS.Immediate | undefined;
				const done = Promise.withResolvers<void>();
				track(done.promise);
				const finish = (error?: HostErrorCode, denial?: string): void => {
					if (ended) return;
					ended = true;
					if (immediate) clearImmediate(immediate);
					clearTimeout(timer);
					signal.removeEventListener("abort", cancel);
					streams.delete(cancel);
					if (denial !== undefined) recordDenial("host/fetch", denial, scope);
					if (!closed)
						sendChunk(scope, {
							streamId,
							sequence: sequence++,
							base64: "",
							done: true,
							...(error ? { error } : {}),
						});
					const cancellation = ownedReader?.cancel().catch(() => {}) ?? Promise.resolve();
					track(cancellation).finally(() => {
						ownedReader?.releaseLock();
						retired = true;
						done.resolve();
						releaseStream();
					});
				};
				const cancel = (): void => {
					const reason: unknown = signal.reason;
					if (
						reason instanceof Refusal &&
						reason.code === "TIMEOUT" &&
						((timeout.signal.aborted && reason === timeout.signal.reason) ||
							(scope?.controller.signal.aborted && reason === scope.controller.signal.reason))
					)
						finish("TIMEOUT", reason.reason);
					else finish("DENIED");
				};
				streams.add(cancel);
				signal.addEventListener("abort", cancel, { once: true });
				const pump = async (): Promise<void> => {
					try {
						while (!ended) {
							admit();
							let next: ReadableStreamReadResult<Uint8Array>;
							try {
								next = ownedReader
									? await interrupted(track(ownedReader.read()), signal)
									: { done: true, value: undefined };
							} catch {
								if (signal.aborted) cancel();
								else finish("DENIED", "UPSTREAM_FAILED");
								return;
							}
							if (ended) return;
							admit();
							if (next.done) return finish();
							if (++dataChunks > STREAM_DATA_CHUNK_LIMIT)
								return finish("TOO_LARGE", "RESPONSE_TOO_LARGE");
							const chunk = captureStreamChunk(
								next.value,
								Math.min(rule.maxBytes, HOST_MAX_STREAM_BYTES) - total,
							);
							total += chunk.byteLength;
							for (let position = 0; position < chunk.byteLength; position += MAX_INLINE_BYTES) {
								admit();
								if (ended) return;
								if (++emittedChunks > STREAM_DATA_CHUNK_LIMIT)
									return finish("TOO_LARGE", "RESPONSE_TOO_LARGE");
								sendChunk(scope, {
									streamId,
									sequence: sequence++,
									base64: Buffer.from(
										chunk.subarray(position, position + MAX_INLINE_BYTES),
									).toString("base64url"),
									done: false,
								});
							}
						}
					} catch (error) {
						if (signal.aborted) cancel();
						else if (error instanceof Refusal) finish(error.code, error.reason);
						else if (error instanceof HostError)
							finish(
								error.code,
								error.code === "TOO_LARGE" ? "RESPONSE_TOO_LARGE" : "UPSTREAM_FAILED",
							);
						else finish("DENIED", "UPSTREAM_FAILED");
					}
				};
				transferred = true;
				immediate = setImmediate(() => {
					void pump();
				});
				if (signal.aborted) cancel();
				return { ...common, streamId };
			}
			const chunks: Uint8Array[] = [];
			let total = 0;
			while (reader) {
				const next = await interrupted(own(scope, reader.read()), signal);
				admit();
				if (next.done) break;
				if (next.value.byteLength > rule.maxBytes - total)
					return deny("RESPONSE_TOO_LARGE", "TOO_LARGE");
				total += next.value.byteLength;
				chunks.push(next.value);
			}
			const bytes = Buffer.concat(chunks, total);
			admit();
			if (params.saveAs === "blob") return { ...common, body: putBlob(bytes) };
			if (bytes.length <= MAX_INLINE_BYTES)
				return { ...common, body: { base64: bytes.toString("base64url") } };
			if (params.stream === false) return deny("INLINE_TOO_LARGE", "TOO_LARGE");
			return { ...common, streamId: queueStream(bytes, signal, deadline, scope) };
		} catch (error) {
			if (signal.aborted) throw signal.reason;
			if (error instanceof Refusal) throw error;
			return deny("UPSTREAM_FAILED");
		} finally {
			if (!transferred) {
				clearTimeout(timer);
				const ownedReader = reader;
				if (ownedReader) {
					const cancellation = track(ownedReader.cancel().catch(() => {}));
					if (reservation || member !== undefined)
						void cancellation.then(() => ownedReader.releaseLock()).catch(() => {});
					else ownedReader.releaseLock();
				}
				retired = true;
				releaseStream();
			}
		}
	};
	let socketManager: MockSocketManager | undefined;
	const listeners: Listeners = createListeners({
		admit(origin, listener, deadline) {
			if (retained.size >= 16) throw new MockHubError("LOOKUP_LIMIT");
			const scope: Lookup = {
				...origin,
				controller: new AbortController(),
				get deadline() {
					return deadline();
				},
				permit: undefined,
				listener,
				active: true,
				requests: 0,
				pending: 0,
			};
			retained.add(scope);
			return scope;
		},
		retire,
		own,
		draw,
		sockets: () => socketManager,
		notify: (notification) => base.notify(notification),
		close: () => host.close(),
	});
	const handle: HostHandler = async (method, params, signal, listener) => {
		if (closed) return deny("HOST_CLOSED");
		if (disabled) return deny("PLUGIN_DISABLED");
		if (
			manifest.kind === "tool" &&
			!["host/fetch", "host/log", "host/kv.get", "host/kv.set", "host/kv.delete"].includes(method)
		)
			return deny("TOOL_METHOD_FORBIDDEN");
		const scope = scopes.getStore();
		if (listener) {
			const refusal = listeners.refusal(listener, method);
			if (refusal) return deny(refusal);
		} else if (scope?.listener) {
			// Running in a listener's scope doesn't present it.
			return deny("LISTENER_NOT_PRESENTED");
		} else if (scope && !scope.active && method !== "host/fetch") {
			// A fetch is judged further on, by the ticket or permit it presents.
			return deny("LOOKUP_ENDED");
		}
		const holder = listener && scope;
		switch (method) {
			case "host/ws.open": {
				if (!socketManager) return deny("METHOD_UNSUPPORTED", "UNSUPPORTED");
				// A listener's socket ends with the listener, any other with its call or its request's signal.
				const ends = listener ? [] : [scope?.controller.signal, attempts.getStore()?.signal];
				const lifetime = AbortSignal.any(ends.filter((end) => end !== undefined));
				const { url } = params as { url: string };
				return own(holder, socketManager.open(url, signal, lifetime, listener));
			}
			case "host/ws.send": {
				if (!socketManager) return deny("METHOD_UNSUPPORTED", "UNSUPPORTED");
				const { socketId, envelopeId } = params as { socketId: string; envelopeId: string };
				return own(holder, socketManager.ack(socketId, envelopeId, signal, listener));
			}
			case "host/ws.close": {
				if (!socketManager) return deny("METHOD_UNSUPPORTED", "UNSUPPORTED");
				const { socketId } = params as { socketId: string };
				return own(holder, socketManager.closeSocket(socketId, listener));
			}
			case "host/fetch": {
				const request = params as HostFetchParams;
				// A ticket belongs to the channel_send call it came with.
				if (listener && request.sendTicket !== undefined) return deny("LISTENER_SEND_FORBIDDEN");
				const scope =
					manifest.kind === "tool"
						? request.lookupPermit === undefined
							? undefined
							: grants.get(request.lookupPermit)
						: scopes.getStore();
				if (manifest.kind === "tool") {
					if (!scope?.active || scope.controller.signal.aborted) return deny("LOOKUP_REQUIRED");
					const attempt = attempts.getStore();
					if (attempt) attempt.scope = scope;
					if (elapsed() >= scope.deadline) {
						if (attempt) attempt.reason = "FETCH_TIMEOUT";
						const failure = new Refusal("FETCH_TIMEOUT", "TIMEOUT");
						retire(scope, failure);
						throw failure;
					}
					if (++scope.requests > TOOL_REQUESTS_PER_LOOKUP) return deny("LOOKUP_REQUEST_LIMIT");
				}
				return own(scope, fetch(request, signal, scope));
			}
			case "host/log": {
				if (logs.length >= STATE_LIMIT) return deny("LOG_LIMIT", "TOO_LARGE");
				logs.push(jsonCopy(params) as { level: string; message: string });
				return null;
			}
			case "host/progress": {
				if (progress.length >= STATE_LIMIT) return deny("PROGRESS_LIMIT", "TOO_LARGE");
				progress.push(
					jsonCopy(params) as { token: string | number; progress: number; total?: number },
				);
				return null;
			}
			case "host/changed":
				return null;
			case "host/kv.get":
				return { value: jsonCopy(kv.get((params as { key: string }).key) ?? null) };
			case "host/kv.set": {
				const item = params as { key: string; value: unknown };
				if (kv.size >= STATE_LIMIT && !kv.has(item.key)) return deny("KV_LIMIT", "TOO_LARGE");
				if (Buffer.byteLength(JSON.stringify(item.value)) > MAX_INLINE_BYTES)
					return deny("KV_VALUE_LIMIT", "TOO_LARGE");
				kv.set(item.key, jsonCopy(item.value));
				return null;
			}
			case "host/kv.delete":
				kv.delete((params as { key: string }).key);
				return null;
			default:
				return deny("METHOD_UNSUPPORTED", "UNSUPPORTED");
		}
	};
	const base = memoryHost(handle, manifest.kind === "channel" ? { listeners } : {});
	try {
		socketManager = createMockSocketManager(socketInputs, upstreams, (message) =>
			base.notify(message),
		);
	} catch (error) {
		base.close();
		throw error;
	}
	const host: MockHost = {
		...(base.listeners ? { listeners: base.listeners } : {}),
		request<M extends HostMethod>(
			method: M,
			params: HostMethods[M]["params"],
			requestOptions?: HostRequestOptions,
		): Promise<HostMethods[M]["result"]> {
			let owner = scopes.getStore();
			const work = (async (): Promise<HostMethods[M]["result"]> => {
				const startedAt = elapsed();
				const attempt: Attempt = {};
				try {
					const listener = requestOptions?.listener;
					if (listener !== undefined) owner = listeners.find(listener);
					if (manifest.kind !== "tool" || method !== "host/fetch") attempt.scope = owner;
					const signal = requestOptions?.signal;
					let timeoutMs = requestOptions?.timeoutMs;
					attempt.signal = signal;
					const budget = timeoutMs ?? HOST_REQUEST_TIMEOUT_MS;
					// Invalid options remain the memory host's refusal, without coercing caller values here.
					if (Number.isFinite(budget) && budget > 0 && budget <= HOST_REQUEST_TIMEOUT_MS) {
						// A renewal doesn't extend what its predecessor was admitted to do.
						if (listener !== undefined && owner)
							timeoutMs = Math.min(budget, owner.deadline - startedAt);
						attempt.deadline = startedAt + (timeoutMs ?? budget);
					}
					return await scopes.run(owner, () =>
						attempts.run(attempt, () =>
							base.request(
								method,
								params,
								requestOptions === undefined ? undefined : { signal, timeoutMs, listener },
							),
						),
					);
				} catch (error) {
					const failure = error instanceof HostError ? error : new HostError("BAD_REQUEST");
					recordDenial(
						method,
						attempt.reason ??
							(error instanceof Refusal ? error.reason : closed ? "HOST_CLOSED" : failure.code),
						attempt.scope,
					);
					throw failure;
				}
			})();
			// The scope keeps its place until the complete host reply has settled, including the
			// memory host's signal arbitration.
			return own(owner, work);
		},
		subscribe: base.subscribe,
		get denials() {
			return Object.freeze([...denials]);
		},
		get logs() {
			return Object.freeze(logs.map((value) => Object.freeze({ ...value })));
		},
		get progress() {
			return Object.freeze(progress.map((value) => Object.freeze({ ...value })));
		},
		get disabled() {
			return disabled;
		},
		get alerts() {
			return Object.freeze([...alerts]);
		},
		get auditComplete() {
			return auditComplete;
		},
		mintTicket(rendered: RenderedRequest) {
			if (closed || manifest.kind !== "channel" || !manifest.send || tickets.size >= STATE_LIMIT)
				throw new MockHubError("TICKET_MINT_REFUSED");
			const headers = copyHeaders(rendered.headers);
			const types = headers.filter(([name]) => name.toLowerCase() === "content-type");
			if (types.length !== 1) throw new MockHubError("TICKET_HEADERS_INVALID");
			const ticket = SendTicket.parse({
				id: id(),
				outboxId: rendered.outboxId,
				instanceId: options.instance,
				method: rendered.method,
				url: rendered.url,
				headersSha256: headersSha256(headers),
				contentType: types[0]?.[1],
				bodySha256: sha256Hex(rendered.body),
				exp: sendTicketExp(rendered.mintedAt, rendered.deliverBy),
			});
			tickets.set(ticket.id, { ticket, headers });
			return Object.freeze({ ...ticket });
		},
		seedTicket(input, renderedHeaders) {
			if (closed || tickets.size >= STATE_LIMIT) throw new MockHubError("TICKET_SEED_REFUSED");
			const ticket = jsonCopy(input);
			const key = presentedTicketId(ticket);
			if (!key || key.length > 128) throw new MockHubError("TICKET_ID_INVALID");
			tickets.set(key, { ticket: ticket as SendTicket, headers: copyHeaders(renderedHeaders) });
		},
		hasTicket(ticketId) {
			return tickets.has(ticketId);
		},
		putBlob,
		readBlob(ref) {
			const bytes = blobs.get(ref);
			return bytes ? Uint8Array.from(bytes) : undefined;
		},
		close() {
			if (closed) return;
			closed = true;
			listeners.end();
			for (const scope of retained) retire(scope, new HostError("DENIED"));
			for (const cancel of streams) cancel();
			streams.clear();
			socketManager?.abort();
			base.close();
			kv.clear();
			tickets.clear();
			secrets.clear();
			for (const bytes of blobs.values()) bytes.fill(0);
			blobs.clear();
			blobBytes = 0;
		},
	};
	const bridge: ReturnType<typeof createMockHost> = {
		host,
		async settled() {
			const results = await Promise.allSettled([
				socketManager?.settled() ?? Promise.resolve(),
				(async () => {
					while (ownedWork.size) await Promise.allSettled([...ownedWork]);
				})(),
			]);
			while (ownedWork.size) await Promise.allSettled([...ownedWork]);
			for (const result of results) if (result.status === "rejected") throw result.reason;
		},
		async listen(send) {
			const origin = scopes.getStore();
			if (!origin) throw new HostError("DENIED");
			return listeners.listen(origin, send);
		},
		endListeners: () => listeners.end(),
		async lookup<T>(
			action: (signal: AbortSignal, permit?: string) => Promise<T>,
			kind?: ToolKind | "tool_probe",
			args?: unknown,
			caller?: AbortSignal,
		): Promise<T> {
			if (closed || disabled) throw new MockHubError(closed ? "HOST_CLOSED" : "PLUGIN_DISABLED");
			// Trusted-fixture safeguard, including disposing work; no native admission bound is implied.
			if (retained.size >= 16) throw new MockHubError("LOOKUP_LIMIT");
			const permit =
				manifest.kind === "tool" && kind !== undefined
					? draw((drawn) => reserved.has(drawn))
					: undefined;
			const budget = kind
				? kind === "tool_probe"
					? TOOL_PROBE_TIMEOUT_MS
					: toolKindsV1[kind].timeoutMs
				: manifest.kind === "tool"
					? 15_000
					: 30_000;
			const startedAt = elapsed();
			const scope: Lookup = {
				id: ++nextLookup,
				generation,
				instance: options.instance,
				account,
				kind,
				argumentsDigest: sha256Hex(Buffer.from(JSON.stringify(jsonCopy(args ?? null)))),
				controller: new AbortController(),
				startedAt,
				deadline: startedAt + budget,
				permit,
				active: true,
				requests: 0,
				pending: 0,
			};
			const end = (): void => retire(scope, new HostError("DENIED"));
			retained.add(scope);
			if (permit !== undefined) {
				grants.set(permit, scope);
				reserved.add(permit);
				caller?.addEventListener("abort", end, { once: true });
			}
			const timer = setTimeout(
				() => retire(scope, new Refusal("LOOKUP_TIMEOUT", "TIMEOUT")),
				budget,
			);
			try {
				const result = await scopes.run(scope, () =>
					interrupted(
						own(
							scope,
							Promise.resolve().then(() => {
								if (closed || !scope.active || scope.controller.signal.aborted)
									throw scope.controller.signal.reason ?? new HostError("DENIED");
								if (elapsed() >= scope.deadline) throw new Refusal("LOOKUP_TIMEOUT", "TIMEOUT");
								return action(scope.controller.signal, permit);
							}),
						),
						scope.controller.signal,
					),
				);
				if (closed || !scope.active || scope.controller.signal.aborted)
					throw scope.controller.signal.reason ?? new HostError("DENIED");
				if (elapsed() >= scope.deadline) throw new Refusal("LOOKUP_TIMEOUT", "TIMEOUT");
				return result;
			} finally {
				clearTimeout(timer);
				caller?.removeEventListener("abort", end);
				end();
			}
		},
	};
	return bridge;
}
