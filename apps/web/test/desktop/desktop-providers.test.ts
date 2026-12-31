// @vitest-environment node
import { type ApiClient, createApiClient } from "@draftyak/client";
import { afterEach, describe, expect, it } from "vitest";
import type { DesktopCall, DesktopOperation } from "../../src/desktop/desktop-bridge.ts";
import {
	createDesktopPlatform,
	DESKTOP_API_ORIGIN,
	type DesktopPlatform,
	DesktopPlatformError,
} from "../../src/desktop/desktop-platform.ts";
import type { NewProvider } from "../../src/features/ai-routing/provider-port.ts";
import { createProvidersController } from "../../src/features/ai-routing/providers-controller.ts";
import { scriptedProviders } from "../app/scripted-providers.ts";
import { type FakeBridge, fakeBridge, id, mailbox, reply } from "./desktop-fixtures.ts";

const ACCOUNT = id(1);
const INSTANCE = id(11);
const RUN = id(60);
const API = `${DESKTOP_API_ORIGIN}/api/v1`;
const platforms: DesktopPlatform[] = [];
afterEach(async () => {
	for (const platform of platforms.splice(0)) await platform.close();
});

function open(answer: FakeBridge["answer"]): {
	readonly bridge: FakeBridge;
	readonly platform: DesktopPlatform;
	readonly client: ApiClient;
} {
	const bridge = fakeBridge(answer);
	const platform = createDesktopPlatform(bridge);
	platforms.push(platform);
	const client = createApiClient({ transport: platform, baseUrl: new URL(DESKTOP_API_ORIGIN) });
	return { bridge, platform, client };
}
async function failure(work: Promise<unknown>): Promise<unknown> {
	return work.then(
		() => "resolved",
		(error: unknown) => (error instanceof DesktopPlatformError ? error.code : error),
	);
}
const parsed = (body: Uint8Array | null): unknown =>
	body && JSON.parse(new TextDecoder().decode(body));

const added: NewProvider = {
	name: "DYTEST cloud",
	pluginId: "ai-messages-api",
	profile: "messages-api-v1",
	model: "dytest-model",
	training: "no-train",
	server: null,
};
const { server: _, ...named } = added;
const instance = {
	...named,
	id: INSTANCE,
	endpoint: "https://models.example.invalid/v1/messages",
	destination: "cloud",
	configurationRevision: 2,
	state: "enabled",
};
const routing = {
	accountId: ACCOUNT,
	revision: 4,
	providerId: INSTANCE,
	refusal: null,
	automatic: false,
	permissions: [{ providerId: INSTANCE, since: 1000, lapsed: null }],
};
const run = {
	id: RUN,
	draftId: id(40),
	accountId: ACCOUNT,
	instanceId: INSTANCE,
	state: "RUNNING",
	reason: null,
	destination: null,
	model: "dytest-model",
	tokens: null,
	draftRev: null,
	ownerNotes: null,
	questions: [],
	omittedMessages: null,
	truncatedCharacters: null,
	retryAt: null,
	startedAt: 1000,
	finishedAt: null,
};
const taken = { consentWithdrawn: true, autoDraftStopped: true };
const change = { configurationRevision: 1, model: "dytest-model" };

/** Requests of the typed client, with a true answer to each. */
const REQUESTS: readonly (readonly [
	operation: DesktopOperation,
	ask: (client: ApiClient) => Promise<unknown>,
	call: Partial<Record<keyof DesktopCall, unknown>>,
	answer: unknown,
])[] = [
	[
		"createAiInstance",
		(client) => client.createAiInstance(added),
		{ body: added },
		{ outcome: "saved", instance },
	],
	[
		"changeAiInstance",
		(client) => client.changeAiInstance(INSTANCE, change),
		{ id: INSTANCE, body: change },
		{ outcome: "saved", instance },
	],
	[
		"removeAiInstance",
		(client) => client.removeAiInstance(INSTANCE),
		{ id: INSTANCE },
		{ outcome: "removed", notices: ["DYTEST_SESSION_OPEN"] },
	],
	["getAccountRouting", (client) => client.getAccountRouting(ACCOUNT), { id: ACCOUNT }, routing],
	[
		"chooseAccountProvider",
		(client) => client.chooseAccountProvider(ACCOUNT, INSTANCE, 3),
		{ id: ACCOUNT, body: { instanceId: INSTANCE, revision: 3 } },
		{ outcome: "chosen", routing },
	],
	[
		"withdrawProvider",
		(client) => client.withdrawProvider(ACCOUNT, INSTANCE),
		{ id: ACCOUNT, before: INSTANCE },
		taken,
	],
	["stopAutoDraft", (client) => client.stopAutoDraft(ACCOUNT), { id: ACCOUNT }, taken],
	["getDraftRun", (client) => client.getDraftRun(RUN), { id: RUN }, run],
	[
		"stopDraftRun",
		(client) => client.stopDraftRun(RUN),
		{ id: RUN },
		{ ...run, state: "CANCELLED", reason: "CANCELLED", finishedAt: 2000 },
	],
];

describe("a request about providers or drafting over the desktop platform", () => {
	it.each(REQUESTS)("is a named %s with its ids and its body", async (...row) => {
		const [operation, ask, call, answer] = row;
		const { bridge, client } = open(() => reply(answer));
		await expect(ask(client)).resolves.toEqual(answer);
		expect(bridge.calls.map(({ call }) => ({ ...call, body: parsed(call.body) }))).toEqual([
			{ operation, id: null, before: null, body: null, ...call },
		]);
	});

	it.each(REQUESTS)("reports each refusal of a %s", async (_operation, ask) => {
		for (const [status, code] of [
			[400, "INVALID_REQUEST"],
			[403, "FORBIDDEN"],
			[503, "UNAVAILABLE"],
		] as const) {
			const { client } = open(() => reply({ code }, status));
			await expect(ask(client)).rejects.toMatchObject({ code });
		}
	});

	it("gives the client nothing of another account, provider or run", async () => {
		const other = id(77);
		const answers = new Map(REQUESTS.map(([operation, , , answer]) => [operation, answer]));
		const { client } = open(({ operation }) => reply(answers.get(operation)));
		for (const ask of [
			() => client.changeAiInstance(other, change),
			() => client.getAccountRouting(other),
			() => client.chooseAccountProvider(other, INSTANCE, 3),
			() => client.getDraftRun(other),
			() => client.stopDraftRun(other),
		])
			await expect(ask()).rejects.toMatchObject({ code: "CLIENT_INVALID_RESPONSE" });
	});
});

/** Each request with the hub's limits for its body, 0 for one that has none, and for its answer. */
const LIMITS = [
	["createAiInstance", "POST", "ai/instances", 4096, 4096],
	["changeAiInstance", "PUT", `ai/instances/${INSTANCE}`, 4096, 4096],
	["removeAiInstance", "POST", `ai/instances/${INSTANCE}/remove`, 0, 65_536],
	["getAccountRouting", "GET", `ai/accounts/${ACCOUNT}/routing`, 0, 32_768],
	["chooseAccountProvider", "PUT", `ai/accounts/${ACCOUNT}/provider`, 4096, 32_768],
	["withdrawProvider", "POST", `policy/providers/${ACCOUNT}/${INSTANCE}/withdraw`, 0, 4096],
	["stopAutoDraft", "POST", `policy/auto-draft/${ACCOUNT}/stop`, 0, 4096],
	["askForDraft", "POST", "draft-runs", 49_152, 20_480],
	["getDraftRun", "GET", `draft-runs/${RUN}`, 0, 20_480],
	["stopDraftRun", "POST", `draft-runs/${RUN}/stop`, 0, 20_480],
] as const;
const CHANGES = LIMITS.filter(([, method]) => method !== "GET");

describe("the size of a request about providers or drafting", () => {
	it.each(LIMITS)("leaves an answer to %s at the hub's own limit", async (...row) => {
		const [operation, method, path, sent, limit] = row;
		let size: number = limit;
		const { bridge, platform } = open(() => ({ status: 200, body: new Uint8Array(size) }));
		const body = sent > 0 ? "{}" : null;
		const ask = () => platform.fetch(new Request(`${API}/${path}`, { method, body }));
		expect((await (await ask()).arrayBuffer()).byteLength).toBe(limit);
		size += 1;
		expect(await failure(ask())).toBe("INVALID_RESPONSE");
		expect(bridge.calls.map(({ call }) => call.operation)).toEqual([operation, operation]);
	});

	it.each(CHANGES)("holds a %s to the hub's own limit", async (operation, method, path, limit) => {
		const { bridge, platform } = open(() => reply({}));
		const ask = (size: number) => {
			const body = size > 0 ? new Uint8Array(size).fill(0x20) : null;
			return platform.fetch(new Request(`${API}/${path}`, { method, body }));
		};
		expect((await ask(limit)).status).toBe(200);
		expect(bridge.calls.map(({ call }) => [call.operation, call.body?.byteLength ?? 0])).toEqual([
			[operation, limit],
		]);
		expect(await failure(ask(limit + 1))).toBe("INVALID_REQUEST");
		if (limit > 0) expect(await failure(ask(0))).toBe("INVALID_REQUEST");
		expect(bridge.calls).toHaveLength(1);
	});
});

it("refuses every other request about providers and drafting without a native call", async () => {
	const { bridge, platform } = open(() => reply(routing));
	const one = `ai/instances/${INSTANCE}`;
	const account = `ai/accounts/${ACCOUNT}`;
	const allowed = `policy/providers/${ACCOUNT}/${INSTANCE}`;
	const automatic = `policy/auto-draft/${ACCOUNT}`;
	const asked = `draft-runs/${RUN}`;
	for (const [method, path] of [
		["PUT", "ai/instances"],
		["POST", "ai/instances?all=1"],
		["POST", "ai/instances/"],
		["PUT", "ai/instances/dytest"],
		["PUT", `${one}/`],
		["PUT", `${one}?force=1`],
		["PUT", `${one}/${INSTANCE}`],
		["POST", one],
		["DELETE", one],
		["POST", `${one}/key`],
		["POST", `${one}/state`],
		["GET", `${one}/remove`],
		["DELETE", `${one}/remove`],
		["POST", "ai/instances//remove"],
		["POST", "ai/instances/dytest/remove"],
		["POST", `${one}/remove?force=1`],
		["GET", account],
		["GET", "ai/accounts/dytest/routing"],
		["GET", `${account}/routing?all=1`],
		["GET", `${account}/${INSTANCE}/routing`],
		["PUT", `${account}/routing`],
		["GET", `${account}/provider`],
		["POST", `${account}/provider`],
		["DELETE", `${account}/provider`],
		["PUT", "ai/accounts/dytest/provider"],
		["PUT", `${account}/provider?revision=1`],
		["PUT", `${account}/provider/${INSTANCE}`],
		["POST", `policy/providers/${ACCOUNT}/withdraw`],
		["POST", `policy/providers/${ACCOUNT}/dytest/withdraw`],
		["POST", `policy/providers/dytest/${INSTANCE}/withdraw`],
		["POST", `policy/providers//${INSTANCE}/withdraw`],
		["POST", `${allowed}/${INSTANCE}/withdraw`],
		["POST", `${allowed}/withdraw?force=1`],
		["PUT", `${allowed}/withdraw`],
		["GET", allowed],
		["POST", `${allowed}/allow`],
		["POST", automatic],
		["POST", `${automatic}/start`],
		["PUT", `${automatic}/stop`],
		["POST", `${automatic}/stop?force=1`],
		["POST", "policy/auto-draft/dytest/stop"],
		["GET", "draft-runs"],
		["PUT", "draft-runs"],
		["POST", "draft-runs?wait=1"],
		["GET", "draft-runs/dytest"],
		["GET", `${asked}/`],
		["GET", `${asked}?wait=1`],
		["POST", asked],
		["DELETE", asked],
		["GET", `${asked}/stop`],
		["POST", "draft-runs/dytest/stop"],
		["POST", `${asked}/stop?force=1`],
		["POST", `${asked}/${RUN}/stop`],
	] as const)
		for (const body of method === "GET" ? [null] : [null, "{}"]) {
			const request = new Request(`${API}/${path}`, { method, body });
			expect(await failure(platform.fetch(request)), `${method} ${path} ${body}`).toBe(
				"INVALID_REQUEST",
			);
		}
	expect(bridge.calls).toEqual([]);
});

it.each(CHANGES)(
	"makes no native %s call for a caller who gives up at once",
	async (_operation, method, path, limit) => {
		const { bridge, platform } = open(() => reply(routing));
		const caller = new AbortController();
		const { signal } = caller;
		const body = limit > 0 ? "{}" : null;
		const asked = failure(platform.fetch(new Request(`${API}/${path}`, { method, body, signal })));
		caller.abort();
		expect(await asked).toBe("UNAVAILABLE");
		expect(bridge.calls).toEqual([]);
	},
);

it("lets the providers page do all its work by named calls", async () => {
	const { calls: hub, reviews, confirm } = scriptedProviders();
	const { bridge, client, platform } = open(async ({ operation, id: of, before, body }) => {
		const one = of ?? "";
		const sent = parsed(body) as never;
		switch (operation) {
			case "pageAccounts":
				return reply({
					accounts: [{ account: { ...mailbox, id: ACCOUNT }, generation: 1 }],
					nextId: null,
				});
			case "listAiInstances":
				return reply(await hub.listAiInstances());
			case "createAiInstance":
				return reply(await hub.createAiInstance(sent));
			case "changeAiInstance":
				return reply(await hub.changeAiInstance(one, sent));
			case "removeAiInstance":
				return reply(await hub.removeAiInstance(one));
			case "getAccountRouting":
				return reply(await hub.getAccountRouting(one));
			case "chooseAccountProvider": {
				const { instanceId, revision } = sent as { instanceId: string; revision: number };
				return reply(await hub.chooseAccountProvider(one, instanceId, revision));
			}
			case "withdrawProvider":
				await hub.withdrawProvider(one, before ?? "");
				return reply(taken);
			default:
				return reply({ code: "UNAVAILABLE" }, 503);
		}
	});
	bridge.review = (review) => hub.openReview(review as never, new AbortController().signal);
	const page = createProvidersController({ ...client, openReview: platform.openReview });
	const { signal } = new AbortController();
	const shown = async () => {
		await page.refetch(signal);
		const snapshot = page.getSnapshot();
		if (snapshot.status !== "ready") throw new Error(`DYTEST providers are ${snapshot.status}`);
		const { providers, accounts } = snapshot;
		return {
			models: providers.map(({ model }) => model),
			drafts: accounts.map(({ routing }) => routing?.providerId),
			allowed: accounts.flatMap(({ routing }) => routing?.permissions ?? []).length,
		};
	};
	page.open();
	expect(await shown()).toEqual({ models: [], drafts: [null], allowed: 0 });
	const local: NewProvider = {
		...added,
		name: "DYTEST local",
		pluginId: "ai-chat-completions",
		profile: "chat-completions-v1",
		server: {
			endpoint: "http://127.0.0.1:11434/api/chat",
			format: "ollama",
			allowPlaintextLan: false,
		},
	};
	expect(await page.intents.addProvider(local)).toBe("added");
	const made = id(901);
	expect(await shown()).toEqual({ models: ["dytest-model"], drafts: [null], allowed: 0 });
	expect(
		await page.intents.changeProvider(made, { configurationRevision: 1, model: "dytest-next" }),
	).toBe("done");
	expect(await page.intents.requestPermission(ACCOUNT, made)).toBe("done");
	expect(reviews).toEqual([{ kind: "policy.routing-loosen", ids: [ACCOUNT, made] }]);
	confirm();
	expect(await shown()).toEqual({ models: ["dytest-next"], drafts: [null], allowed: 1 });
	expect(await page.intents.chooseProvider(ACCOUNT, made)).toBe("done");
	expect(await shown()).toEqual({ models: ["dytest-next"], drafts: [made], allowed: 1 });
	expect(await page.intents.withdrawPermission(ACCOUNT, made)).toBe("done");
	expect(await shown()).toEqual({ models: ["dytest-next"], drafts: [null], allowed: 0 });
	expect(await page.intents.removeProvider(made)).toBe("done");
	expect(await shown()).toEqual({ models: [], drafts: [null], allowed: 0 });
	await page.close();
});
