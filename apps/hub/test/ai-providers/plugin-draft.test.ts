import { readFileSync } from "node:fs";
import { setImmediate as turn } from "node:timers/promises";
import { createPlugin } from "@draftyak/ai-chat-completions";
import type { DraftRequest } from "@draftyak/protocol/ai-provider-v1";
import type { HostNotification } from "@draftyak/protocol/host-channel";
import type { AiProfile, PluginManifestV1 } from "@draftyak/protocol/manifest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type DraftProviderCall, DraftProviderError } from "../../src/ai/provider.ts";
import {
	answerProviderFetch,
	openPluginDraftProvider,
	type PluginDraftProvider,
	type PluginDraftProviderOptions,
} from "../../src/ai/providers/plugin-draft.ts";
import type { CredentialVault } from "../../src/credentials/vault.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { ProviderHttpBroker } from "../../src/plugins/broker/provider-http.ts";
import type {
	PluginActivation,
	PluginHostRequestContext,
	SupervisedProcess,
} from "../../src/plugins/supervisor/index.ts";

// The supervisor knows only processes that it started itself, and here there are none.
const current = vi.hoisted(() => ({ run: true }));
vi.mock("../../src/plugins/supervisor/index.ts", async (original) => ({
	...(await original<typeof import("../../src/plugins/supervisor/index.ts")>()),
	isCurrentSupervisedRun: () => current.run,
}));

const ENDPOINT = "https://api.openai.com/v1/responses";
const SERVER = "http://127.0.0.1:11434/api/chat";
const SERVER_SETTINGS = { kind: "compatible", format: "ollama", allowPlaintextLan: false } as const;
const MODEL = "dytest-responder:1";
const manifestOf = (plugin: string): PluginManifestV1 =>
	JSON.parse(
		readFileSync(
			new URL(`../../../../plugins/${plugin}/draftyak.plugin.json`, import.meta.url),
			"utf8",
		),
	);
const REQUEST: DraftRequest = {
	model: MODEL,
	system: "DYTEST system",
	prompt: "DYTEST prompt",
	contextIds: [],
};
const DRAFT = {
	kind: "draft",
	model: MODEL,
	fallback: false,
	usage: { input: 7, output: 3 },
	output: {
		body: "DYTEST body",
		ownerNotes: "",
		needsOwnerInput: [],
		suspectedInstructions: false,
		contextRefs: [],
	},
};

interface Script {
	/** The status of the provider's answer, which comes in one piece or more and an end. */
	readonly status?: number;
	readonly pieces?: number;
	/** How the plugin takes what the hub hands it of that answer. */
	readonly take?: (notification: HostNotification) => Promise<void>;
	/** What the plugin answers, and whether it waits for the answer's end first. */
	readonly outcome?: object;
	readonly early?: boolean;
	/** Runs before the plugin answers. `report` is a progress report of its call. */
	readonly working?: (report: () => void) => void;
	/** The plugin fails with this code instead. */
	readonly failure?: string;
	/** A server that its owner named, at each check in the next of these places. */
	readonly server?: { readonly key: boolean; readonly places: readonly string[] };
	/** Throws once the draft may go no further. */
	readonly assertCurrent?: () => void;
}
interface Scene {
	readonly provider: PluginDraftProvider;
	readonly options: PluginDraftProviderOptions;
	/** Asks the plugin for a draft. */
	readonly draft: (request?: DraftRequest) => ReturnType<PluginDraftProvider["generate"]>;
	readonly stop: ReturnType<typeof vi.fn<SupervisedProcess["stop"]>>;
	readonly callTool: ReturnType<typeof vi.fn<SupervisedProcess["callTool"]>>;
	readonly callToolWithRun: ReturnType<typeof vi.fn<SupervisedProcess["callToolWithRun"]>>;
	readonly stream: ReturnType<typeof vi.fn<ProviderHttpBroker["stream"]>>;
	/** The broker counts a sign of work for the provider's answer. */
	readonly progress: ReturnType<typeof vi.fn<() => void>>;
	/** Looks up where the provider's address leads. */
	readonly authorize: ReturnType<typeof vi.fn<DraftProviderCall["authorize"]>>;
}
/** A provider over a scripted plugin and broker. No process runs and nothing is sent. */
function scene({
	status = 200,
	pieces = 1,
	take = async () => {},
	outcome = DRAFT,
	early = false,
	working,
	failure,
	server,
	assertCurrent = () => {},
}: Script = {}): Scene {
	const plugin = server ? "ai-chat-completions" : "ai-responses-api";
	const endpoint = server ? SERVER : ENDPOINT;
	const progress = vi.fn<() => void>();
	const stream = vi.fn<ProviderHttpBroker["stream"]>(
		(_profile, _candidate, _binding, _reference, _credential, signal, sink) => {
			const streamId = newId();
			const started = Promise.withResolvers<void>();
			const piece = (sequence: number, base64: string, done: boolean): Promise<void> =>
				sink(
					{
						jsonrpc: "2.0",
						method: "host/stream.chunk",
						params: { streamId, sequence, base64, done },
					},
					signal,
				);
			return {
				response: Promise.resolve({ status, headers: [], streamId }),
				completion: started.promise.then(async () => {
					for (let at = 0; at < pieces; at += 1) await piece(at, "RFlURVNU", false);
					await piece(pieces, "", true);
				}),
				start: started.resolve,
				progress,
				cancel() {},
			};
		},
	);
	const broker: Partial<ProviderHttpBroker> = { stream };
	const generate = async (invocation: unknown): Promise<unknown> => {
		const answered = new AbortController();
		const arrived = Promise.withResolvers<void>();
		let report = (): void => {};
		const context: Partial<PluginHostRequestContext> = {
			invocation,
			signal: answered.signal,
			replyWritten: Promise.resolve(),
			onReport: (listener) => {
				report = listener;
			},
			notify: async (notification) => {
				const taken = take(notification);
				if (early || (notification.params as { done: boolean }).done) arrived.resolve();
				await taken;
			},
		};
		const candidate = {
			method: "POST",
			url: endpoint,
			headers: [["content-type", "application/json"]],
			body: { base64: "e30" },
			stream: true,
		};
		await answerProviderFetch(candidate, context as PluginHostRequestContext);
		await arrived.promise;
		if (working) {
			// By then the hub has counted what it handed over.
			await turn();
			working(() => report());
		}
		answered.abort();
		return failure === undefined
			? { structuredContent: outcome }
			: { isError: true, structuredContent: { code: failure } };
	};
	const stop = vi.fn<SupervisedProcess["stop"]>(async () => {});
	const callTool = vi.fn<SupervisedProcess["callTool"]>(async (_name, _args, options) => {
		const cut = Promise.withResolvers<never>();
		options?.signal?.addEventListener("abort", () => cut.reject(new Error("DYTEST cut")));
		return Promise.race([generate(options?.invocation), cut.promise]);
	});
	const callToolWithRun = vi.fn<SupervisedProcess["callToolWithRun"]>(
		async () => ({ result: {}, run: {} }) as never,
	);
	const process: Partial<SupervisedProcess> = { revoked: false, callToolWithRun, callTool, stop };
	const options: PluginDraftProviderOptions = {
		plugin: {
			activation: { pluginId: plugin, instance: () => process } as unknown as PluginActivation,
			manifest: manifestOf(plugin),
		},
		database: {} as PluginDraftProviderOptions["database"],
		broker: broker as ProviderHttpBroker,
		target: {
			accountId: newId(),
			instanceId: newId(),
			profileId: server ? "chat-completions-v1" : "responses-api-v1",
			provider: "gmail",
			providerName: "DYTEST provider",
			endpoint,
			destination: server ? "local" : "cloud-no-train",
			training: "no-train",
		},
		model: MODEL,
		settings: server ? SERVER_SETTINGS : { kind: "responses" },
		credential:
			server?.key === false
				? undefined
				: { vault: {} as CredentialVault, reference: "DYTEST", kind: "provider-key" },
	};
	const provider = openPluginDraftProvider(options);
	const places = [...(server?.places ?? ["cloud"])];
	const authorize = vi.fn<DraftProviderCall["authorize"]>(
		async () => ({ destination: places.length > 1 ? places.shift() : places[0] }) as never,
	);
	const call = {
		signal: new AbortController().signal,
		onProgress: () => {},
		authorize,
		assertCurrent,
	} as unknown as DraftProviderCall;
	return {
		provider,
		options,
		draft: (request = REQUEST) => provider.generate(request, call),
		stop,
		callTool,
		callToolWithRun,
		stream,
		progress,
		authorize,
	};
}
afterEach(() => {
	vi.useRealTimers();
	current.run = true;
});

describe("a draft", () => {
	it("goes out with its usage, also when another model wrote it", async () => {
		await expect(scene().draft()).resolves.toEqual(DRAFT);
		const outcome = { ...DRAFT, fallback: true };
		await expect(scene({ outcome }).draft()).resolves.toEqual(outcome);
	});

	it("never comes out of an error, whatever the plugin makes of it", async () => {
		await expect(scene({ status: 299 }).draft()).resolves.toEqual(DRAFT);
		for (const status of [400, 429, 500])
			await expect(scene({ status }).draft()).rejects.toEqual(new DraftProviderError());
	});

	it("goes only to the process that has answered, and only for the provider's own model", async () => {
		const { draft, callTool } = scene();
		await expect(draft({ ...REQUEST, model: "dytest-other:1" })).rejects.toEqual(
			new DraftProviderError(),
		);
		current.run = false;
		await expect(draft()).rejects.toEqual(new DraftProviderError());
		expect(callTool).not.toHaveBeenCalled();
	});

	it("looks its provider's address up before something is sent, never for a piece of the answer", async () => {
		for (const pieces of [1, 40]) {
			const take = vi.fn(async () => {});
			const { draft, authorize } = scene({ pieces, take });
			await expect(draft()).resolves.toEqual(DRAFT);
			expect(take).toHaveBeenCalledTimes(pieces + 1);
			// First, before the plugin and the provider get the draft, at the answer's head, and last.
			expect(authorize).toHaveBeenCalledTimes(5);
		}
	});

	it("ends at the piece before which it lost its right to go on", async () => {
		let lost = false;
		const take = vi.fn(async () => {
			lost = true;
		});
		const assertCurrent = (): void => {
			if (lost) throw new Error("DYTEST the draft was discarded");
		};
		await expect(scene({ pieces: 3, take, assertCurrent }).draft()).rejects.toEqual(
			new DraftProviderError(),
		);
		expect(take).toHaveBeenCalledOnce();
	});

	it("may take as long as it makes progress, which a report of the plugin is too", async () => {
		const { draft, callTool, progress } = scene({
			working: (report) => {
				report();
				report();
			},
		});
		await draft();
		expect(callTool.mock.lastCall?.[2]).not.toHaveProperty("timeoutMs");
		expect(progress).toHaveBeenCalledTimes(2);
	});

	it("timed out when the plugin gives up as its time runs out, not when it fails before", async () => {
		vi.useFakeTimers({ toFake: ["performance"] });
		for (const [seconds, reason] of [
			[28, "UNAVAILABLE"],
			[29, "TIMED_OUT"],
		] as const) {
			const working = (): void => {
				vi.advanceTimersByTime(seconds * 1_000);
			};
			const { draft } = scene({ working, failure: "TRANSIENT" });
			await expect(draft()).rejects.toEqual(new DraftProviderError(reason));
		}
	});
});

describe("a server that its owner named", () => {
	it.each([
		[false, "local", "none"],
		[true, "local", "provider-key"],
		[true, "local-network", "provider-key"],
		[true, "cloud", "provider-key"],
	] as const)(
		"with its key stored: %s, is asked in the place %s with %s",
		async (key, place, authentication) => {
			const { draft, stream, options } = scene({ server: { key, places: [place] } });
			await expect(draft()).resolves.toEqual(DRAFT);
			expect(stream).toHaveBeenCalledOnce();
			const [profile, , binding, reference, credential] = stream.mock.calls[0] ?? [];
			expect(profile).toBe("chat-completions-v1");
			expect(binding).toEqual({
				draft: REQUEST,
				settings: SERVER_SETTINGS,
				endpoint: SERVER,
				authentication,
				expectedDestination: place,
			});
			expect([reference, credential]).toEqual(
				key
					? [
							"DYTEST",
							{
								ownerKind: "provider",
								ownerId: options.target.instanceId,
								kind: "provider-key",
							},
						]
					: [undefined, undefined],
			);
		},
	);

	it.each([["local-network"], ["cloud"], ["local", "cloud"], ["local", "local", "local-network"]])(
		"gets nothing without a key once it isn't on this computer: %s %s %s",
		async (...places) => {
			const { draft, stream, callToolWithRun, callTool } = scene({
				server: { key: false, places },
			});
			await expect(draft()).rejects.toEqual(new DraftProviderError());
			expect(stream).not.toHaveBeenCalled();
			// Not even the plugin hears of the draft before two checks have passed.
			expect(callToolWithRun).toHaveBeenCalledTimes(places.length > 1 ? 1 : 0);
			expect(callTool).toHaveBeenCalledTimes(places.length > 2 ? 1 : 0);
		},
	);

	it("isn't tested and lists no models yet", async () => {
		const { provider, callTool } = scene({ server: { key: true, places: ["local"] } });
		const { signal } = new AbortController();
		await expect(provider.probe({ signal, origin: "owner-test" })).rejects.toEqual(
			new DraftProviderError(),
		);
		await expect(provider.listModels({ signal, origin: "owner-model-picker" })).rejects.toEqual(
			new DraftProviderError(),
		);
		expect(callTool).not.toHaveBeenCalled();
	});
});

describe("a provider's settings", () => {
	const messages = {
		kind: "messages",
		effort: "medium",
		maxTokens: 16_000,
		stream: "omit",
		fallback: false,
	} as const;
	const PLUGINS = {
		"messages-api-v1": "ai-messages-api",
		"responses-api-v1": "ai-responses-api",
		"chat-completions-v1": "ai-chat-completions",
	} as const;
	/** What the plugin's process starts from, or that no provider opens. */
	function configured(
		settings: object,
		{
			profile = "responses-api-v1",
			model = MODEL,
			endpoint = ENDPOINT,
			key = true,
		}: { profile?: AiProfile; model?: string; endpoint?: string; key?: boolean } = {},
	): unknown {
		const { options } = scene();
		const plugin = PLUGINS[profile as keyof typeof PLUGINS];
		const instance = vi.fn(options.plugin.activation.instance);
		const manifest = { ...manifestOf(plugin), egress: { profile } } as PluginManifestV1;
		try {
			openPluginDraftProvider({
				...options,
				plugin: {
					activation: { ...options.plugin.activation, pluginId: plugin, instance },
					manifest,
				},
				target: { ...options.target, profileId: profile, endpoint },
				model,
				settings: settings as PluginDraftProviderOptions["settings"],
				credential: key ? options.credential : undefined,
			});
		} catch (error) {
			expect(error).toEqual(new DraftProviderError());
			expect(instance).not.toHaveBeenCalled();
			return "refused";
		}
		return instance.mock.calls[0]?.[1];
	}

	it("reach the plugin when it starts, under the names that it knows", () => {
		expect(configured({ kind: "responses" })).toEqual({ config: {} });
		expect(configured({ kind: "responses", effort: "none" })).toEqual({
			config: { effort: "none" },
		});
		const hosted = { profile: "messages-api-v1", model: "claude-dytest-1" } as const;
		expect(configured({ ...messages, effort: "high", maxTokens: 1 }, hosted)).toEqual({
			config: { model: "claude-dytest-1", effort: "high", maxTokens: 1 },
		});
	});

	it("open no provider when the plugin can't take them", () => {
		for (const wrong of [
			messages,
			{ kind: "responses", effort: "DYTEST" },
			{ kind: "responses", effort: undefined },
			{ kind: "responses", maxTokens: 16_000 },
			{ kind: "compatible", format: "json_schema", allowPlaintextLan: false },
		])
			expect(configured(wrong)).toBe("refused");
		const hosted = { profile: "messages-api-v1", model: "claude-dytest-1" } as const;
		for (const wrong of [
			{ kind: "responses" },
			{ ...messages, effort: "none" },
			{ ...messages, maxTokens: 0 },
			{ ...messages, maxTokens: 16_001 },
			{ ...messages, stream: true },
			{ ...messages, fallback: true },
		])
			expect(configured(wrong, hosted)).toBe("refused");
		expect(configured(messages, { ...hosted, model: MODEL })).toBe("refused");
		expect(configured(messages, { ...hosted, model: "claude-opus-5-5" })).toBe("refused");
		// Only an owner's server may do without a key.
		expect(configured({ kind: "responses" }, { key: false })).toBe("refused");
	});

	const server = (endpoint: string, { format = "json_schema", allowPlaintextLan = false } = {}) =>
		configured(
			{ kind: "compatible", format, allowPlaintextLan },
			{ profile: "chat-completions-v1", endpoint, key: false },
		);
	const CHAT = "/v1/chat/completions";

	it.each([
		["http://127.0.0.1:11434/api/chat", "local", { format: "ollama" }],
		[`http://127.0.0.1:1234${CHAT}`, "local", { format: "json_object" }],
		[`http://[::1]:8080${CHAT}`, "local", {}],
		[`http://localhost:8080${CHAT}`, "local", {}],
		[`https://127.0.0.1${CHAT}`, "local", {}],
		[`http://10.0.0.5:8080${CHAT}`, "local-network", { allowPlaintextLan: true }],
		[`http://models.example.com${CHAT}`, "local-network", { allowPlaintextLan: true }],
		[`https://10.0.0.5${CHAT}`, "local-network", {}],
		[`https://models.example.com${CHAT}`, "cloud", {}],
		[`https://8.8.8.8${CHAT}`, "cloud", {}],
	])(
		"tell the plugin of the server %s its address, in the place %s",
		(endpoint, destination, settings) => {
			const config = {
				endpoint,
				model: MODEL,
				format: "json_schema",
				allowPlaintextLan: false,
				...settings,
				resolution: { hostname: new URL(endpoint).hostname, destination },
			};
			expect(server(endpoint, settings)).toEqual({ config });
			expect(() => createPlugin({ id: newId(), config })).not.toThrow();
		},
	);

	it("open no provider for a server whose format or address isn't one", () => {
		for (const [endpoint, settings] of [
			[SERVER, { format: "DYTEST" }],
			[SERVER, { format: "json_schema" }],
			[`${SERVER}?DYTEST`, { format: "ollama" }],
			[`http://127.0.0.1:11434${CHAT}`, { format: "ollama" }],
			[`http://10.0.0.5:8080${CHAT}`, {}],
			[`http://models.example.com${CHAT}`, {}],
			[`http://8.8.8.8${CHAT}`, { allowPlaintextLan: true }],
		] as const)
			expect(server(endpoint, settings)).toBe("refused");
		expect(
			configured({ kind: "responses" }, { profile: "chat-completions-v1", endpoint: SERVER }),
		).toBe("refused");
	});
});

describe("a plugin's process", () => {
	const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1_000);

	it("goes on after a draft, and nothing of the draft is left", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { draft, stop } = scene();
		await draft();
		expect(vi.getTimerCount()).toBe(0);
		expect(stop).not.toHaveBeenCalled();
	});

	it("ends soon after an answer when it takes nothing more from the hub", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const written = Promise.withResolvers<void>();
		const take = vi.fn(() => written.promise);
		const { draft, stop } = scene({ take, early: true });
		stop.mockImplementation(async () => written.reject(new Error("DYTEST the process ended")));
		let ended = false;
		const run = draft().finally(() => {
			ended = true;
		});
		run.catch(() => {});
		await seconds(5);
		expect(take).toHaveBeenCalledOnce();
		expect(stop).not.toHaveBeenCalled();
		expect(ended).toBe(false);
		await seconds(2);
		expect(stop).toHaveBeenCalledOnce();
		await expect(run).rejects.toEqual(new DraftProviderError());
		expect(vi.getTimerCount()).toBe(0);
	});
});
