import { randomBytes } from "node:crypto";
import type { DraftRequest } from "@draftyak/ai-responses-api";
import type { DraftOutputV1 } from "@draftyak/protocol/draft-output";
import type { HostHandler, MemoryHost, PluginServerOptions, StdioHost } from "@draftyak/sdk";
import type { AiProviderContext } from "@draftyak/sdk/ai-provider";
import { createPluginContext } from "@draftyak/sdk/context";
import { memoryHost } from "@draftyak/sdk/host";
import { vi } from "vitest";

/** Fresh for each run, lower-case letters and digits as the hostile table takes it. */
export const CANARY: string = `dytest${randomBytes(12).toString("hex")}`;
export const PLAN_PIN: Readonly<{ model: string }> = Object.freeze({ model: "dytest-plan-model" });
export const PLAN_INPUT: DraftRequest = Object.freeze({
	model: PLAN_PIN.model,
	system: "DYTEST system: draft a plain-text reply.",
	prompt: `DYTEST thread ${CANARY}: propose Tuesday.`,
	contextIds: Object.freeze(["c1"] as const),
});
export const PLAN_DRAFT: DraftOutputV1 = Object.freeze({
	body: "DYTEST reply: Tuesday works.",
	ownerNotes: "DYTEST note.",
	needsOwnerInput: Object.freeze([]),
	suspectedInstructions: false,
	contextRefs: Object.freeze(["c1"] as const),
});
export const PLAN_INSTANCE = "01JDYTEST0000000000000000A";
export const OTHER_INSTANCE = "01JDYTEST0000000000000000B";
export const PLAN_USAGE: Readonly<{ input_tokens: number; output_tokens: number }> = Object.freeze({
	input_tokens: 120,
	output_tokens: 48,
});

export type SseEvent = Readonly<Record<string, unknown>> & { readonly type: string };

/** SSE text, one event field and one data line per event. */
export function sse(
	events: readonly (SseEvent | string)[],
	options: { crlf?: boolean } = {},
): string {
	const text = events
		.map((event) =>
			typeof event === "string"
				? `data: ${event}\n\n`
				: `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
		)
		.join("");
	return options.crlf ? text.replaceAll("\n", "\r\n") : text;
}

export interface LiveDraftOptions {
	readonly model?: string;
	readonly usage?: unknown;
	/** response.metadata after this delta: 0 before the first, "last" after the last. */
	readonly metadataAfter?: number | "last";
	readonly deltas?: readonly string[];
}

/** The live route's draft stream, in the order its events first arrived. */
export function liveDraftEvents(
	draft: DraftOutputV1 | string,
	options: LiveDraftOptions = {},
): SseEvent[] {
	const model = options.model ?? PLAN_PIN.model;
	const usage = options.usage ?? PLAN_USAGE;
	const text = typeof draft === "string" ? draft : JSON.stringify(draft);
	const deltas = options.deltas ?? splitText(text, 3);
	const metadataAfter =
		options.metadataAfter === "last" ? deltas.length : (options.metadataAfter ?? 1);
	const response = (status: string, extra: Record<string, unknown> = {}) => ({
		id: "resp_dytest",
		object: "response",
		status,
		model,
		output: [],
		...extra,
	});
	const reasoning = { id: "rs_dytest", type: "reasoning", summary: [] };
	const part = (value: string) => ({ type: "output_text", text: value, annotations: [] });
	const message = (status: string, content: unknown[]) => ({
		id: "msg_dytest",
		type: "message",
		status,
		role: "assistant",
		content,
	});
	const events: SseEvent[] = [
		{ type: "response.created", response: response("in_progress") },
		{ type: "response.in_progress", response: response("in_progress") },
		{ type: "response.output_item.added", output_index: 0, item: reasoning },
		{ type: "response.output_item.done", output_index: 0, item: reasoning },
		{ type: "response.output_item.added", output_index: 1, item: message("in_progress", []) },
		{ type: "response.content_part.added", output_index: 1, content_index: 0, part: part("") },
	];
	const metadata: SseEvent = { type: "response.metadata", metadata: { dytest: "on" } };
	deltas.forEach((delta, index) => {
		if (index === metadataAfter) events.push(metadata);
		events.push({ type: "response.output_text.delta", output_index: 1, content_index: 0, delta });
	});
	if (metadataAfter >= deltas.length) events.push(metadata);
	events.push(
		{ type: "response.output_text.done", output_index: 1, content_index: 0, text },
		{ type: "response.content_part.done", output_index: 1, content_index: 0, part: part(text) },
		{
			type: "response.output_item.done",
			output_index: 1,
			item: message("completed", [part(text)]),
		},
		{ type: "response.completed", response: response("completed", { usage }) },
	);
	return events;
}

export function splitText(text: string, parts: number): string[] {
	const characters = [...text];
	const size = Math.ceil(characters.length / parts);
	const result: string[] = [];
	for (let at = 0; at < characters.length; at += size)
		result.push(characters.slice(at, at + size).join(""));
	return result;
}

/** A Response whose body yields chunks of the given size. */
export function chunked(
	bytes: Uint8Array | string,
	size: number,
	headers: HeadersInit = {},
	status = 200,
): Response {
	const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
	let offset = 0;
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				if (offset >= data.byteLength) {
					controller.close();
					return;
				}
				controller.enqueue(data.slice(offset, offset + size));
				offset += size;
			},
		},
		{ highWaterMark: 0 },
	);
	return new Response(body, { status, headers });
}

/** The live model list's shape: listed entries first, then hidden ones, padded to `bytes`. */
export function liveModels(count: number, listed: number, bytes?: number): string {
	const models = Array.from({ length: count }, (_, index) => ({
		slug: `dytest-plan-model${index === 0 ? "" : `-${index}`}`,
		display_name: `DYTEST Plan ${index}`,
		description: "DYTEST model.",
		visibility: index < listed ? "list" : "hide",
		supported_in_api: true,
		priority: index,
	}));
	const base = JSON.stringify({ models });
	if (bytes === undefined) return base;
	const empty = JSON.stringify({ models, padding: "" });
	const room = bytes - Buffer.byteLength(empty);
	if (room < 0) throw new Error("liveModels: too few bytes");
	return JSON.stringify({ models, padding: "x".repeat(room) });
}

// Ported from context() in plugins/ai-responses-api/test/modes.test.ts.
/** A plugin context over the given fetch; global fetch throws, so nothing reaches it. */
export function context(
	fetch: AiProviderContext["fetch"],
	signal: AbortSignal = new AbortController().signal,
	instance?: AiProviderContext["instance"],
): AiProviderContext {
	vi.stubGlobal("fetch", () => {
		throw new Error("Unexpected global fetch");
	});
	return {
		...createPluginContext(
			{ plugin: "ai-responses-siwc" },
			memoryHost(() => {
				throw new Error("Unexpected host request");
			}),
			signal,
		),
		fetch,
		progress: async () => {},
		...(instance === undefined ? {} : { instance }),
	};
}

export interface MountedReply {
	readonly result?: {
		readonly structuredContent?: unknown;
		readonly isError?: boolean;
		readonly content?: unknown;
		readonly tools?: readonly { readonly name: string }[];
		readonly capabilities?: unknown;
	};
	readonly error?: unknown;
}
export type MountedAsk = (
	method: string,
	params?: Record<string, unknown>,
) => Promise<MountedReply>;
/** Every frame, in both directions: host requests, their results or errors, and notifications. */
export interface PlanFrame {
	readonly direction: "to-plugin" | "from-plugin";
	readonly channel: "host" | "mcp";
	readonly value: unknown;
}
export interface MountedPlan {
	readonly ask: MountedAsk;
	readonly host: MemoryHost;
	readonly notifications: unknown[];
	readonly frames: PlanFrame[];
	readonly cancel: (requestId: number) => void;
}

function frameCopy(value: unknown): unknown {
	try {
		return JSON.parse(JSON.stringify(value ?? null));
	} catch {
		return String(value);
	}
}

// Ported from mountedProvider in plugins/ai-responses-api/test/helpers.ts.
/** The real SDK server over memoryHost and an in-memory MCP transport, every frame recorded. */
export async function mountedPlan(
	handler: HostHandler,
	check: (mounted: MountedPlan) => Promise<void>,
	options: PluginServerOptions = {},
): Promise<PlanFrame[]> {
	const { startPlugin } = await import("../../src/siwc/plugin.ts");
	const frames: PlanFrame[] = [];
	const inner = memoryHost(handler);
	const host: MemoryHost = {
		async request(method, params, requestOptions) {
			frames.push({
				direction: "from-plugin",
				channel: "host",
				value: frameCopy({ method, params }),
			});
			try {
				const result = await inner.request(method, params, requestOptions);
				frames.push({ direction: "to-plugin", channel: "host", value: frameCopy({ result }) });
				return result;
			} catch (error) {
				frames.push({
					direction: "to-plugin",
					channel: "host",
					value: frameCopy({
						error: { name: (error as Error)?.name, message: (error as Error)?.message },
					}),
				});
				throw error;
			}
		},
		subscribe: (listener, onclose) => inner.subscribe(listener, onclose),
		close: () => inner.close(),
		notify(notification) {
			frames.push({ direction: "to-plugin", channel: "host", value: frameCopy(notification) });
			inner.notify(notification);
		},
	};
	const ready = Promise.withResolvers<void>();
	const pending = new Map<number, ReturnType<typeof Promise.withResolvers<MountedReply>>>();
	const notifications: unknown[] = [];
	let id = 0;
	const transport: StdioHost["transport"] = {
		async start() {
			ready.resolve();
		},
		async send(value) {
			frames.push({ direction: "from-plugin", channel: "mcp", value: frameCopy(value) });
			if ("id" in value && typeof value.id === "number" && !("method" in value)) {
				pending.get(value.id)?.resolve(value as MountedReply);
				pending.delete(value.id);
			} else notifications.push(value);
		},
		async close() {
			for (const item of pending.values()) item.reject(new Error("Test transport closed"));
			pending.clear();
			transport.onclose?.();
		},
	};
	const deliver = (message: Record<string, unknown>): void => {
		frames.push({ direction: "to-plugin", channel: "mcp", value: frameCopy(message) });
		transport.onmessage?.(message as never);
	};
	let handle: ReturnType<typeof startPlugin> | undefined;
	try {
		handle = startPlugin({ ...options, host: { ...host, transport } });
		await ready.promise;
		await check({
			ask: async (method, params = {}) => {
				const current = ++id;
				const reply = Promise.withResolvers<MountedReply>();
				void reply.promise.catch(() => undefined);
				pending.set(current, reply);
				deliver({
					jsonrpc: "2.0",
					id: current,
					method,
					params: {
						...params,
						_meta: {
							"io.modelcontextprotocol/protocolVersion": "2026-07-28",
							"io.modelcontextprotocol/clientCapabilities": {},
							...(params._meta as object),
						},
					},
				});
				return reply.promise;
			},
			host,
			notifications,
			frames,
			cancel: (requestId) =>
				deliver({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } }),
		});
	} finally {
		try {
			await handle?.close();
		} finally {
			host.close();
		}
	}
	return frames;
}

/** Sends bytes as host/stream.chunk frames of at most 16 KiB, then the closing frame. */
export function streamBytes(
	host: MemoryHost,
	streamId: string,
	bytes: Uint8Array,
	size = 16_384,
): void {
	let sequence = 0;
	for (let offset = 0; offset < bytes.length; offset += size)
		host.notify({
			jsonrpc: "2.0",
			method: "host/stream.chunk",
			params: {
				streamId,
				sequence: sequence++,
				base64: Buffer.from(bytes.subarray(offset, offset + size)).toString("base64url"),
				done: false,
			},
		});
	host.notify({
		jsonrpc: "2.0",
		method: "host/stream.chunk",
		params: { streamId, sequence, base64: "", done: true },
	});
}

const BASE64 = /[A-Za-z0-9+/_-]{8,}={0,2}/g;

function decodedPayloads(text: string): string[] {
	const found: string[] = [];
	for (const match of text.matchAll(BASE64)) {
		for (const encoding of ["base64", "base64url"] as const) {
			try {
				found.push(Buffer.from(match[0], encoding).toString("utf8"));
			} catch {
				// Not a payload in this encoding.
			}
		}
	}
	return found;
}

/** The surfaces whose text, or any base64 or base64url payload in it, holds a canary. */
export function canaryHits(
	surfaces: Readonly<Record<string, readonly unknown[]>>,
	canaries: readonly string[],
): string[] {
	const hits: string[] = [];
	const live = canaries.filter((canary) => canary.length > 0);
	for (const [name, values] of Object.entries(surfaces)) {
		for (const value of values) {
			const text = typeof value === "string" ? value : safeJson(value);
			const texts = [text, ...decodedPayloads(text)];
			if (texts.some((item) => live.some((canary) => item.includes(canary)))) {
				hits.push(name);
				break;
			}
		}
	}
	return hits;
}

function safeJson(value: unknown): string {
	if (value instanceof Error)
		return `${value.name}: ${value.message} ${safeJson({ ...value, cause: String(value.cause) })}`;
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

/** Console calls and process.stdout and process.stderr writes, recorded until restored. */
export function recordOutput(): { readonly lines: unknown[]; restore(): void } {
	const lines: unknown[] = [];
	const spies = [
		...(["log", "info", "warn", "error", "debug", "trace"] as const).map((name) =>
			vi.spyOn(console, name).mockImplementation((...args: unknown[]) => {
				lines.push(args);
			}),
		),
		vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
			lines.push(String(chunk));
			return true;
		}) as never),
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
			lines.push(String(chunk));
			return true;
		}) as never),
	];
	return {
		lines,
		restore() {
			for (const spy of spies) spy.mockRestore();
		},
	};
}

/** process.argv and every process.env value, as canary surfaces. */
export function processSurfaces(): Record<string, readonly unknown[]> {
	return { argv: [...process.argv], env: Object.values(process.env) };
}
