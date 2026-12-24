import { readFileSync } from "node:fs";
import { setImmediate as turn } from "node:timers/promises";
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
	/** The status of the provider's answer, which comes in one piece and an end. */
	readonly status?: number;
	/** How the plugin takes what the hub hands it of that answer. */
	readonly take?: (notification: HostNotification) => Promise<void>;
	/** What the plugin answers, and whether it waits for the answer's end first. */
	readonly outcome?: object;
	readonly early?: boolean;
	/** Runs before the plugin answers. `report` is a progress report of its call. */
	readonly working?: (report: () => void) => void;
	/** The plugin fails with this code instead. */
	readonly failure?: string;
}
interface Scene {
	readonly provider: PluginDraftProvider;
	readonly options: PluginDraftProviderOptions;
	/** Asks the plugin for a draft. */
	readonly draft: (request?: DraftRequest) => ReturnType<PluginDraftProvider["generate"]>;
	readonly stop: ReturnType<typeof vi.fn<SupervisedProcess["stop"]>>;
	readonly callTool: ReturnType<typeof vi.fn<SupervisedProcess["callTool"]>>;
	/** The broker counts a sign of work for the provider's answer. */
	readonly progress: ReturnType<typeof vi.fn<() => void>>;
}
/** A provider over a scripted plugin and broker. No process runs and nothing is sent. */
function scene({
	status = 200,
	take = async () => {},
	outcome = DRAFT,
	early = false,
	working,
	failure,
}: Script = {}): Scene {
	const progress = vi.fn<() => void>();
	const broker: Partial<ProviderHttpBroker> = {
		stream: (_profile, _candidate, _binding, _reference, _credential, signal, sink) => {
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
					await piece(0, "RFlURVNU", false);
					await piece(1, "", true);
				}),
				start: started.resolve,
				progress,
				cancel() {},
			};
		},
	};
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
			url: ENDPOINT,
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
	const callTool = vi.fn<SupervisedProcess["callTool"]>(async (_name, _args, options) =>
		generate(options?.invocation),
	);
	const process: Partial<SupervisedProcess> = {
		revoked: false,
		callToolWithRun: async () => ({ result: {}, run: {} }) as never,
		callTool,
		stop,
	};
	const options: PluginDraftProviderOptions = {
		plugin: {
			activation: {
				pluginId: "ai-responses-api",
				instance: () => process,
			} as unknown as PluginActivation,
			manifest: manifestOf("ai-responses-api"),
		},
		database: {} as PluginDraftProviderOptions["database"],
		broker: broker as ProviderHttpBroker,
		target: {
			accountId: newId(),
			instanceId: newId(),
			profileId: "responses-api-v1",
			provider: "gmail",
			providerName: "DYTEST provider",
			endpoint: ENDPOINT,
			destination: "cloud-no-train",
			training: "no-train",
		},
		model: MODEL,
		settings: { kind: "responses" },
		credential: {
			vault: {} as PluginDraftProviderOptions["credential"]["vault"],
			reference: "DYTEST",
			kind: "provider-key",
		},
	};
	const provider = openPluginDraftProvider(options);
	const call = {
		signal: new AbortController().signal,
		onProgress: () => {},
		authorize: async () => ({ destination: "cloud" }),
		assertCurrent: () => undefined,
	} as unknown as DraftProviderCall;
	return {
		provider,
		options,
		draft: (request = REQUEST) => provider.generate(request, call),
		stop,
		callTool,
		progress,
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

describe("a provider's settings", () => {
	const messages = {
		kind: "messages",
		effort: "medium",
		maxTokens: 16_000,
		stream: "omit",
		fallback: false,
	} as const;
	/** What the plugin's process starts from, or that no provider opens. */
	function configured(
		settings: object,
		{ profile = "responses-api-v1", model = MODEL }: { profile?: AiProfile; model?: string } = {},
	): unknown {
		const { options } = scene();
		const plugin = profile === "messages-api-v1" ? "ai-messages-api" : "ai-responses-api";
		const instance = vi.fn(options.plugin.activation.instance);
		const manifest = { ...manifestOf(plugin), egress: { profile } } as PluginManifestV1;
		try {
			openPluginDraftProvider({
				...options,
				plugin: {
					activation: { ...options.plugin.activation, pluginId: plugin, instance },
					manifest,
				},
				target: { ...options.target, profileId: profile },
				model,
				settings: settings as PluginDraftProviderOptions["settings"],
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
		const compatible = { kind: "compatible", format: "json_schema", allowPlaintextLan: false };
		expect(configured(compatible, { profile: "chat-completions-v1" })).toBe("refused");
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
