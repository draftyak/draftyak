import { types } from "node:util";
import {
	HOST_DRAFT_TOTAL_TIMEOUT_MS,
	HOST_MAX_FRAME_BYTES,
	HOST_REQUEST_TIMEOUT_MS,
	HOST_SAVE_TOTAL_TIMEOUT_MS,
	jsonCopy,
	LOOKUP_PERMIT_META_KEY,
	LookupPermit,
	PLUGIN_BOOTSTRAP_MAX_BYTES,
} from "@draftyak/protocol/host-channel";
import { canonicalize } from "@draftyak/protocol/jcs";
import {
	isCanonicalToolsList,
	type ToolEntry,
	type ToolKind,
	toolKindsV1,
} from "@draftyak/protocol/tool-v1";
import {
	type CallToolResult,
	isJSONRPCErrorResponse,
	isJSONRPCResultResponse,
	isSpecType,
	type ListToolsResult,
	McpServer,
	type McpServerFactory,
	ProtocolErrorCode,
	SERVER_INFO_META_KEY,
	type ServerCapabilities,
	type Transport,
} from "@modelcontextprotocol/server";
import { type StdioServerHandle, serveStdio } from "@modelcontextprotocol/server/stdio";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import * as z from "zod";
import { createPluginContext, type PluginContext, type PluginInstance } from "./context.ts";
import { DraftCall, startDeadline } from "./deadline.ts";
import { dataCopy, fields, freezeJson } from "./definitions.ts";
import { PluginError, pluginErrorResult } from "./errors.ts";
import { type HostChannel, HostError } from "./host.ts";
import { beginListener, followListeners, type ListenerCandidate } from "./listener.ts";
import { type StdioHost, type StdioHostOptions, stdioHost } from "./stdio.ts";

z.config({ jitless: true });
export type PluginCallMetadata = Readonly<Record<string, unknown>>;
export interface PluginRequestContext {
	/** Reports on this MCP request only, using its caller-supplied progress token. */
	progress(value: number, total?: number): Promise<void>;
}
export interface PluginTool {
	readonly name: string;
	readonly description?: string;
	readonly inputSchema?: z.ZodType;
	readonly outputSchema?: z.ZodType;
	readonly timeoutMs?: number;
	readonly handler: (
		args: unknown,
		context: PluginContext,
		metadata: PluginCallMetadata,
		request?: PluginRequestContext,
	) => unknown | Promise<unknown>;
}
export interface PluginEntry {
	readonly name: string;
	readonly version: string;
	readonly plugin: string;
	readonly account?: string;
	readonly extensions: Readonly<Record<string, unknown>>;
	readonly tools: readonly PluginTool[];
	readonly canonicalTools?: readonly ToolEntry[];
}
export interface PluginServerOptions {
	/** Trusted local runtime input, independent of MCP call metadata; never network authority. */
	readonly instance?: PluginInstance;
}
const EXTENSIONS = [
	"io.github.draftyak/channel",
	"io.github.draftyak/ai-provider",
	"io.github.draftyak/tool",
];
// The hub reads only structuredContent; a JSON copy in content would double the reply frame.
const RESULT_TEXT = "Result in structuredContent.";

/** The factory is fresh for each HTTP request; stdio pins its instance for a connection. */
export function createPluginServer(
	entry: PluginEntry,
	host: HostChannel,
	options: PluginServerOptions = {},
): McpServerFactory {
	const optionSlots = fields(options);
	if (Object.keys(optionSlots).some((key) => key !== "instance"))
		throw new TypeError("Serving options refused");
	let instance: PluginInstance | undefined;
	if (Object.hasOwn(optionSlots, "instance")) {
		instance = captureInstance(optionSlots.instance?.value);
	}
	return configuredPluginServer(entry, host, instance);
}
function captureInstance(raw: unknown): PluginInstance {
	const copy = dataCopy(raw, PLUGIN_BOOTSTRAP_MAX_BYTES);
	const slots = fields(copy);
	if (
		Object.keys(slots).sort().join() !== "config,id" ||
		typeof slots.id?.value !== "string" ||
		!/^[!-~]{1,256}$/.test(slots.id.value)
	)
		throw new TypeError("Instance refused");
	fields(slots.config?.value, 4096);
	return freezeJson(copy) as PluginInstance;
}
function configuredPluginServer(
	entry: PluginEntry,
	host: HostChannel,
	instance: PluginInstance | undefined,
): McpServerFactory {
	const extensions = jsonCopy(entry.extensions);
	const keys = Object.keys(extensions);
	if (keys.length !== 1 || !EXTENSIONS.includes(keys[0] ?? ""))
		throw new Error("Unsupported plugin extension");
	for (const value of Object.values(extensions))
		if (!value || typeof value !== "object" || Array.isArray(value))
			throw new Error("Invalid plugin extension");
	const drafts = (name: string): boolean =>
		keys[0] === "io.github.draftyak/ai-provider" && name === "ai_draft_generate";
	const saves = (name: string): boolean =>
		keys[0] === "io.github.draftyak/channel" &&
		(name === "channel_body_fetch" || name === "channel_attachment_fetch");
	const tools = entry.tools.map((tool) => {
		const longest = drafts(tool.name)
			? HOST_DRAFT_TOTAL_TIMEOUT_MS
			: saves(tool.name)
				? HOST_SAVE_TOTAL_TIMEOUT_MS
				: undefined;
		const timeoutMs = tool.timeoutMs ?? longest ?? HOST_REQUEST_TIMEOUT_MS;
		if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > (longest ?? 120_000))
			throw new Error("Invalid plugin timeout");
		return { ...tool, timeoutMs };
	});
	let canonical: ToolEntry[] | undefined;
	if (entry.canonicalTools !== undefined) {
		const list = dataCopy(entry.canonicalTools);
		const kinds = tools
			.map((tool) => tool.name)
			.filter((name) => name !== "tool_describe" && name !== "tool_probe") as ToolKind[];
		if (
			keys[0] !== "io.github.draftyak/tool" ||
			!isCanonicalToolsList(list, kinds) ||
			tools.length !== new Set(tools.map((tool) => tool.name)).size ||
			tools.length !== (list as ToolEntry[]).length
		)
			throw new TypeError("Canonical tools refused");
		canonical = list as ToolEntry[];
	}
	const identity = {
		plugin: entry.plugin,
		...(entry.account ? { account: entry.account } : {}),
		...(instance ? { instance } : {}),
	};
	const info = { name: entry.name, version: entry.version };
	const channel = keys[0] === "io.github.draftyak/channel";
	if (channel) followListeners(host);
	return () => {
		const server = new McpServer(info, {
			capabilities: {
				tools: { listChanged: false },
				extensions: extensions as ServerCapabilities["extensions"],
			},
			jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
		});
		for (const tool of tools)
			server.registerTool(
				tool.name,
				{
					...(tool.description ? { description: tool.description } : {}),
					inputSchema: tool.inputSchema ?? z.strictObject({}),
					...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
				},
				async (args, context): Promise<CallToolResult> => {
					const controller = new AbortController();
					let active = true;
					const signal = AbortSignal.any([context.mcpReq.signal, controller.signal]);
					const expire = (): void => controller.abort();
					const draft = drafts(tool.name) ? new DraftCall(expire, tool.timeoutMs) : undefined;
					const deadline = draft ?? startDeadline(expire, tool.timeoutMs);
					let candidate: ListenerCandidate | undefined;
					try {
						if (signal.aborted) throw new Error("Plugin call cancelled");
						if (channel && tool.name === "channel_listen")
							candidate = await beginListener(host, args, signal);
						const value = await Promise.race([
							Promise.resolve().then(() => {
								if (signal.aborted) throw new Error("Plugin call cancelled");
								const raw = context.mcpReq._meta ?? {};
								let lookupScope: Readonly<{ lookupPermit?: LookupPermit }> | undefined;
								if (
									keys[0] === "io.github.draftyak/tool" &&
									(tool.name === "tool_probe" || Object.hasOwn(toolKindsV1, tool.name))
								) {
									const slots = fields(raw, 65_536);
									if (Object.hasOwn(slots, LOOKUP_PERMIT_META_KEY)) {
										const parsed = LookupPermit.safeParse(slots[LOOKUP_PERMIT_META_KEY]?.value);
										if (!parsed.success) throw new PluginError("INVALID_INPUT");
										lookupScope = Object.freeze({ lookupPermit: parsed.data });
									} else lookupScope = Object.freeze({});
								}
								const metadata = Object.freeze(jsonCopy(raw));
								let request: PluginRequestContext | undefined;
								if (draft) {
									const token = metadata.progressToken;
									if (token !== undefined && !isSpecType.ProgressToken(token))
										throw new PluginError("INVALID_INPUT");
									request = Object.freeze({
										async progress(progress: number, total?: number): Promise<void> {
											if (!active || signal.aborted) throw new Error("Plugin call ended");
											if (token === undefined) return;
											const notification = {
												method: "notifications/progress" as const,
												params: {
													progressToken: token,
													progress,
													...(total === undefined ? {} : { total }),
												},
											};
											if (!isSpecType.ProgressNotification(notification))
												throw new PluginError("INVALID_INPUT");
											await context.mcpReq.notify(notification);
											draft.reported();
										},
									});
								}
								return tool.handler(
									args,
									createPluginContext(
										identity,
										host,
										signal,
										lookupScope,
										candidate?.scope,
										draft,
										saves(tool.name),
									),
									metadata,
									request,
								);
							}),
							new Promise<never>((_, reject) =>
								signal.addEventListener("abort", () => reject(new Error("Plugin call cancelled")), {
									once: true,
								}),
							),
						]);
						const result = jsonCopy(value);
						if (!result || typeof result !== "object" || Array.isArray(result))
							throw new Error("Invalid plugin result");
						const reply: CallToolResult = {
							structuredContent: result as Record<string, unknown>,
							content: [{ type: "text", text: RESULT_TEXT }],
						};
						// The whole line the 2026-07-28 encoder writes for this reply must fit one frame.
						const line = canonicalize({
							jsonrpc: "2.0",
							id: context.mcpReq.id,
							result: { ...reply, resultType: "complete", _meta: { [SERVER_INFO_META_KEY]: info } },
						});
						if (Buffer.byteLength(line) > HOST_MAX_FRAME_BYTES) throw new PluginError("TRANSIENT");
						candidate?.answer(result);
						return reply;
					} catch (error) {
						candidate?.cancel();
						return pluginErrorResult(
							error,
							keys[0] === "io.github.draftyak/tool" ? "tool" : "structured",
						);
					} finally {
						active = false;
						deadline.clear();
						controller.abort();
					}
				},
			);
		if (canonical)
			server.server.setRequestHandler("tools/list", async () => ({
				tools: jsonCopy(canonical) as unknown as ListToolsResult["tools"],
				resultType: "complete",
			}));
		return server;
	};
}
export function serve(
	entry: PluginEntry,
	options: PluginServerOptions & {
		readonly host?: StdioHost;
		readonly onerror?: (error: Error) => void;
	} = {},
): StdioServerHandle {
	const slots = fields(options);
	if (Object.keys(slots).some((key) => !["host", "onerror", "instance"].includes(key)))
		throw new TypeError("Serving options refused");
	const onerror = slots.onerror?.value as ((error: Error) => void) | undefined;
	const host = slots.host?.value as StdioHost | undefined;
	const bootstrap = Object.hasOwn(slots, "instance")
		? { instance: slots.instance?.value as PluginInstance }
		: {};
	const channel = host ?? stdioHost({ onerror });
	try {
		return serveStdio(createPluginServer(entry, channel, bootstrap), {
			legacy: "reject",
			transport: answered(channel.transport, onerror),
			onerror,
		});
	} catch (error) {
		if (!host) channel.close();
		throw error;
	}
}
/** Construct once from parent bootstrap DATA, then serve using the same captured instance. */
export async function serveBootstrapped(
	createEntry: (instance: PluginInstance) => PluginEntry,
	options: Omit<StdioHostOptions, "bootstrap"> = {},
): Promise<StdioServerHandle> {
	if (typeof createEntry !== "function" || types.isProxy(createEntry))
		throw new TypeError("Entry factory refused");
	const slots = fields(options);
	if (Object.keys(slots).some((key) => !["input", "output", "onerror", "signal"].includes(key)))
		throw new TypeError("Bootstrap options refused");
	const input = slots.input?.value as StdioHostOptions["input"];
	const output = slots.output?.value as StdioHostOptions["output"];
	const onerror = slots.onerror?.value as StdioHostOptions["onerror"];
	const signal = slots.signal?.value as StdioHostOptions["signal"];
	const channel = stdioHost({ input, output, onerror, signal, bootstrap: true });
	let ended = false;
	let unsubscribe = () => {};
	try {
		unsubscribe = channel.subscribe(
			() => {},
			() => {
				ended = true;
			},
		);
		const raw = await channel.bootstrap;
		if (ended) throw new HostError("DENIED");
		const instance = captureInstance(raw);
		const entry = createEntry(instance);
		if (ended) throw new HostError("DENIED");
		return serveStdio(configuredPluginServer(entry, channel, instance), {
			legacy: "reject",
			transport: answered(channel.transport, onerror),
			onerror,
		});
	} catch (error) {
		channel.close();
		throw error;
	} finally {
		unsubscribe();
	}
}
/** A refused reply is reported and answered once with a small error, so no request waits out its timeout. */
function answered(wire: Transport, onerror?: (error: Error) => void): Transport {
	const transport: Transport = {
		start: () => wire.start(),
		close: () => wire.close(),
		async send(message, options) {
			try {
				await wire.send(message, options);
			} catch (error) {
				if (!isJSONRPCResultResponse(message) && !isJSONRPCErrorResponse(message)) throw error;
				try {
					onerror?.(error instanceof Error ? error : new Error(String(error)));
				} catch {
					/* Reporting cannot leave the request unanswered. */
				}
				await wire.send(
					{
						jsonrpc: "2.0",
						id: message.id,
						error: { code: ProtocolErrorCode.InternalError, message: "Internal error" },
					},
					options,
				);
			}
		},
	};
	wire.onmessage = (message, extra) => transport.onmessage?.(message, extra);
	wire.onerror = (error) => transport.onerror?.(error);
	wire.onclose = () => transport.onclose?.();
	return transport;
}
