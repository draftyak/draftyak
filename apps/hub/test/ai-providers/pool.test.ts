import type { Ulid } from "@draftyak/protocol/scalars";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountProviderRefusal } from "../../src/ai/account-provider.ts";
import {
	createInstanceLifecycleRegistry,
	type InstanceLifecycleRegistry,
} from "../../src/ai/instances/lifecycle.ts";
import type { NewAiInstance } from "../../src/ai/instances/store.ts";
import {
	openPluginDraftProvider,
	type PluginDraftProvider,
	type PluginDraftProviderOptions,
} from "../../src/ai/providers/plugin-draft.ts";
import {
	type AiProviderPool,
	type AiProviderPoolOptions,
	openAiProviderPool,
} from "../../src/ai/providers/pool.ts";
import { WorkDatabase } from "../../src/jobs/database.ts";
import { newId } from "../../src/kernel/ids.ts";
import { PluginActivationError } from "../../src/kernel/plugin-runtime-errors.ts";
import type { PluginActivation, SupervisedProcess } from "../../src/plugins/supervisor/index.ts";
import {
	captureProviderConsentTarget,
	type ProviderDestination,
} from "../../src/policy/provider-values.ts";
import { deferred, keyValue, provider as providerOf } from "../credentials/helpers.ts";
import {
	COMPOSED,
	composedProfiles,
	configuration,
	hosted,
	type InstancesFixture,
	instancesFixture,
	local,
	RESPONSES,
} from "./instances-fixture.ts";

vi.mock("../../src/ai/providers/plugin-draft.ts", () => ({ openPluginDraftProvider: vi.fn() }));

/** A provider that is as open as the test says and closes when the test lets it. */
interface Scripted extends PluginDraftProvider {
	readonly options: PluginDraftProviderOptions;
	readonly close: ReturnType<typeof vi.fn<PluginDraftProvider["close"]>>;
	over: boolean;
	held: Promise<void> | undefined;
}
let opened: Scripted[];
beforeEach(() => {
	opened = [];
	vi.mocked(openPluginDraftProvider).mockImplementation((options) => {
		const { instanceId } = options.target;
		const scripted: Scripted = {
			options,
			target: options.target,
			model: options.model,
			process: { instanceId } as SupervisedProcess,
			over: false,
			held: undefined,
			generate: vi.fn(),
			probe: vi.fn(),
			listModels: vi.fn(),
			revalidate: vi.fn(),
			close: vi.fn(async () => {
				scripted.over = true;
				await scripted.held;
			}),
		};
		opened.push(scripted);
		return scripted;
	});
});

const EMAIL = newId();
const CHAT = newId();
const channels = new Map([
	[EMAIL, "gmail"],
	[CHAT, "slack"],
] as const);
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.clearAllMocks();
});

interface Scene {
	readonly f: InstancesFixture;
	readonly pool: AiProviderPool;
	readonly owner: string;
	readonly start: ReturnType<typeof vi.fn<(id: string) => Promise<PluginActivation>>>;
	readonly lifecycle: InstanceLifecycleRegistry<Ulid>;
	/** The instance that each account uses, where it leads, and why it may not count now. */
	readonly choice: {
		readonly of: Map<string, string>;
		refusal: AccountProviderRefusal | null;
		destination: ProviderDestination;
	};
	/** An instance with a key, ready to draft and chosen for both accounts. */
	instance(input?: NewAiInstance): string;
	/** One without a key, chosen for both as well. */
	keyless(input: NewAiInstance): string;
	key(id: string): string;
}
async function scene(changes: Partial<AiProviderPoolOptions> = {}): Promise<Scene> {
	const f = await instancesFixture({ profiles: composedProfiles(COMPOSED) });
	cleanups.push(() => f.close());
	const owner = f.user();
	const choice: Scene["choice"] = {
		of: new Map(),
		refusal: null,
		destination: "cloud-no-train",
	};
	const start = vi.fn(
		async (pluginId: string) => ({ pluginId, generation: "3" }) as PluginActivation,
	);
	const lifecycle = createInstanceLifecycleRegistry<Ulid>();
	const pool = openAiProviderPool({
		database: new WorkDatabase(f.store),
		owner: () => owner,
		choices: {
			chosen(tx, user, accountId) {
				const provider = user === owner && channels.get(accountId);
				if (!provider) return { refusal: "account" };
				const instanceId = choice.of.get(accountId);
				if (instanceId === undefined) return { refusal: "not-chosen" };
				if (choice.refusal) return { refusal: choice.refusal };
				const found = f.instances.get(tx, user, instanceId);
				if (!found) return { refusal: "provider" };
				const { profile, providerName, endpoint, training, configurationRevision } = found;
				const { destination } = choice;
				const target = captureProviderConsentTarget({
					...{ accountId, instanceId, provider, providerName, endpoint, destination, training },
					profileId: profile,
				});
				return { refusal: null, target, configurationRevision, revision: 1 };
			},
		},
		instances: f.instances,
		lifecycle,
		plugins: async () => ({
			registry: { get: () => ({ generation: 3, installed: { manifest: {} } }) as never },
			activations: { start },
		}),
		vault: f.vault,
		networkPolicy: { deniedAddresses: [], deniedPorts: [] },
		...changes,
	});
	cleanups.push(() => pool.close());
	const key = (id: string): string =>
		f.store.write((tx) => f.vault.createInTransaction(tx, providerOf(id), keyValue()));
	const keyless = (input: NewAiInstance): string => {
		const id = f.create(owner, input);
		for (const account of channels.keys()) choice.of.set(account, id);
		return id;
	};
	return {
		f,
		pool,
		owner,
		start,
		lifecycle,
		choice,
		key,
		keyless,
		instance(input = hosted({ model: "claude-opus-5-5" })) {
			const id = keyless(input);
			key(id);
			return id;
		},
	};
}
const code = (work: Promise<unknown>): Promise<unknown> =>
	work.then(
		() => "none",
		(error: { code?: unknown }) => error.code,
	);

describe("the provider pool", () => {
	it("opens one provider for an account and an instance, with the instance's own values", async () => {
		const { pool, instance, start } = await scene();
		const id = instance();
		const [first, again] = await Promise.all([pool.provider(EMAIL, id), pool.provider(EMAIL, id)]);
		expect(again).toBe(first);
		expect(await pool.provider(CHAT, id)).not.toBe(first);
		expect(opened).toHaveLength(2);
		expect(start).toHaveBeenCalledWith("ai-messages-api");
		expect(opened[0]?.options).toMatchObject({
			target: { accountId: EMAIL, instanceId: id, profileId: "messages-api-v1", provider: "gmail" },
			model: "claude-opus-5-5",
			settings: { kind: "messages", effort: "low", maxTokens: 16_000, fallback: true },
			credential: { kind: "provider-key" },
		});
		expect(opened[1]?.options.target).toMatchObject({ accountId: CHAT, provider: "slack" });
		expect(pool.processFor({ instanceId: id })).toBe(opened[0]?.process);
	});

	it("opens a new one after its user closed the last one", async () => {
		const { pool, instance } = await scene();
		const id = instance();
		const first = await pool.provider(EMAIL, id);
		await first.close();
		expect(pool.processFor({ instanceId: id })).toBeUndefined();
		expect(await pool.provider(EMAIL, id)).not.toBe(first);
	});

	it("closes every provider of an instance before one with a new configuration or key opens", async () => {
		const { f, pool, owner, instance, key } = await scene();
		const id = instance();
		await pool.provider(EMAIL, id);
		await pool.provider(CHAT, id);
		const [email, chat] = opened as [Scripted, Scripted];
		const { database, assertCurrent } = email.options;
		const current = () => database.write((scope) => assertCurrent?.(scope));
		expect(current).not.toThrow();
		f.store.write((tx) =>
			f.instances.configure(
				tx,
				owner,
				id,
				1,
				configuration(hosted({ model: "claude-opus-5-5", settings: { effort: "high" } })),
			),
		);
		expect(current).toThrow();
		const { promise, resolve } = deferred<void>();
		chat.held = promise;
		const next = pool.provider(EMAIL, id);
		await vi.waitFor(() => expect(chat.close).toHaveBeenCalledOnce());
		expect(email.close).toHaveBeenCalledOnce();
		expect(opened).toHaveLength(2);
		resolve();
		await next;
		expect(opened[2]?.options.settings).toMatchObject({ effort: "high" });

		f.store.write((tx) =>
			f.vault.purgeOwnerInTransaction(tx, { ownerKind: "provider", ownerId: id }),
		);
		key(id);
		await pool.provider(EMAIL, id);
		expect(opened[2]?.close).toHaveBeenCalledOnce();
		expect(opened).toHaveLength(4);
	});

	it("holds a removal back until the instance's last call has ended", async () => {
		const { pool, instance, lifecycle } = await scene();
		const id = instance();
		await pool.provider(EMAIL, id);
		const { promise, resolve } = deferred<void>();
		(opened[0] as Scripted).held = promise;
		let removed = false;
		const removal = lifecycle.beforeRemove(id as Ulid).then(() => {
			removed = true;
		});
		await vi.waitFor(() => expect(opened[0]?.close).toHaveBeenCalledOnce());
		expect(removed).toBe(false);
		resolve();
		await removal;
		expect(pool.processFor({ instanceId: id })).toBeUndefined();
	});

	it("ends one account's provider with its permission, and all of a plugin that is switched off", async () => {
		const { pool, instance } = await scene();
		const id = instance();
		await pool.provider(EMAIL, id);
		await pool.provider(CHAT, id);
		await pool.withdrawn(EMAIL, id);
		expect(opened.map(({ close }) => close.mock.calls.length)).toEqual([1, 0]);
		pool.switchedOff({ pluginId: "ai-responses-api" });
		pool.switchedOff({ pluginId: "ai-messages-api" });
		await pool.provider(CHAT, id);
		expect(opened.map(({ close }) => close.mock.calls.length)).toEqual([1, 1, 0]);
	});

	it("ends every provider of an instance that changed, and none of another one's", async () => {
		const { pool, instance } = await scene();
		await pool.provider(CHAT, instance());
		const id = instance();
		for (const account of [EMAIL, CHAT]) await pool.provider(account, id);
		const { promise, resolve } = deferred<void>();
		(opened[1] as Scripted).held = promise;
		const ends = () => opened.map(({ close }) => close.mock.calls.length);
		pool.changed(id);
		await vi.waitFor(() => expect(ends()).toEqual([0, 1, 1]));
		const next = pool.provider(EMAIL, id);
		await new Promise((settled) => setImmediate(settled));
		expect(opened).toHaveLength(3);
		resolve();
		await next;
		expect(ends()).toEqual([0, 1, 1, 0]);

		// The change stands, even if its last call can't be ended at the first try.
		opened[3]?.close.mockRejectedValueOnce(new Error("DYTEST still running"));
		for (let change = 0; change < 2; change++) pool.changed(id);
		await vi.waitFor(() => expect(ends()).toEqual([0, 1, 1, 2]));
	});

	it("refuses with a fixed code and never takes another instance", async () => {
		const { f, pool, owner, instance, start, choice } = await scene();
		const id = instance();
		const refusals = async (wanted: string, account = EMAIL): Promise<unknown> => {
			choice.of.set(account, wanted);
			return code(pool.provider(account, wanted));
		};
		expect(await refusals(newId())).toBe("AI_PROVIDER_NOT_CHOSEN");
		expect(await refusals(f.create(f.user(), hosted({ model: "claude-opus-5-5" })))).toBe(
			"AI_PROVIDER_NOT_CHOSEN",
		);
		expect(await refusals(f.create(owner, hosted()))).toBe("AI_INSTANCE_MODEL_MISSING");
		expect(await refusals(f.create(owner, hosted({ model: "claude-opus-5-5" })))).toBe(
			"AI_INSTANCE_CREDENTIAL_MISSING",
		);
		expect(await refusals(id, newId())).toBe("AI_PROVIDER_ACCOUNT_REFUSED");
		start.mockRejectedValueOnce(new PluginActivationError("inactive"));
		expect(await refusals(id)).toBe("AI_PROVIDER_PLUGIN_OFF");
		start.mockRejectedValueOnce(new Error("DYTEST detail"));
		expect(await refusals(id)).toBe("AI_PROVIDER_UNAVAILABLE");
		for (const state of ["disabled", "removing"] as const) {
			f.store.write((tx) => f.instances.setState(tx, owner, id, state));
			expect(await refusals(id)).toBe("AI_INSTANCE_DISABLED");
		}
		expect(opened).toHaveLength(0);
	});

	it("gives an account the one instance that was chosen for it and may have its content", async () => {
		const { pool, instance, choice, start } = await scene();
		const other = instance();
		const id = instance();
		expect(await code(pool.provider(EMAIL, other))).toBe("AI_PROVIDER_NOT_CHOSEN");
		for (const [refusal, expected] of [
			["not-chosen", "AI_PROVIDER_NOT_CHOSEN"],
			["account", "AI_PROVIDER_ACCOUNT_REFUSED"],
			["provider", "AI_PROVIDER_NOT_CHOSEN"],
			["not-allowed", "AI_PROVIDER_NOT_ALLOWED"],
			["unavailable", "AI_PROVIDER_UNAVAILABLE"],
		] as const) {
			choice.refusal = refusal;
			expect(await code(pool.provider(EMAIL, id))).toBe(expected);
		}
		expect(start).not.toHaveBeenCalled();
		choice.refusal = null;
		start.mockImplementationOnce(async (pluginId) => {
			choice.of.set(EMAIL, other);
			return { pluginId, generation: "3" } as PluginActivation;
		});
		expect(await code(pool.provider(EMAIL, id))).toBe("AI_PROVIDER_NOT_CHOSEN");
		expect(opened).toHaveLength(0);
		choice.of.set(EMAIL, id);
		await pool.provider(EMAIL, id);

		// Chosen once more, after its address had come to lead to another place.
		choice.destination = "cloud";
		await pool.provider(EMAIL, id);
		expect(opened[0]?.close).toHaveBeenCalledOnce();
		expect(opened.map(({ target }) => target.destination)).toEqual(["cloud-no-train", "cloud"]);
	});

	it("opens nothing with settings that the instance's plugin can't take", async () => {
		const { pool, instance } = await scene();
		const messages = (settings: NewAiInstance["settings"], model = "claude-opus-5-5") =>
			hosted({ model, settings });
		const responses = (settings: NewAiInstance["settings"]) =>
			hosted({
				pluginId: "ai-responses-api",
				profile: "responses-api-v1",
				endpoint: RESPONSES,
				model: "dytest-model",
				settings,
			});
		for (const wrong of [
			messages({ effort: "minimal" }),
			messages({ maxTokens: 16_001 }),
			messages({ maxTokens: "16000" }),
			messages({ temperature: 1 }),
			messages({ stream: true }),
			messages({}, "dytest-model"),
			responses({ effort: "DYTEST" }),
			responses({ maxTokens: 16_000 }),
		])
			expect(await code(pool.provider(EMAIL, instance(wrong)))).toBe("AI_INSTANCE_INVALID");
		expect(opened).toHaveLength(0);
		await pool.provider(EMAIL, instance(messages({})));
		await pool.provider(EMAIL, instance(responses({})));
		await pool.provider(EMAIL, instance(responses({ effort: "minimal" })));
		expect(opened.map(({ options }) => ({ ...options.settings }))).toEqual([
			{ kind: "messages", effort: "medium", maxTokens: 16_000, stream: "omit", fallback: true },
			{ kind: "responses" },
			{ kind: "responses", effort: "minimal" },
		]);
	});

	it("opens a server with its format, and without a key only where the server may lack one", async () => {
		const { pool, instance, keyless, start } = await scene();
		const at = (endpoint: string, changes: Partial<NewAiInstance> = {}): NewAiInstance =>
			local({ endpoint, ...changes });
		const lan = "https://10.0.0.5/v1/chat/completions";
		const ollama = { format: "ollama", allowPlaintextLan: true } as const;
		await pool.provider(EMAIL, keyless(local()));
		await pool.provider(EMAIL, keyless(at("http://models.example.com/api/chat", ollama)));
		await pool.provider(EMAIL, instance(at(lan, { format: "json_object" })));
		expect(start).toHaveBeenCalledWith("ai-chat-completions");
		expect(
			opened.map(({ options: { settings, credential, target } }) => ({
				...settings,
				key: credential?.kind ?? null,
				at: target.endpoint,
			})),
		).toEqual([
			{
				kind: "compatible",
				format: "json_schema",
				allowPlaintextLan: false,
				key: null,
				at: "http://127.0.0.1:8080/v1/chat/completions",
			},
			{ kind: "compatible", ...ollama, key: null, at: "http://models.example.com/api/chat" },
			{
				kind: "compatible",
				format: "json_object",
				allowPlaintextLan: false,
				key: "provider-key",
				at: lan,
			},
		]);
		start.mockClear();
		for (const [create, input, refusal] of [
			[keyless, at(lan), "AI_INSTANCE_CREDENTIAL_MISSING"],
			[instance, local({ settings: { effort: "low" } }), "AI_PROVIDER_UNSUPPORTED"],
			[instance, at(lan, { settings: { effort: "low" } }), "AI_INSTANCE_INVALID"],
		] as const)
			expect(await code(pool.provider(EMAIL, create(input)))).toBe(refusal);
		expect(opened).toHaveLength(3);
		// The hub sends a key over https only, so it doesn't even start the plugin for the second.
		expect(start).toHaveBeenCalledOnce();
	});

	it("ends a server's provider with its configuration and with its plugin", async () => {
		const { f, pool, owner, keyless } = await scene();
		const id = keyless(local());
		await pool.provider(EMAIL, id);
		f.store.write((tx) =>
			f.instances.configure(tx, owner, id, 1, configuration(local({ model: "dytest-other" }))),
		);
		await pool.provider(EMAIL, id);
		pool.switchedOff({ pluginId: "ai-chat-completions" });
		await pool.provider(EMAIL, id);
		expect(opened.map(({ model, close }) => [model, close.mock.calls.length])).toEqual([
			["dytest-model", 1],
			["dytest-other", 1],
			["dytest-other", 0],
		]);
	});

	it("opens nothing when the instance or its plugin changed while the plugin started", async () => {
		const { f, pool, owner, instance, start } = await scene();
		const id = instance();
		const during = (change: () => unknown, generation = "3") =>
			start.mockImplementationOnce(async (pluginId) => {
				change();
				return { pluginId, generation } as PluginActivation;
			});
		during(() => {}, "4");
		expect(await code(pool.provider(EMAIL, id))).toBe("AI_PROVIDER_UNAVAILABLE");
		const next = configuration(hosted({ model: "claude-opus-5-5", settings: { effort: "high" } }));
		during(() => f.store.write((tx) => f.instances.configure(tx, owner, id, 1, next)));
		expect(await code(pool.provider(EMAIL, id))).toBe("AI_INSTANCE_STALE");
		during(() => f.store.write((tx) => f.instances.setState(tx, owner, id, "disabled")));
		expect(await code(pool.provider(EMAIL, id))).toBe("AI_INSTANCE_DISABLED");
		expect(opened).toHaveLength(0);
	});

	it("opens nothing before the hub has an owner", async () => {
		const { pool, instance, start } = await scene({ owner: () => null });
		expect(await code(pool.provider(EMAIL, instance()))).toBe("AI_PROVIDER_UNAVAILABLE");
		expect(start).not.toHaveBeenCalled();
	});

	it("ends all providers when it closes, and opens none after that", async () => {
		const { pool, instance } = await scene();
		const id = instance();
		await pool.provider(EMAIL, id);
		(opened[0] as Scripted).close.mockRejectedValueOnce(new Error("DYTEST still running"));
		await expect(pool.close()).rejects.toMatchObject({ code: "AI_PROVIDER_UNAVAILABLE" });
		await pool.close();
		expect(opened[0]?.close).toHaveBeenCalledTimes(2);
		expect(await code(pool.provider(EMAIL, id))).toBe("AI_PROVIDER_UNAVAILABLE");
	});

	it("announces a call of a profile that a module added, and only of that", async () => {
		const call = {};
		const composed = {
			registry: composedProfiles(COMPOSED),
			wrap: vi.fn(() => ({
				execute: vi.fn(async (..._request: unknown[]) => ({ status: 200, headers: [] })),
				stream: vi.fn(),
			})),
			beginCall: vi.fn(() => call),
			closeCall: vi.fn(),
		};
		const { pool, instance } = await scene({ composed: composed as never });
		await pool.provider(EMAIL, instance());
		const added = instance({
			...hosted({ model: "dytest-model", settings: {} }),
			profile: "responses-plan-v1",
			endpoint: COMPOSED,
		});
		await pool.provider(EMAIL, added);
		expect(opened[0]?.options.openCall).toBeUndefined();
		const { signal } = new AbortController();
		const open = opened[1]?.options.openCall?.("ai_probe", signal);
		expect(composed.beginCall).toHaveBeenCalledExactlyOnceWith({
			instance: added,
			operation: "ai_probe",
			signal,
		});
		const guarded = composed.wrap.mock.results[0]?.value;
		await open?.broker.execute("responses-plan-v1", 1, 2, undefined, undefined, signal);
		expect(guarded.execute.mock.calls[0]?.[0]).toBe(call);
		await opened[1]?.options.broker.execute(
			"responses-plan-v1",
			1,
			2,
			undefined,
			undefined,
			signal,
		);
		expect(guarded.execute.mock.calls[1]?.[0]).toBeUndefined();
		expect(composed.closeCall).not.toHaveBeenCalled();
		open?.close();
		expect(composed.closeCall).toHaveBeenCalledExactlyOnceWith(call);
	});
});
