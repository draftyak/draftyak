import { type ApiAccountPage, ApiClientError } from "@draftyak/client";
import { Account } from "@draftyak/protocol/entities/account";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addAiMode } from "../ai-modes.ts";
import type { AiRoutingIntents } from "./AiRoutingScreen.tsx";
import type {
	AccountRouting,
	InstanceAnswer,
	NewProvider,
	ProviderCalls,
	ProviderChoiceAnswer,
	ProviderInstance,
	ProviderPort,
	RemovalAnswer,
} from "./provider-port.ts";
import {
	createProvidersController,
	type ProvidersController,
	type ReadyProviders,
} from "./providers-controller.ts";

const id = (value: number): string => String(value).padStart(26, "0");
const SIGNAL = { signal: expect.any(AbortSignal) };

function instance(value: number, facts: Partial<ProviderInstance> = {}): ProviderInstance {
	return {
		id: id(value),
		name: `DYTEST provider ${value}`,
		pluginId: "ai-messages-api",
		profile: "messages-api-v1",
		endpoint: "https://models.example.invalid/v1/messages",
		model: "dytest-model",
		training: "no-train",
		configurationRevision: 1,
		state: "enabled",
		destination: "cloud",
		...facts,
	};
}
const server = (value: number, facts: Partial<ProviderInstance> = {}): ProviderInstance =>
	instance(value, {
		pluginId: "ai-chat-completions",
		profile: "chat-completions-v1",
		endpoint: "http://127.0.0.1:8080/v1/chat/completions",
		destination: "local",
		...facts,
	});

function record(value: number, status: Account["status"] = "active") {
	const account = Account.parse({
		channel: "email",
		id: id(value),
		userId: id(90),
		alias: `dytest-${value}`,
		mode: "full",
		status,
		deletionDeadline: null,
		historyLimitDays: 30,
		disclosureVersion: 1,
		createdAt: 0,
		pluginInstanceId: id(91),
		address: `owner${value}@example.invalid`,
	});
	return { account, generation: 1 };
}

const KEYED: NewProvider = {
	name: "DYTEST new",
	pluginId: "ai-messages-api",
	profile: "messages-api-v1",
	model: "dytest-model",
	training: "no-train",
	server: null,
};
const KEYLESS: NewProvider = {
	...KEYED,
	pluginId: "ai-chat-completions",
	profile: "chat-completions-v1",
	server: {
		endpoint: "http://127.0.0.1:8080/v1/chat/completions",
		format: "json_schema",
		allowPlaintextLan: false,
	},
};

function routing(value: number, facts: Partial<AccountRouting> = {}): AccountRouting {
	return {
		accountId: id(value),
		revision: 3,
		providerId: null,
		refusal: "not-chosen",
		automatic: false,
		permissions: [],
		...facts,
	};
}

/** A hub with one hosted provider, 11, that account 1 allows and uses. */
function hub() {
	const held = {
		instances: [instance(11)] as ProviderInstance[],
		accounts: [record(1), record(2)],
		routing: [
			routing(1, {
				providerId: id(11),
				refusal: null,
				permissions: [{ providerId: id(11), since: 5, lapsed: null }],
			}),
			routing(2),
		] as AccountRouting[],
	};
	const calls = {
		pageAccounts: vi.fn<ProviderPort["pageAccounts"]>(
			async () => ({ accounts: held.accounts, nextId: null }) as ApiAccountPage,
		),
		listAiInstances: vi.fn<ProviderCalls["listAiInstances"]>(async () => ({
			instances: held.instances,
		})),
		getAccountRouting: vi.fn<ProviderCalls["getAccountRouting"]>(async (accountId) => {
			const found = held.routing.find((known) => known.accountId === accountId);
			if (found === undefined) throw new ApiClientError("NOT_FOUND");
			return found;
		}),
		withdrawProvider: vi.fn<ProviderCalls["withdrawProvider"]>(async () => ({
			consentWithdrawn: true,
			autoDraftStopped: false,
		})),
		chooseAccountProvider: vi.fn<ProviderCalls["chooseAccountProvider"]>(
			async (accountId, instanceId, revision) => ({
				outcome: "chosen",
				routing: {
					...routing(0),
					accountId,
					providerId: instanceId,
					refusal: null,
					revision: revision + 1,
				},
			}),
		),
		createAiInstance: vi.fn<ProviderCalls["createAiInstance"]>(async () => ({
			outcome: "saved",
			instance: instance(12),
		})),
		changeAiInstance: vi.fn<ProviderCalls["changeAiInstance"]>(async () => ({
			outcome: "saved",
			instance: instance(11, { model: "dytest-next", configurationRevision: 2 }),
		})),
		removeAiInstance: vi.fn<ProviderCalls["removeAiInstance"]>(async () => ({
			outcome: "removed",
			notices: [],
		})),
		openReview: vi.fn<ProviderCalls["openReview"]>(async () => "opened"),
		takesKeys: true,
	};
	return { held, calls };
}

const settle = async (): Promise<void> => {
	for (let turn = 0; turn < 3; turn++) await new Promise<void>((done) => setImmediate(done));
};
const made: ProvidersController[] = [];

function create(port: ProviderPort): ProvidersController {
	const controller = createProvidersController(port);
	made.push(controller);
	return controller;
}

async function opened(port: ProviderPort): Promise<ProvidersController> {
	const controller = create(port);
	controller.open();
	await settle();
	return controller;
}

function ready(controller: ProvidersController): ReadyProviders {
	const snapshot = controller.getSnapshot();
	if (snapshot.status !== "ready") throw new Error(`DYTEST not ready: ${snapshot.status}`);
	return snapshot;
}
const gone = (value: number, notices: readonly string[] = []) => ({
	id: id(value),
	name: `DYTEST provider ${value}`,
	notices,
});
/** One action of the owner on provider 11 for each call of the hub. */
const ACTIONS = {
	change: ({ changeProvider }: AiRoutingIntents) =>
		changeProvider(id(11), { configurationRevision: 1, model: "dytest-next" }),
	remove: ({ removeProvider }: AiRoutingIntents) => removeProvider(id(11)),
	enterKey: ({ enterKey }: AiRoutingIntents) => enterKey(id(11)),
	allow: ({ requestPermission }: AiRoutingIntents) => requestPermission(id(2), id(11)),
	stop: ({ withdrawPermission }: AiRoutingIntents) => withdrawPermission(id(1), id(11)),
	choose: ({ chooseProvider }: AiRoutingIntents) => chooseProvider(id(2), id(11)),
};
const names = (controller: ProvidersController): string[] =>
	ready(controller).providers.map(({ name }) => name);
const allowedBy = (controller: ProvidersController, account = 0): readonly unknown[] | null =>
	ready(controller).accounts[account]?.routing?.permissions ?? null;
const chosenBy = (controller: ProvidersController, account = 0): string | null | undefined =>
	ready(controller).accounts[account]?.routing?.providerId;

afterEach(async () => {
	for (const controller of made.splice(0)) await controller.close();
});

describe("reading the providers", () => {
	it("starts only when a view shows them, and once", async () => {
		const { calls } = hub();
		const controller = create(calls);
		await controller.refetch(new AbortController().signal);
		controller.retry();
		expect(calls.listAiInstances).not.toHaveBeenCalled();
		expect(controller.getSnapshot()).toEqual({ status: "idle" });
		controller.open();
		controller.open();
		expect(controller.getSnapshot()).toEqual({ status: "loading" });
		await settle();
		expect(calls.listAiInstances).toHaveBeenCalledExactlyOnceWith(SIGNAL);
		expect(calls.getAccountRouting.mock.calls).toEqual([
			[id(1), SIGNAL],
			[id(2), SIGNAL],
		]);
		const { providers, accounts, stale } = ready(controller);
		expect(stale).toBe(false);
		expect(providers).toEqual([
			{
				id: id(11),
				name: "DYTEST provider 11",
				hosted: true,
				mode: "api-key",
				endpoint: "https://models.example.invalid/v1/messages",
				model: "dytest-model",
				training: "no-train",
				state: "enabled",
				revision: 1,
				destination: "cloud",
			},
		]);
		expect(
			accounts.map(({ routing: known }) => [known?.providerId, known?.permissions.length]),
		).toEqual([
			[id(11), 1],
			[null, 0],
		]);
		expect(Object.isFrozen(accounts[0]?.account)).toBe(true);
	});

	it.each<[string, ProviderInstance, object]>([
		["a server on this computer", server(12), { hosted: false, mode: "none" }],
		[
			"a server in the local network with a key",
			server(12, { endpoint: "https://192.168.0.2/api/chat", destination: "local-network" }),
			{ hosted: false, mode: "api-key", destination: "local-network" },
		],
		[
			"a server in the local network that can't be sent a key",
			server(12, { endpoint: "http://192.168.0.2/api/chat", destination: "local-network" }),
			{ hosted: false, mode: "none", destination: "local-network" },
		],
		[
			"a server known by name",
			server(12, { endpoint: "https://models.example.invalid/api/chat", destination: null }),
			{ hosted: false, mode: "api-key", destination: null },
		],
		[
			"a provider that may train",
			instance(12, { training: "may-train" }),
			{ hosted: true, destination: "cloud", training: "may-train" },
		],
		[
			"a kind this page doesn't set up",
			instance(12, { profile: "dytest-other-v1" }),
			{ hosted: true, mode: "other" },
		],
	])("describes %s", async (_case, listed, facts) => {
		const { calls, held } = hub();
		held.instances = [listed];
		expect(ready(await opened(calls)).providers[0]).toMatchObject(facts);
	});

	it("reads again when the view comes back, but not twice at once", async () => {
		const { calls } = hub();
		const controller = await opened(calls);
		controller.open();
		controller.open();
		expect(ready(controller).stale).toBe(false);
		await settle();
		expect(calls.listAiInstances).toHaveBeenCalledTimes(2);
	});

	it("reads every page of the accounts", async () => {
		const { calls } = hub();
		calls.pageAccounts
			.mockResolvedValueOnce({ accounts: [record(1)], nextId: id(1) } as ApiAccountPage)
			.mockResolvedValueOnce({ accounts: [record(2)], nextId: null } as ApiAccountPage);
		const controller = await opened(calls);
		expect(calls.pageAccounts.mock.calls.map(([after]) => after)).toEqual([null, id(1)]);
		expect(ready(controller).accounts).toHaveLength(2);
	});

	it("gives up on a directory that goes in circles", async () => {
		const { calls } = hub();
		calls.pageAccounts.mockResolvedValue({
			accounts: [record(1)],
			nextId: id(1),
		} as ApiAccountPage);
		expect((await opened(calls)).getSnapshot()).toEqual({ status: "error" });
		expect(calls.pageAccounts).toHaveBeenCalledTimes(2);
	});

	it.each<[string, (made: ReturnType<typeof hub>) => void]>([
		["a missing hub", ({ calls }) => calls.listAiInstances.mockRejectedValue(new Error("DYTEST"))],
		["an unknown field", ({ held }) => Object.assign(held.instances[0] ?? {}, { key: "DYTEST" })],
		["the same provider twice", ({ held }) => held.instances.push(instance(11))],
		[
			"more providers than a hub can hold",
			({ held }) => {
				held.instances = Array.from({ length: 33 }, (_, index) => instance(100 + index));
			},
		],
		[
			"a permission without a time",
			({ held }) => {
				held.routing = [
					routing(1, { permissions: [{ providerId: id(11), since: -1, lapsed: null }] }),
				];
			},
		],
		[
			"the same permission twice",
			({ held }) => {
				const permission = { providerId: id(11), since: 5, lapsed: null };
				held.routing = [routing(1, { permissions: [permission, permission] })];
			},
		],
		[
			"neither a provider nor a reason for none",
			({ held }) => {
				held.routing = [routing(1, { refusal: null })];
			},
		],
		[
			"the answer for another account",
			({ calls }) => calls.getAccountRouting.mockResolvedValue(routing(2)),
		],
		[
			"no answer about the permissions",
			({ calls }) => calls.getAccountRouting.mockRejectedValue(new Error("DYTEST")),
		],
	])("shows nothing after %s, and reads again when asked", async (_case, spoil) => {
		const spoiled = hub();
		spoil(spoiled);
		const controller = await opened(spoiled.calls);
		expect(controller.getSnapshot()).toEqual({ status: "error" });
		const { calls } = hub();
		spoiled.calls.listAiInstances.mockImplementation(calls.listAiInstances);
		spoiled.calls.getAccountRouting.mockImplementation(calls.getAccountRouting);
		controller.retry();
		controller.retry();
		expect(controller.getSnapshot()).toEqual({ status: "loading" });
		await settle();
		expect(names(controller)).toEqual(["DYTEST provider 11"]);
		expect(spoiled.calls.listAiInstances).toHaveBeenCalledTimes(2);
	});

	it("keeps what it had when a later read fails, and says that it is old", async () => {
		const { calls } = hub();
		const controller = await opened(calls);
		calls.listAiInstances.mockRejectedValueOnce(new Error("DYTEST"));
		await expect(controller.refetch(new AbortController().signal)).rejects.toThrow(
			"Providers unavailable",
		);
		expect(ready(controller).stale).toBe(true);
		expect(names(controller)).toEqual(["DYTEST provider 11"]);
		controller.retry();
		await settle();
		expect(ready(controller).stale).toBe(false);
	});

	it("reads once more for all who ask during a read", async () => {
		const { calls, held } = hub();
		const controller = await opened(calls);
		const gate = Promise.withResolvers<void>();
		calls.listAiInstances.mockImplementationOnce(async () => {
			const { instances } = held;
			await gate.promise;
			return { instances };
		});
		const first = controller.refetch(new AbortController().signal);
		held.instances = [instance(12)];
		const later = [1, 2].map(() => controller.refetch(new AbortController().signal));
		gate.resolve();
		await first;
		await Promise.all(later);
		expect(names(controller)).toEqual(["DYTEST provider 12"]);
		expect(calls.listAiInstances).toHaveBeenCalledTimes(3);
	});

	it("lets a caller leave without stopping the read for the others", async () => {
		const { calls } = hub();
		const controller = await opened(calls);
		const caller = new AbortController();
		const left = controller.refetch(caller.signal);
		const stays = controller.refetch(new AbortController().signal);
		caller.abort(new Error("DYTEST left"));
		await expect(left).rejects.toThrow("DYTEST left");
		await stays;
		await expect(controller.refetch(caller.signal)).rejects.toThrow("DYTEST left");
	});

	it("ends its reads when it closes, and starts none afterwards", async () => {
		const { calls } = hub();
		let signal: AbortSignal | undefined;
		calls.listAiInstances.mockImplementation(async (options) => {
			signal = options?.signal;
			return new Promise((_, reject) => {
				signal?.addEventListener("abort", () => reject(new Error("DYTEST aborted")));
			});
		});
		const controller = create(calls);
		controller.open();
		const waiting = controller.refetch(new AbortController().signal);
		const closing = controller.close();
		expect(signal?.aborted).toBe(true);
		expect(controller.close()).toBe(closing);
		await expect(waiting).rejects.toThrow("Providers unavailable");
		await closing;
		expect(controller.getSnapshot()).toEqual({ status: "closed" });
		controller.open();
		controller.retry();
		await controller.refetch(new AbortController().signal);
		await expect(controller.intents.enterKey(id(11))).rejects.toThrow("Providers unavailable");
		expect(calls.listAiInstances).toHaveBeenCalledOnce();
		expect(calls.openReview).not.toHaveBeenCalled();
	});
});

describe("a version without a call", () => {
	it("says that it has no providers at all without their list", async () => {
		const { calls } = hub();
		const controller = await opened({ pageAccounts: calls.pageAccounts });
		expect(controller.getSnapshot()).toEqual({ status: "unavailable" });
		controller.retry();
		await controller.refetch(new AbortController().signal);
		expect(calls.pageAccounts).not.toHaveBeenCalled();
	});

	it("never says what an account allows when the hub can't tell", async () => {
		const { calls, held } = hub();
		const { getAccountRouting: _, ...older } = calls;
		expect(ready(await opened(older)).accounts.map(({ routing: known }) => known)).toEqual([
			null,
			null,
		]);
		held.routing = held.routing.slice(1);
		const controller = await opened(calls);
		expect(allowedBy(controller, 0)).toBeNull();
		expect(allowedBy(controller, 1)).toEqual([]);
		expect(await controller.intents.chooseProvider(id(1), id(11))).toBe("changed");
		expect(calls.chooseAccountProvider).not.toHaveBeenCalled();
	});

	it("answers each action in one fixed way and asks the hub nothing", async () => {
		const { calls } = hub();
		const { pageAccounts, listAiInstances, getAccountRouting } = calls;
		const port = { pageAccounts, listAiInstances, getAccountRouting };
		const { can, intents } = await opened(port);
		expect(
			await Promise.all([
				intents.requestPermission(id(1), id(11)),
				intents.withdrawPermission(id(1), id(11)),
				intents.chooseProvider(id(1), id(11)),
				intents.enterKey(id(11)),
				intents.addProvider(KEYED),
				intents.addProvider(KEYLESS),
				intents.changeProvider(id(11), { configurationRevision: 1, model: "dytest-next" }),
				intents.removeProvider(id(11)),
			]),
		).toEqual(Array.from({ length: 8 }, () => "unavailable"));
		expect(listAiInstances).toHaveBeenCalledOnce();
		expect(can).toEqual({
			approvalWindow: false,
			enterKey: false,
			permissions: true,
			withdraw: false,
			choose: false,
			add: false,
			change: false,
			remove: false,
		});
		expect(Object.values(create(calls).can).every(Boolean)).toBe(true);
	});

	it("adds no provider that needs a key without the window that takes it", async () => {
		const { calls } = hub();
		const { openReview: _, ...browser } = calls;
		const { intents } = await opened(browser);
		expect(await intents.addProvider(KEYED)).toBe("unavailable");
		const network = { ...KEYLESS, server: { ...KEYLESS.server, endpoint: "https://192.168.0.2/" } };
		expect(await intents.addProvider(network as NewProvider)).toBe("unavailable");
		expect(calls.createAiInstance).not.toHaveBeenCalled();
		calls.createAiInstance.mockResolvedValue({ outcome: "saved", instance: server(12) });
		expect(await intents.addProvider(KEYLESS)).toBe("added");
	});
});

describe.each([undefined, false])("a version whose word about keys is %s", (takesKeys) => {
	it("asks for none and adds no provider that needs one", async () => {
		const { calls } = hub();
		const { can, intents } = await opened({ ...calls, takesKeys });
		expect(can).toMatchObject({ approvalWindow: true, enterKey: false });
		expect(await intents.enterKey(id(11))).toBe("unavailable");
		expect(await intents.addProvider(KEYED)).toBe("unavailable");
		expect(calls.createAiInstance).not.toHaveBeenCalled();
		expect(calls.openReview).not.toHaveBeenCalled();
		expect(await intents.requestPermission(id(2), id(11))).toBe("done");
	});
});

describe("a provider of a plugin that came with a billing mode", () => {
	const PLAN = {
		pluginId: "dytest-ai",
		profile: "responses-plan-v1",
		endpoint: "https://plan.example.invalid/v1/responses",
	};
	const addPlan = (): (() => void) =>
		addAiMode({
			provider: { mode: "dytest-plan", component: () => null },
			billing: { mode: "dytest-plan", label: "DYTEST plan", component: () => null },
			plugin: { id: PLAN.pluginId, label: "DYTEST plan", profiles: ["responses-plan-v1"] },
		});
	const modes = (controller: ProvidersController): unknown[] =>
		ready(controller).providers.map(({ mode, hosted }) => [mode, hosted]);

	it("is known as one while the plugin is there, without another read", async () => {
		const { calls, held } = hub();
		held.instances = [instance(12, PLAN), instance(13, { ...PLAN, profile: "responses-api-v1" })];
		const controller = await opened(calls);
		const seen = vi.fn();
		controller.subscribe(seen);
		expect(modes(controller)).toEqual([
			["other", true],
			["other", true],
		]);
		const release = addPlan();
		expect(modes(controller)).toEqual([
			["dytest-plan", true],
			["other", true],
		]);
		release();
		expect(modes(controller)[0]).toEqual(["other", true]);
		expect(seen).toHaveBeenCalledTimes(2);
		await controller.close();
		addPlan()();
		expect(seen).toHaveBeenCalledTimes(3);
		expect(calls.listAiInstances).toHaveBeenCalledOnce();
	});

	it("is added without a key, and only while the plugin is there", async () => {
		const { calls } = hub();
		calls.createAiInstance.mockResolvedValue({ outcome: "saved", instance: instance(12, PLAN) });
		const controller = await opened(calls);
		const { pluginId, profile } = PLAN;
		const asked: NewProvider = { ...KEYED, pluginId, profile };
		expect(await controller.intents.addProvider(asked)).toBe("unavailable");
		const release = addPlan();
		expect(await controller.intents.addProvider(asked)).toBe("added");
		expect(calls.createAiInstance).toHaveBeenCalledExactlyOnceWith(asked, SIGNAL);
		expect(modes(controller).at(-1)).toEqual(["dytest-plan", true]);
		expect(calls.openReview).not.toHaveBeenCalled();
		release();
	});
});

const ASKS = [
	[
		"a permission",
		({ intents }: ProvidersController) => intents.requestPermission(id(2), id(11)),
		{ kind: "policy.routing-loosen", ids: [id(2), id(11)] },
	],
	[
		"a key",
		({ intents }: ProvidersController) => intents.enterKey(id(11)),
		{ kind: "tool.secret-set", ids: [id(11)] },
	],
] as const;

describe.each(ASKS)("asking for %s", (_asked, ask, review) => {
	it("opens the approval window with the ids alone, after another look at the facts", async () => {
		const { calls } = hub();
		expect(await ask(await opened(calls))).toBe("done");
		expect(calls.listAiInstances).toHaveBeenCalledTimes(2);
		expect(calls.openReview).toHaveBeenCalledExactlyOnceWith(review, expect.any(AbortSignal));
	});

	it.each<[string, (made: ReturnType<typeof hub>) => void]>([
		[
			"address",
			({ held }) => {
				held.instances = [instance(11, { endpoint: "https://other.example.invalid/" })];
			},
		],
		[
			"destination",
			({ held }) => {
				held.instances = [instance(11, { destination: null })];
			},
		],
		[
			"revision",
			({ held }) => {
				held.instances = [instance(11, { configurationRevision: 2 })];
			},
		],
		[
			"existence",
			({ held }) => {
				held.instances = [];
			},
		],
	])("opens nothing when the %s isn't what the page showed", async (_fact, move) => {
		const changed = hub();
		const controller = await opened(changed.calls);
		move(changed);
		expect(await ask(controller)).toBe("changed");
		expect(changed.calls.openReview).not.toHaveBeenCalled();
	});

	it("compares the account only where it matters", async () => {
		const { calls, held } = hub();
		const controller = await opened(calls);
		held.accounts = [record(1), record(2, "paused")];
		expect(await ask(controller)).toBe(review.ids.length === 1 ? "done" : "changed");
	});

	it.each([
		["FORBIDDEN", "refused", 2],
		["STALE", "changed", 3],
	] as const)("passes on the window's answer %s as %s", async (answer, shown, reads) => {
		const { calls } = hub();
		calls.openReview.mockResolvedValue(answer);
		expect(await ask(await opened(calls))).toBe(shown);
		await settle();
		expect(calls.listAiInstances).toHaveBeenCalledTimes(reads);
	});

	it.each<[string, (made: ReturnType<typeof hub>) => void]>([
		["the window doesn't open", ({ calls }) => calls.openReview.mockResolvedValue("UNAVAILABLE")],
		["the window fails", ({ calls }) => calls.openReview.mockRejectedValue(new Error("DYTEST"))],
		["the hub can't be read", ({ calls }) => calls.listAiInstances.mockRejectedValue(new Error())],
	])("claims nothing when %s", async (_case, fail) => {
		const failing = hub();
		const controller = await opened(failing.calls);
		fail(failing);
		await expect(ask(controller)).rejects.toThrow();
	});
});

describe("withdrawing a permission", () => {
	it("shows the result at once, and no older answer brings it back", async () => {
		const { calls, held } = hub();
		const controller = await opened(calls);
		const older = Promise.withResolvers<AccountRouting>();
		calls.getAccountRouting.mockReturnValueOnce(older.promise);
		const [before] = held.routing;
		const refresh = controller.refetch(new AbortController().signal);
		await settle();
		held.routing = [routing(1, { refusal: "not-allowed" }), routing(2)];
		expect(await controller.intents.withdrawPermission(id(1), id(11))).toBe("done");
		expect(calls.withdrawProvider).toHaveBeenCalledExactlyOnceWith(id(1), id(11), SIGNAL);
		expect(allowedBy(controller)).toEqual([]);
		expect(ready(controller).accounts[0]?.routing).toMatchObject({
			providerId: null,
			refusal: "not-allowed",
		});
		const seen: unknown[] = [];
		controller.subscribe(() => seen.push(allowedBy(controller)));
		older.resolve(before ?? routing(1));
		await refresh;
		expect(allowedBy(controller)).toEqual([]);
		expect(seen.every((allowed) => Array.isArray(allowed) && allowed.length === 0)).toBe(true);
	});

	it("keeps a permission that the owner gave again before the answer came", async () => {
		const { calls, held } = hub();
		const answer = Promise.withResolvers<unknown>();
		calls.withdrawProvider.mockReturnValueOnce(answer.promise);
		const controller = await opened(calls);
		const stop = ACTIONS.stop(controller.intents);
		held.routing = [
			routing(1, { permissions: [{ providerId: id(11), since: 9, lapsed: null }] }),
			routing(2),
		];
		await controller.refetch(new AbortController().signal);
		const seen: unknown[] = [];
		controller.subscribe(() => seen.push(allowedBy(controller)?.length));
		answer.resolve({ consentWithdrawn: true, autoDraftStopped: false });
		expect(await stop).toBe("done");
		await settle();
		expect(seen).toEqual([1]);
	});

	it("keeps the result when the hub can't be read afterwards", async () => {
		const { calls } = hub();
		const controller = await opened(calls);
		calls.listAiInstances.mockRejectedValue(new Error("DYTEST"));
		expect(await controller.intents.withdrawPermission(id(1), id(11))).toBe("done");
		await settle();
		expect(allowedBy(controller)).toEqual([]);
		expect(ready(controller).stale).toBe(true);
	});

	it.each([
		["FORBIDDEN", "refused"],
		["NOT_FOUND", "changed"],
	] as const)("keeps the permission after %s and looks again", async (code, answer) => {
		const { calls } = hub();
		calls.withdrawProvider.mockRejectedValue(new ApiClientError(code));
		const controller = await opened(calls);
		expect(await controller.intents.withdrawPermission(id(1), id(11))).toBe(answer);
		await settle();
		expect(allowedBy(controller)).toHaveLength(1);
		expect(calls.listAiInstances).toHaveBeenCalledTimes(2);
	});

	it("claims nothing without an answer, and looks again", async () => {
		const { calls } = hub();
		calls.withdrawProvider.mockRejectedValue(new ApiClientError("CLIENT_UNAVAILABLE"));
		const controller = await opened(calls);
		await expect(controller.intents.withdrawPermission(id(1), id(11))).rejects.toThrow(
			"Providers unavailable",
		);
		await settle();
		expect(calls.listAiInstances).toHaveBeenCalledTimes(2);
	});
});

describe("choosing the provider that drafts", () => {
	const ALLOWED = { permissions: [{ providerId: id(11), since: 5, lapsed: null }] };
	/** Account 1 chooses provider 11, which it may use. The hub answers when the test says so. */
	async function choosing(provider = instance(11), permitted: Partial<AccountRouting> = ALLOWED) {
		const { calls, held } = hub();
		held.instances = [provider];
		held.routing = [routing(1, permitted), routing(2)];
		const { promise, resolve } = Promise.withResolvers<ProviderChoiceAnswer>();
		calls.chooseAccountProvider.mockReturnValueOnce(promise);
		const controller = await opened(calls);
		const choice = controller.intents.chooseProvider(id(1), id(11));
		const chosen = { ...permitted, providerId: id(11), refusal: null, revision: 4 };
		const answer = () => resolve({ outcome: "chosen", routing: routing(1, chosen) });
		return { calls, held, controller, choice, answer };
	}

	it.each([
		["stop", "not-allowed"],
		["remove", "not-chosen"],
	] as const)(
		"doesn't come back when the answer to it is later than the one to a %s",
		async (action, refusal) => {
			const { calls, held, controller, choice, answer } = await choosing();
			held.routing = [routing(1, { refusal, revision: 4 }), routing(2)];
			if (action === "remove") held.instances = [];
			expect(await ACTIONS[action](controller.intents)).toBe("done");
			await settle();
			const seen: unknown[] = [];
			controller.subscribe(() => seen.push([chosenBy(controller), allowedBy(controller)]));
			answer();
			expect(await choice).toBe("changed");
			expect(seen).toEqual([[null, []]]);
			expect(calls.listAiInstances).toHaveBeenCalledTimes(3);
		},
	);

	it.each(["change", "remove"] as const)(
		"doesn't come back after a %s where the account needed no permission",
		async (action) => {
			const { calls, controller, choice, answer } = await choosing(server(11), {});
			const endpoint = "http://127.0.0.1:1234/v1/chat/completions";
			calls.changeAiInstance.mockResolvedValue({
				outcome: "saved",
				instance: server(11, { endpoint, configurationRevision: 2 }),
			});
			calls.listAiInstances.mockRejectedValue(new Error("DYTEST"));
			expect(await ACTIONS[action](controller.intents)).toBe("done");
			answer();
			await expect(choice).rejects.toThrow("Providers unavailable");
			expect(chosenBy(controller)).toBeNull();
		},
	);

	it("claims nothing about a choice that came to nothing when the hub can't be read", async () => {
		const { calls, held, controller, choice, answer } = await choosing();
		held.routing = [routing(1, { refusal: "not-allowed", revision: 4 }), routing(2)];
		await ACTIONS.stop(controller.intents);
		await settle();
		calls.listAiInstances.mockRejectedValue(new Error("DYTEST"));
		answer();
		await expect(choice).rejects.toThrow("Providers unavailable");
		expect(chosenBy(controller)).toBeNull();
		expect(allowedBy(controller)).toEqual([]);
	});

	it("keeps what another device chose since then", async () => {
		const { held, controller, choice, answer } = await choosing();
		const theirs = { ...ALLOWED, providerId: id(12), refusal: null, revision: 5 };
		held.routing = [routing(1, theirs), routing(2)];
		await controller.refetch(new AbortController().signal);
		answer();
		expect(await choice).toBe("changed");
		expect(chosenBy(controller)).toBe(id(12));
	});

	it("is shown at once after a reading that found nothing new", async () => {
		const { calls, controller, choice, answer } = await choosing();
		await controller.refetch(new AbortController().signal);
		calls.listAiInstances.mockRejectedValue(new Error("DYTEST"));
		answer();
		expect(await choice).toBe("done");
		expect(chosenBy(controller)).toBe(id(11));
	});

	it("names the revision that the owner saw and shows the answer at once", async () => {
		const { calls } = hub();
		const controller = await opened(calls);
		calls.listAiInstances.mockRejectedValue(new Error("DYTEST"));
		expect(await controller.intents.chooseProvider(id(2), id(11))).toBe("done");
		expect(chosenBy(controller, 1)).toBe(id(11));
		expect(calls.chooseAccountProvider).toHaveBeenCalledExactlyOnceWith(id(2), id(11), 3, SIGNAL);
	});

	it("changes nothing when the hub refuses", async () => {
		const { calls } = hub();
		calls.chooseAccountProvider.mockRejectedValueOnce(new ApiClientError("FORBIDDEN"));
		const controller = await opened(calls);
		expect(await controller.intents.chooseProvider(id(2), id(11))).toBe("refused");
		expect(chosenBy(controller, 1)).toBeNull();
	});

	it.each(["stale", "refused"] as const)(
		"shows what holds when the hub answers %s",
		async (outcome) => {
			const { calls } = hub();
			const controller = await opened(calls);
			calls.listAiInstances.mockRejectedValue(new Error("DYTEST"));
			calls.chooseAccountProvider.mockResolvedValueOnce({
				outcome,
				routing: routing(2, { providerId: id(12), refusal: null, revision: 5 }),
			});
			expect(await controller.intents.chooseProvider(id(2), id(11))).toBe("changed");
			expect(chosenBy(controller, 1)).toBe(id(12));
		},
	);

	it.each<[string, unknown]>([
		["for another account", { outcome: "chosen", routing: routing(1) }],
		["without what holds now", { outcome: "chosen" }],
		["of an unknown kind", { outcome: "DYTEST", routing: routing(2) }],
	])("claims nothing after an answer %s, and looks again", async (_case, answer) => {
		const { calls } = hub();
		const controller = await opened(calls);
		calls.chooseAccountProvider.mockResolvedValueOnce(answer as ProviderChoiceAnswer);
		await expect(controller.intents.chooseProvider(id(2), id(11))).rejects.toThrow(
			"Providers unavailable",
		);
		expect(chosenBy(controller, 1)).toBeNull();
		await settle();
		expect(calls.listAiInstances).toHaveBeenCalledTimes(2);
	});
});

describe("adding, changing and removing", () => {
	it("adds a provider first, and then lets the approval window ask for its key", async () => {
		const { calls, held } = hub();
		const controller = await opened(calls);
		held.instances = [instance(11), instance(12)];
		expect(await controller.intents.addProvider(KEYED)).toBe("done");
		expect(calls.createAiInstance).toHaveBeenCalledExactlyOnceWith(KEYED, SIGNAL);
		expect(calls.openReview).toHaveBeenCalledExactlyOnceWith(
			{ kind: "tool.secret-set", ids: [id(12)] },
			expect.any(AbortSignal),
		);
		expect(names(controller)).toEqual(["DYTEST provider 11", "DYTEST provider 12"]);
	});

	it.each<[string, (calls: ReturnType<typeof hub>["calls"]) => void]>([
		["is refused", (calls) => calls.openReview.mockResolvedValue("FORBIDDEN")],
		["is out of date", (calls) => calls.openReview.mockResolvedValue("STALE")],
		["isn't there", (calls) => calls.openReview.mockResolvedValue("UNAVAILABLE")],
		["fails", (calls) => calls.openReview.mockRejectedValue(new Error("DYTEST"))],
	])("says that a new provider has no key when the window for it %s", async (_case, fail) => {
		const { calls } = hub();
		fail(calls);
		const controller = await opened(calls);
		expect(await controller.intents.addProvider(KEYED)).toBe("key-missing");
	});

	it.each<[string, (calls: ReturnType<typeof hub>["calls"]) => void, string]>([
		[
			"invalid",
			(calls) => calls.createAiInstance.mockResolvedValue({ outcome: "invalid" }),
			"invalid",
		],
		[
			"over the limit",
			(calls) => calls.createAiInstance.mockResolvedValue({ outcome: "limit" }),
			"limit",
		],
		[
			"malformed",
			(calls) => calls.createAiInstance.mockRejectedValue(new ApiClientError("INVALID_REQUEST")),
			"invalid",
		],
		[
			"forbidden",
			(calls) => calls.createAiInstance.mockRejectedValue(new ApiClientError("FORBIDDEN")),
			"refused",
		],
	])("adds nothing that is %s", async (_case, fail, answer) => {
		const { calls } = hub();
		fail(calls);
		const controller = await opened(calls);
		expect(await controller.intents.addProvider(KEYED)).toBe(answer);
		expect(names(controller)).toEqual(["DYTEST provider 11"]);
		expect(calls.openReview).not.toHaveBeenCalled();
	});

	it("claims nothing about a provider when the answer is lost or malformed, and looks again", async () => {
		const { calls, held } = hub();
		const controller = await opened(calls);
		held.instances = [instance(11), instance(12)];
		calls.createAiInstance.mockRejectedValueOnce(new ApiClientError("CLIENT_UNAVAILABLE"));
		await expect(controller.intents.addProvider(KEYED)).rejects.toThrow("Providers unavailable");
		await settle();
		expect(names(controller)).toEqual(["DYTEST provider 11", "DYTEST provider 12"]);
		calls.createAiInstance.mockResolvedValueOnce({ outcome: "saved" } as never);
		await expect(controller.intents.addProvider(KEYED)).rejects.toThrow("Providers unavailable");
		expect(calls.openReview).not.toHaveBeenCalled();
	});

	it("shows a new provider at once, also when the hub can't be read afterwards", async () => {
		const { calls } = hub();
		calls.createAiInstance.mockResolvedValue({ outcome: "saved", instance: server(12) });
		const controller = await opened(calls);
		calls.listAiInstances.mockRejectedValue(new Error("DYTEST"));
		expect(await controller.intents.addProvider(KEYLESS)).toBe("added");
		await settle();
		expect(names(controller)).toEqual(["DYTEST provider 11", "DYTEST provider 12"]);
		expect(ready(controller).stale).toBe(true);
	});

	it.each(["on this page", "on another device"])(
		"doesn't bring a provider back that was removed %s before its change was answered",
		async (where) => {
			const { calls, held } = hub();
			const answer = Promise.withResolvers<InstanceAnswer>();
			calls.changeAiInstance.mockReturnValueOnce(answer.promise);
			const controller = await opened(calls);
			const change = ACTIONS.change(controller.intents);
			held.instances = [];
			held.routing = [routing(1), routing(2)];
			if (where === "on this page") await ACTIONS.remove(controller.intents);
			else await controller.refetch(new AbortController().signal);
			await settle();
			calls.listAiInstances.mockRejectedValue(new Error("DYTEST"));
			answer.resolve({ outcome: "saved", instance: instance(11, { configurationRevision: 2 }) });
			expect(await change).toBe("changed");
			await settle();
			expect(names(controller)).toEqual([]);
			expect(ready(controller)).toMatchObject({ removed: [gone(11)], stale: true });
		},
	);

	it("asks for no key of a provider that was removed before its addition was answered", async () => {
		const { calls, held } = hub();
		const answer = Promise.withResolvers<InstanceAnswer>();
		calls.createAiInstance.mockReturnValueOnce(answer.promise);
		const controller = await opened(calls);
		const addition = controller.intents.addProvider(KEYED);
		for (const instances of [[instance(11), instance(12)], [instance(11)]]) {
			held.instances = instances;
			await controller.refetch(new AbortController().signal);
		}
		expect(ready(controller).removed).toEqual([gone(12)]);
		answer.resolve({ outcome: "saved", instance: instance(12) });
		expect(await addition).toBe("changed");
		expect(calls.openReview).not.toHaveBeenCalled();
		expect(names(controller)).toEqual(["DYTEST provider 11"]);
	});

	it("changes a provider that the hub lists again", async () => {
		const { calls, held } = hub();
		const controller = await opened(calls);
		for (const instances of [[], [instance(11)]]) {
			held.instances = instances;
			await controller.refetch(new AbortController().signal);
		}
		expect(await ACTIONS.change(controller.intents)).toBe("done");
		expect(ready(controller).providers[0]?.model).toBe("dytest-next");
	});

	it("keeps what another device saved after a change that is answered late", async () => {
		const { calls, held } = hub();
		const answer = Promise.withResolvers<InstanceAnswer>();
		calls.changeAiInstance.mockReturnValueOnce(answer.promise);
		const controller = await opened(calls);
		const change = ACTIONS.change(controller.intents);
		held.instances = [instance(11, { configurationRevision: 3, model: "dytest-theirs" })];
		await controller.refetch(new AbortController().signal);
		calls.listAiInstances.mockRejectedValue(new Error("DYTEST"));
		answer.resolve({ outcome: "saved", instance: instance(11, { configurationRevision: 2 }) });
		expect(await change).toBe("done");
		await settle();
		expect(ready(controller).providers[0]).toMatchObject({ revision: 3, model: "dytest-theirs" });
	});

	it("changes a provider and shows the hub's answer at once", async () => {
		const { calls } = hub();
		const controller = await opened(calls);
		const later = new Promise<never>(() => {});
		calls.listAiInstances.mockReturnValue(later);
		const change = { configurationRevision: 1, model: "dytest-next" };
		expect(await controller.intents.changeProvider(id(11), change)).toBe("done");
		expect(calls.changeAiInstance).toHaveBeenCalledExactlyOnceWith(id(11), change, SIGNAL);
		expect(ready(controller).providers[0]).toMatchObject({ model: "dytest-next", revision: 2 });
		calls.listAiInstances.mockReset();
		made.length = 0;
	});

	it.each<[string, (calls: ReturnType<typeof hub>["calls"]) => void]>([
		["is stale", (calls) => calls.changeAiInstance.mockResolvedValue({ outcome: "stale" })],
		[
			"has no provider",
			(calls) => calls.changeAiInstance.mockRejectedValue(new ApiClientError("NOT_FOUND")),
		],
	])("reads again when a change %s", async (_case, fail) => {
		const { calls, held } = hub();
		fail(calls);
		const controller = await opened(calls);
		held.instances = [instance(11, { configurationRevision: 3, model: "dytest-theirs" })];
		const change = { configurationRevision: 1, model: "dytest-mine" };
		expect(await controller.intents.changeProvider(id(11), change)).toBe("changed");
		await settle();
		expect(ready(controller).providers[0]).toMatchObject({ revision: 3, model: "dytest-theirs" });
	});

	it.each<[string, Partial<ProviderInstance>, Partial<AccountRouting>]>([
		[
			"address",
			{ endpoint: "https://other.example.invalid/v1/messages" },
			{ providerId: null, refusal: "not-chosen", permissions: [] },
		],
		[
			"answer about training",
			{ training: "may-train" },
			{ providerId: null, refusal: "not-chosen", permissions: [] },
		],
		["model", { model: "dytest-next" }, { providerId: id(11), refusal: null }],
	])("shows at once what another %s leaves to the accounts", async (_fact, facts, left) => {
		const { calls } = hub();
		calls.changeAiInstance.mockResolvedValue({
			outcome: "saved",
			instance: instance(11, { configurationRevision: 2, ...facts }),
		});
		const controller = await opened(calls);
		calls.listAiInstances.mockRejectedValue(new Error("DYTEST"));
		expect(await ACTIONS.change(controller.intents)).toBe("done");
		await settle();
		const { providers, accounts } = ready(controller);
		expect(providers[0]).toMatchObject({ revision: 2, ...facts });
		expect(accounts[0]?.routing).toMatchObject(left);
		expect(allowedBy(controller)).toHaveLength(left.permissions?.length ?? 1);
	});

	it("removes a provider with its permissions and shows the notices", async () => {
		const { calls, held } = hub();
		calls.removeAiInstance.mockResolvedValue({ outcome: "removed", notices: ["DYTEST_NOTICE"] });
		const controller = await opened(calls);
		held.instances = [];
		held.routing = [routing(1), routing(2)];
		expect(await controller.intents.removeProvider(id(11))).toBe("done");
		expect(calls.removeAiInstance).toHaveBeenCalledExactlyOnceWith(id(11), SIGNAL);
		expect(names(controller)).toEqual([]);
		expect(allowedBy(controller)).toEqual([]);
		expect(chosenBy(controller)).toBeNull();
		expect(ready(controller).removed).toEqual([gone(11, ["DYTEST_NOTICE"])]);
	});

	it.each<[string, (calls: ReturnType<typeof hub>["calls"]) => void, string]>([
		[
			"is stale",
			(calls) => calls.removeAiInstance.mockResolvedValue({ outcome: "stale" }),
			"changed",
		],
		[
			"is refused",
			(calls) => calls.removeAiInstance.mockRejectedValue(new ApiClientError("FORBIDDEN")),
			"refused",
		],
	])("keeps the provider when a removal %s", async (_case, fail, answer) => {
		const { calls } = hub();
		fail(calls);
		const controller = await opened(calls);
		expect(await controller.intents.removeProvider(id(11))).toBe(answer);
		await settle();
		expect(names(controller)).toEqual(["DYTEST provider 11"]);
		expect(ready(controller).removed).toEqual([]);
	});
});

describe("a provider that is gone", () => {
	const missing = new ApiClientError("NOT_FOUND");

	it.each<[string, (calls: ReturnType<typeof hub>["calls"]) => void, keyof typeof ACTIONS]>([
		[
			"a stale change",
			(calls) => calls.changeAiInstance.mockResolvedValue({ outcome: "stale" }),
			"change",
		],
		["a change", (calls) => calls.changeAiInstance.mockRejectedValue(missing), "change"],
		[
			"a stale removal",
			(calls) => calls.removeAiInstance.mockResolvedValue({ outcome: "stale" }),
			"remove",
		],
		["a removal", (calls) => calls.removeAiInstance.mockRejectedValue(missing), "remove"],
		["a key", () => {}, "enterKey"],
		["a permission", () => {}, "allow"],
		["a stop", (calls) => calls.withdrawProvider.mockRejectedValue(missing), "stop"],
		["a choice", (calls) => calls.chooseAccountProvider.mockRejectedValue(missing), "choose"],
	])("is named after %s that didn't find it", async (_case, fail, action) => {
		const { calls, held } = hub();
		fail(calls);
		const controller = await opened(calls);
		held.instances = [instance(12)];
		expect(await ACTIONS[action](controller.intents)).toBe("changed");
		await settle();
		expect(names(controller)).toEqual(["DYTEST provider 12"]);
		expect(ready(controller).removed).toEqual([gone(11)]);
	});

	it("is named once when it leaves the list before the removal is answered", async () => {
		const { calls, held } = hub();
		const answer = Promise.withResolvers<RemovalAnswer>();
		calls.removeAiInstance.mockReturnValue(answer.promise);
		const controller = await opened(calls);
		const removal = controller.intents.removeProvider(id(11));
		held.instances = [];
		await controller.refetch(new AbortController().signal);
		expect(ready(controller).removed).toEqual([gone(11)]);
		answer.resolve({ outcome: "removed", notices: ["DYTEST_NOTICE"] });
		expect(await removal).toBe("done");
		expect(ready(controller).removed).toEqual([gone(11, ["DYTEST_NOTICE"])]);
	});

	it("stays named until the next action, or until the owner hides what the hub couldn't confirm", async () => {
		const { calls, held } = hub();
		held.instances = [instance(11), instance(12), instance(13)];
		calls.removeAiInstance.mockResolvedValue({ outcome: "removed", notices: ["DYTEST_NOTICE"] });
		const controller = await opened(calls);
		held.instances = [instance(12), instance(13)];
		await controller.intents.removeProvider(id(11));
		held.instances = [instance(13)];
		await controller.refetch(new AbortController().signal);
		expect(ready(controller).removed).toEqual([gone(11, ["DYTEST_NOTICE"]), gone(12)]);
		await controller.intents.withdrawPermission(id(1), id(13));
		await settle();
		expect(ready(controller).removed).toEqual([gone(11, ["DYTEST_NOTICE"])]);
		controller.intents.hideRemoved();
		expect(ready(controller)).toMatchObject({ removed: [], stale: false });
		await controller.refetch(new AbortController().signal);
		expect(ready(controller).removed).toEqual([]);
	});
});
