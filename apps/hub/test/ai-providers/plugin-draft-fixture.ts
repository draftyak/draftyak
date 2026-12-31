import { readdirSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { type AddressInfo, connect, type Socket } from "node:net";
import path from "node:path";
import { createServer } from "node:tls";
import { fileURLToPath } from "node:url";
import {
	COMPATIBLE_CHAT_PATH,
	COMPATIBLE_HOST,
	COMPATIBLE_MODEL,
	type CompatibleStep,
	chatCompletionBody,
	chatCompletionStream,
	createCompatibleDraftFake,
	ollamaChatBody,
	ollamaChatStream,
} from "@draftyak/fakes/compatible";
import { createMessagesApiDraftFake } from "@draftyak/fakes/messages-api";
import { createRecorder, type RecordedRequest, type Recorder } from "@draftyak/fakes/recorder";
import { createResponsesApiDraftFake, type ResponsesApiStep } from "@draftyak/fakes/responses-api";
import type { Fake } from "@draftyak/fakes/server";
import type { ModelInfo } from "@draftyak/protocol/ai-provider-v1";
import type { AiProfile, PluginManifestV1 } from "@draftyak/protocol/manifest";
import { build } from "tsdown";
import type { DraftProviderFailure } from "../../src/ai/provider.ts";
import type { InstalledBundle } from "../../src/artifacts/index.ts";
import type { TimerClock } from "../../src/kernel/clock.ts";
import type { AiProviderSettings } from "../../src/plugins/broker/ai/index.ts";
import { type Roots, writeBundle } from "../plugins/supervisor-helpers.ts";

/** Both fakes take these. */
export type Step = ResponsesApiStep;

/** One vendor's API, as far as the tests have to know it. */
export interface Api {
	readonly plugin: "ai-messages-api" | "ai-responses-api" | "ai-chat-completions";
	readonly entry: string;
	readonly profile: AiProfile;
	readonly endpoint: string;
	readonly model: string;
	readonly settings: AiProviderSettings;
	readonly fake: (options: { recorder: Recorder; steps: readonly Step[] }) => Fake;
	/** The header that holds the credential, and what it says. */
	readonly authorization: (secret: string) => Readonly<Record<string, string>>;
	/** The instructions and the prompt of a request. */
	readonly texts: (body: Uint8Array) => readonly [string, string];
	readonly answer: (text: string) => Step;
	/** An answer that never gets past its first bytes. */
	readonly stalled: Step;
	readonly refusal: Step;
	readonly failures: readonly (readonly [Step, DraftProviderFailure, number | null])[];
	/** Its answers to a test and to a request for its models. */
	readonly metadata?: {
		readonly models: string;
		readonly row: Step;
		readonly list: Step;
		readonly listed: readonly ModelInfo[];
	};
}

const USAGE = { input_tokens: 7, output_tokens: 3 };
const DETAIL = "DYTEST-detail";
const json = (
	body: unknown,
	status = 200,
	headers: Readonly<Record<string, string>> = {},
): Step => ({ kind: "json", body, status, headers });
const parsed = (body: Uint8Array) => JSON.parse(Buffer.from(body).toString("utf8"));

const CLAUDE = "claude-opus-5-5";
const message = (more: object): object => ({
	model: CLAUDE,
	usage: USAGE,
	stop_reason: "end_turn",
	content: [],
	...more,
});
const text = (value: string): object => message({ content: [{ type: "text", text: value }] });
const refusedMessage = (status: number, type: string, headers = {}): Step =>
	json({ type: "error", error: { type, message: DETAIL } }, status, headers);
const claude = (id: string) => ({
	id,
	type: "model",
	display_name: "DYTEST model",
	lifecycle: "active",
	max_input_tokens: 200_000,
});
export const claudePage = (more: boolean): Step =>
	json({ data: [claude(CLAUDE)], has_more: more, first_id: CLAUDE, last_id: CLAUDE });

export const messages: Api = {
	plugin: "ai-messages-api",
	entry: "src/main.ts",
	profile: "messages-api-v1",
	endpoint: "https://api.anthropic.com/v1/messages",
	model: CLAUDE,
	settings: {
		kind: "messages",
		effort: "medium",
		maxTokens: 16_000,
		stream: "omit",
		fallback: true,
	},
	fake: createMessagesApiDraftFake,
	authorization: (secret) => ({ "x-api-key": secret }),
	texts: (body) => {
		const { system, messages: turns } = parsed(body);
		return [system, turns[0].content];
	},
	answer: (value) => json(text(value)),
	stalled: {
		kind: "raw",
		contentType: "application/json",
		body: JSON.stringify(text("DYTEST")),
		chunkBytes: 5,
		chunkDelayMs: Infinity,
	},
	refusal: json(
		message({ stop_reason: "refusal", stop_details: { category: DETAIL, explanation: DETAIL } }),
	),
	failures: [
		[refusedMessage(401, "authentication_error"), "KEY_REFUSED", null],
		[refusedMessage(403, "permission_error"), "KEY_REFUSED", null],
		[refusedMessage(429, "rate_limit_error", { "retry-after": "7" }), "RATE_LIMITED", 7_000],
		[refusedMessage(402, "billing_error"), "QUOTA_EXCEEDED", null],
		[refusedMessage(404, "not_found_error"), "REQUEST_REFUSED", null],
		[refusedMessage(500, "api_error"), "UNAVAILABLE", null],
		[json({}, 307, { location: "https://api.anthropic.com/v1/messages" }), "UNAVAILABLE", null],
	],
	metadata: {
		models: "/v1/models?limit=100",
		row: json(claude(CLAUDE)),
		list: claudePage(false),
		listed: [{ id: CLAUDE, name: "DYTEST model", contextTokens: 200_000 }],
	},
};
/** An answer after so many bytes that say nothing. */
export const padded = (value: string, bytes: number): Step => ({
	kind: "raw",
	contentType: "application/json",
	body: " ".repeat(bytes) + JSON.stringify(text(value)),
});
/** An answer that another model gave than the one that was asked. */
export const fallback = (value: string): Step => ({
	...json({ ...text(value), usage: { ...USAGE, iterations: [{ type: "fallback_message" }] } }),
});

const RESPONDER = "dytest-responder:1";
const completed = (content: object): Step => ({
	kind: "sse",
	events: [
		{
			event: "response.completed",
			data: {
				type: "response.completed",
				response: {
					status: "completed",
					model: RESPONDER,
					usage: USAGE,
					output: [{ type: "message", role: "assistant", status: "completed", content: [content] }],
				},
			},
		},
	],
});
const refusedResponse = (status: number, code: string, headers = {}): Step =>
	json({ error: { code, message: DETAIL } }, status, headers);

export const responses: Api = {
	plugin: "ai-responses-api",
	entry: "src/plugin.ts",
	profile: "responses-api-v1",
	endpoint: "https://api.openai.com/v1/responses",
	model: RESPONDER,
	settings: { kind: "responses" },
	fake: createResponsesApiDraftFake,
	authorization: (secret) => ({ authorization: `Bearer ${secret}` }),
	texts: (body) => {
		const { instructions, input } = parsed(body);
		return [instructions, input[0].content];
	},
	answer: (value) => completed({ type: "output_text", text: value, annotations: [] }),
	stalled: {
		kind: "raw",
		contentType: "text/event-stream",
		body: `: ${"DYTEST".repeat(100)}\n\n`,
		chunkBytes: 500,
		chunkDelayMs: Infinity,
	},
	refusal: completed({ type: "refusal", refusal: DETAIL }),
	failures: [
		[refusedResponse(401, "invalid_api_key"), "KEY_REFUSED", null],
		[refusedResponse(403, "unsupported_country"), "KEY_REFUSED", null],
		[refusedResponse(429, "rate_limited", { "retry-after": "7" }), "RATE_LIMITED", 7_000],
		[refusedResponse(429, "insufficient_quota"), "QUOTA_EXCEEDED", null],
		[refusedResponse(500, "server_error"), "UNAVAILABLE", null],
		[json({}, 307, { location: "https://api.openai.com/v1/responses" }), "UNAVAILABLE", null],
	],
	metadata: {
		models: "/v1/models",
		row: json({ id: RESPONDER, object: "model" }),
		list: json({ object: "list", data: [{ id: RESPONDER, object: "model" }] }),
		listed: [{ id: RESPONDER }],
	},
};

export type ServerFormat = "json_schema" | "json_object" | "ollama";
const COUNTED = { usage: { input: 7, output: 3 } };
/** A server's answer in pieces, or completed as one sends it that can't stream. */
export function serverAnswer(format: ServerFormat, content: string, whole = false): Step {
	const reply = { ...COUNTED, content };
	const ollama = format === "ollama";
	if (whole) return json(ollama ? ollamaChatBody(reply) : chatCompletionBody(reply));
	return {
		kind: "raw",
		contentType: ollama ? "application/x-ndjson" : "text/event-stream",
		body: (ollama ? ollamaChatStream(reply) : chatCompletionStream(reply)).join(""),
	};
}
const serverFake = (options: { recorder: Recorder; steps: readonly Step[] }) =>
	createCompatibleDraftFake({ ...options, steps: options.steps as readonly CompatibleStep[] });
const refusedByServer = (status: number, code: string, headers = {}): Step =>
	json({ error: { code, message: DETAIL } }, status, headers);

/** A server that its owner named and gave a key, behind TLS like the others. */
export const compatible: Api = {
	plugin: "ai-chat-completions",
	entry: "src/main.ts",
	profile: "chat-completions-v1",
	endpoint: `https://${COMPATIBLE_HOST}${COMPATIBLE_CHAT_PATH}`,
	model: COMPATIBLE_MODEL,
	settings: { kind: "compatible", format: "json_schema", allowPlaintextLan: false },
	fake: serverFake,
	authorization: (secret) => ({ authorization: `Bearer ${secret}` }),
	texts: (body) => {
		const [system, user] = parsed(body).messages;
		return [system.content, user.content];
	},
	answer: (value) => serverAnswer("json_schema", value),
	stalled: {
		kind: "raw",
		contentType: "text/event-stream",
		body: `: ${"DYTEST".repeat(100)}\n\n`,
		chunkBytes: 500,
		chunkDelayMs: Infinity,
	},
	refusal: {
		kind: "raw",
		contentType: "text/event-stream",
		body: chatCompletionStream({ ...COUNTED, content: null, refusal: DETAIL }).join(""),
	},
	failures: [
		[refusedByServer(401, "invalid_api_key"), "KEY_REFUSED", null],
		[refusedByServer(403, "forbidden"), "KEY_REFUSED", null],
		[refusedByServer(429, "rate_limited", { "retry-after": "7" }), "RATE_LIMITED", 7_000],
		[refusedByServer(429, "insufficient_quota"), "QUOTA_EXCEEDED", null],
		[refusedByServer(404, "model_not_found"), "REQUEST_REFUSED", null],
		[refusedByServer(500, "server_error"), "UNAVAILABLE", null],
		[json({}, 307, { location: "/v1/chat/completions?DYTEST" }), "UNAVAILABLE", null],
	],
};

/** A server on this computer, over plain http. */
export async function serveHere(steps: readonly Step[]): Promise<{
	readonly origin: string;
	received(): readonly RecordedRequest[];
	close(): Promise<void>;
}> {
	const recorder = createRecorder({ headerValues: ["authorization"], maxBodyBytes: 1_048_576 });
	const fake = await serverFake({ recorder, steps }).listen();
	const received: RecordedRequest[] = [];
	return {
		origin: `http://127.0.0.1:${fake.port}`,
		received: () => {
			received.push(...recorder.takeRequests());
			return received;
		},
		close: () => fake.close(),
	};
}

export interface Served {
	readonly port: number;
	/** The connections the hub hasn't dropped yet. */
	readonly open: ReadonlySet<Socket>;
	received(): readonly RecordedRequest[];
	/** Bytes of the answers so far. */
	sent(): number;
	close(): Promise<void>;
}
/** The vendor's fake behind TLS. With `cut`, each answer breaks off just before it has ended. */
export async function serve(
	api: Api,
	steps: readonly Step[],
	tls: { readonly key: Buffer; readonly cert: string },
	{ connected = () => {}, cut = false }: { connected?: () => void; cut?: boolean } = {},
): Promise<Served> {
	const recorder = createRecorder({
		headerValues: ["authorization", "x-api-key"],
		maxBodyBytes: 1_048_576,
	});
	const fake = await api.fake({ recorder, steps }).listen();
	const received: RecordedRequest[] = [];
	const open = new Set<Socket>();
	let sent = 0;
	const front = createServer({ key: tls.key, cert: tls.cert }, (socket) => {
		const behind = connect(fake.port, "127.0.0.1");
		let held = Buffer.alloc(0);
		let quiet: ReturnType<typeof setTimeout> | undefined;
		open.add(socket);
		socket.on("error", () => {});
		behind.on("error", () => {});
		socket.once("close", () => {
			open.delete(socket);
			behind.destroy();
		});
		behind.on("data", (bytes: Buffer) => {
			sent += bytes.length;
			if (!cut) return;
			// A chunked body ends with five bytes that hold no text.
			held = Buffer.concat([held, bytes]);
			socket.write(held.subarray(0, -5));
			held = held.subarray(-5);
			clearTimeout(quiet);
			quiet = setTimeout(() => socket.destroy(), 250);
		});
		socket.pipe(behind);
		if (!cut) behind.pipe(socket);
	});
	front.on("connection", () => connected());
	front.on("tlsClientError", () => {});
	await new Promise<void>((resolve, reject) => {
		front.once("error", reject);
		front.listen(0, "127.0.0.1", resolve);
	});
	return {
		port: (front.address() as AddressInfo).port,
		open,
		received: () => {
			received.push(...recorder.takeRequests());
			return received;
		},
		sent: () => sent,
		close: async () => {
			const closed = new Promise<void>((resolve) => front.close(() => resolve()));
			for (const socket of open) socket.destroy();
			await closed;
			await fake.close();
		},
	};
}

const REPOSITORY = fileURLToPath(new URL("../../../../", import.meta.url));
export const pluginManifest = ({ plugin }: Pick<Api, "plugin">): PluginManifestV1 =>
	JSON.parse(
		readFileSync(path.join(REPOSITORY, "plugins", plugin, "draftyak.plugin.json"), "utf8"),
	);

/** A plugin built into one folder that needs nothing else, as an installer would have checked it. */
export async function bundlePlugin(
	roots: Roots,
	name: string,
	folder: string,
	entry: string,
): Promise<InstalledBundle> {
	const cwd = path.join(REPOSITORY, folder);
	const outDir = path.join(roots.base, `built-${name}`);
	await build({
		config: false,
		cwd,
		entry: { server: path.join(cwd, entry) },
		outDir,
		platform: "node",
		format: "esm",
		target: "node26",
		fixedExtension: true,
		deps: { alwaysBundle: (id) => !isBuiltin(id) },
		tsconfig: false,
		dts: false,
		sourcemap: false,
		clean: false,
		exports: false,
		report: false,
		logLevel: "silent",
	});
	const files = readdirSync(outDir, { recursive: true, withFileTypes: true })
		.filter((file) => file.isFile())
		.map((file) => {
			const from = path.join(file.parentPath, file.name);
			return {
				path: path.relative(outDir, from).replaceAll(path.sep, "/"),
				content: readFileSync(from),
			};
		});
	return writeBundle(path.join(roots.bundles, name), files, "server.mjs");
}

/**
 * A clock that runs as usual until the test lets it jump ahead. A jump doesn't cut a wait of up to
 * 10 s: the hub gives a plugin that long for an answer, such as the one to its sign of life.
 */
export function jumpingClock(): { readonly clock: TimerClock; jump(ms: number): void } {
	const sleeping = new Map<() => void, number>();
	let ahead = 0;
	return {
		clock: {
			wallMs: () => Date.now() + ahead,
			monotonicMs: () => performance.now() + ahead,
			after: (ms, signal) =>
				new Promise<void>((resolve, reject) => {
					const end = (settle: () => void) => (): void => {
						clearTimeout(timer);
						sleeping.delete(wake);
						signal?.removeEventListener("abort", stop);
						settle();
					};
					const wake = end(resolve);
					const stop = end(() => reject(signal?.reason));
					const timer = setTimeout(wake, ms);
					sleeping.set(wake, ms);
					signal?.addEventListener("abort", stop, { once: true });
					if (signal?.aborted) stop();
				}),
		},
		jump(ms) {
			ahead += ms;
			for (const [wake, ms] of [...sleeping]) if (ms > 10_000) wake();
		},
	};
}
