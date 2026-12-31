import childProcess, { type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { setImmediate as turn } from "node:timers/promises";
import {
	COMPATIBLE_CHAT_PATH,
	COMPATIBLE_HOST,
	COMPATIBLE_OLLAMA_PATH,
} from "@draftyak/fakes/compatible";
import {
	builtinRegistrations,
	type CredentialBinding,
	CredentialKindRegistry,
	CredentialRefusal,
	type CredentialValue,
	CredentialVault,
	createAiProfileRegistry,
	createProductionProviderBroker,
	type DraftProvider,
	DraftProviderError,
	openPluginDraftProvider,
	type PluginDraftProvider,
	type PluginDraftProviderOptions,
	type ProviderCallOrigin,
	type ProviderConsentTarget,
	type ProviderHttpBroker,
	type ProviderMetadataCall,
} from "@draftyak/hub";
import type { AiProfile, PluginManifestV1 } from "@draftyak/protocol/manifest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { issuerOAuth } from "../../../../packages/protocol/src/manifest/auth-issuer.ts";
import type { NativeDrafting } from "../../src/ai/drafting.ts";
import { answerProviderFetch } from "../../src/ai/providers/plugin-draft.ts";
import { openBoundedProviderStream } from "../../src/ai/providers/streaming.ts";
import type { DraftRunFailure } from "../../src/ai/runs.ts";
import type { InstalledBundle } from "../../src/artifacts/index.ts";
import type { DraftBinding } from "../../src/drafts/revisions.ts";
import type { TimerClock } from "../../src/kernel/clock.ts";
import { newId } from "../../src/kernel/ids.ts";
import { withNetworkTestHooks } from "../../src/plugins/broker/network/test-context.ts";
import { validateDiscovery } from "../../src/plugins/discovery/index.ts";
import { createPluginSupervisor, PluginHostRefusal } from "../../src/plugins/supervisor/index.ts";
import {
	canary,
	type DraftingFixture,
	draftingFixture,
	NETWORK,
	REPLY,
	refused,
} from "../ai/drafting-fixture.ts";
import { holdsAny } from "../credentials/helpers.ts";
import { createTlsFixture } from "../plugins/broker/tls-fixture.ts";
import { makeRoots, type Roots } from "../plugins/supervisor-helpers.ts";
import {
	type Api,
	bundlePlugin,
	claudePage,
	compatible,
	fallback,
	jumpingClock,
	messages,
	padded,
	pluginManifest,
	responses,
	type Served,
	type ServerFormat,
	type Step,
	serve,
	serveHere,
	serverAnswer,
} from "./plugin-draft-fixture.ts";

/** What a test puts in place of the hub's own: a profile on demand, a plan, an answer's limit. */
const instead = vi.hoisted(
	(): {
		profile?: AiProfile | undefined;
		plan?: ProviderConsentTarget | undefined;
		maxBytes?: number | undefined;
	} => ({}),
);
vi.mock("../../src/ai/providers/on-demand.ts", async (original) => {
	const real = await original<typeof import("../../src/ai/providers/on-demand.ts")>();
	const assertProviderCallOrigin: typeof real.assertProviderCallOrigin = (...call) =>
		real.assertProviderCallOrigin(call[0], call[1], call[2], instead.profile);
	return { ...real, assertProviderCallOrigin };
});
vi.mock("../../src/ai/routing.ts", async (original) => {
	const real = await original<typeof import("../../src/ai/routing.ts")>();
	const providerDestination: typeof real.providerDestination = (target, address) =>
		address === "cloud" &&
		target.profileId === instead.plan?.profileId &&
		target.endpoint === instead.plan.endpoint
			? instead.plan.destination
			: real.providerDestination(target, address);
	return { ...real, providerDestination };
});
vi.mock("../../src/ai/providers/streaming.ts", async (original) => {
	const real = await original<typeof import("../../src/ai/providers/streaming.ts")>();
	const openBoundedProviderStream = vi.fn<typeof real.openBoundedProviderStream>(
		(broker, args, sink, options) =>
			real.openBoundedProviderStream(broker, args, sink, {
				...options,
				maxBytes: instead.maxBytes ?? options?.maxBytes,
			}),
	);
	return { ...real, openBoundedProviderStream };
});

let f: DraftingFixture;
let roots: Roots;
let tls: Awaited<ReturnType<typeof createTlsFixture>>;
let contrary: InstalledBundle;
const bundles = new Map<string, InstalledBundle>();
const cleanups: (() => unknown)[] = [];
let spawned: { readonly node: boolean; readonly child: ChildProcess }[] = [];

beforeAll(async () => {
	f = await draftingFixture();
	roots = makeRoots();
	tls = await createTlsFixture(["api.anthropic.com", "api.openai.com", COMPATIBLE_HOST]);
	for (const { plugin, entry } of [messages, responses, compatible])
		bundles.set(plugin, await bundlePlugin(roots, plugin, `plugins/${plugin}`, entry));
	contrary = await bundlePlugin(
		roots,
		"contrary",
		"apps/hub",
		"test/ai-providers/fixtures/contrary-provider.mjs",
	);
});
afterAll(async () => {
	await f?.close();
	roots?.cleanup();
});
beforeEach(() => {
	const node = realpathSync.native(process.execPath);
	const spawn = childProcess.spawn;
	vi.spyOn(childProcess, "spawn").mockImplementation(((...call: Parameters<typeof spawn>) => {
		const child = spawn(...call);
		spawned.push({ node: call[0] === node, child });
		return child;
	}) as typeof spawn);
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	instead.profile = undefined;
	instead.plan = undefined;
	instead.maxBytes = undefined;
	vi.restoreAllMocks();
	await until(() => spawned.every(({ child }) => ended(child)));
	spawned = [];
});

const until = async (ready: () => boolean): Promise<void> => {
	for (const end = performance.now() + 60_000; !ready(); await turn())
		if (performance.now() > end) throw new Error("DYTEST condition never held");
};
const ended = (child: ChildProcess): boolean =>
	child.pid === undefined || child.exitCode !== null || child.signalCode !== null;
const processes = (): number => spawned.filter(({ node }) => node).length;
const good = JSON.stringify(REPLY);
const { row, list } = responses.metadata as NonNullable<Api["metadata"]>;
const by = (origin: ProviderCallOrigin): ProviderMetadataCall => ({
	origin,
	signal: new AbortController().signal,
});

interface Run {
	readonly binding: DraftBinding;
	readonly controller: AbortController;
	readonly runId: string;
	readonly result: Promise<unknown>;
}
async function failed(run: Run, reason: DraftRunFailure, attempts = 1): Promise<void> {
	expect(await refused(() => run.result)).toMatchObject({ reason });
	expect(f.current(run.binding).draft.rev).toBe(1);
	expect(f.run(run.runId)).toMatchObject({ reason, attempts, notes: null, draftRev: null });
}
function asks(drafting: NativeDrafting, model: string) {
	const ask = (origin?: ProviderCallOrigin, binding = f.draft()): Run => {
		const controller = new AbortController();
		const started = drafting.start(
			f.native.peer,
			f.selection(binding, { model }),
			controller.signal,
			origin,
		);
		started.result.catch(() => {});
		return { binding, controller, ...started };
	};
	/** The next draft, once the provider has let go of the last one. */
	const next = async (): Promise<Run> => {
		const binding = f.draft();
		let run: Run | undefined;
		await until(() => {
			try {
				run = ask(undefined, binding);
			} catch (error) {
				if ((error as { code?: unknown }).code !== "DRAFT_BUSY") throw error;
			}
			return run !== undefined;
		});
		return run as Run;
	};
	return { ask, next };
}

interface Options {
	readonly bundle?: InstalledBundle;
	readonly model?: string;
	readonly clock?: TimerClock;
	readonly cut?: boolean;
	/** Runs when the hub connects. */
	readonly connected?: () => void;
	/** Runs with each request of the plugin, before the hub answers it. */
	readonly asked?: (method: string, served: Served) => unknown;
	/** Runs once, after the provider answered the first request of a run. */
	between?: () => void;
}
interface Scene extends ReturnType<typeof asks> {
	readonly served: Served;
	readonly target: ProviderConsentTarget;
	readonly provider: PluginDraftProvider;
	readonly options: PluginDraftProviderOptions;
	/** The signs of work that the draft runs have seen so far. */
	readonly signs: () => number;
	readonly bound: CredentialBinding;
	readonly reference: string;
	/** Each key the vault has held, the current one last. */
	readonly keys: string[];
	replace(): void;
}
/** The network of a test: the vendor's names lead to its fake. */
const online = <T>(served: Served, work: () => Promise<T>): Promise<T> =>
	withNetworkTestHooks(
		{
			ca: tls.ca,
			resolve: async () => [{ address: "8.8.8.8", family: 4 }],
			dial: () => ({ address: "127.0.0.1", family: 4, port: served.port }),
		},
		work,
	);
/** A plugin that is switched on, behind a host that knows one way for its requests. */
async function switchedOn(
	bundle: InstalledBundle,
	manifest: PluginManifestV1,
	clock?: TimerClock,
	asked?: (method: string) => unknown,
): Promise<PluginDraftProviderOptions["plugin"]> {
	const supervisor = await createPluginSupervisor({
		dataRoot: roots.dataRoot,
		stdioRoot: roots.stdioRoot,
		host: {
			request: async (method, params, context) => {
				await asked?.(method);
				if (method !== "host/fetch") throw new PluginHostRefusal("DENIED");
				return (await answerProviderFetch(params, context)) as never;
			},
		},
		...(clock ? { clock } : {}),
	});
	cleanups.push(async () => {
		expect((await supervisor.close()).cleanupFailures).toBe(0);
	});
	const activation = await supervisor.activate(
		{
			pluginId: manifest.id,
			generation: bundle.inventory.integrity,
			bundle,
			manifest,
			acceptSurface: ({ discover, tools }) => validateDiscovery("ai-provider", discover, tools).ok,
		},
		{ epoch: { id: newId(), signal: new AbortController().signal } },
	);
	return { activation, manifest };
}
const bundled = ({ plugin }: Api): InstalledBundle => bundles.get(plugin) as InstalledBundle;
/** A hosted provider as the owner allows it, at its own address. */
const hosted = ({ endpoint, profile }: Api): ProviderConsentTarget => ({
	...f.target(endpoint),
	profileId: profile,
	destination: "cloud-no-train",
});
/** The options of a provider, but for its plugin and what a credential's kind decides. */
const common = (
	api: Api,
	target: ProviderConsentTarget,
	broker: ProviderHttpBroker,
): Omit<PluginDraftProviderOptions, "credential" | "plugin"> => ({
	database: f.native.database,
	broker,
	target,
	model: api.model,
	settings: api.settings,
});
/** The provider as the draft runs have it, with the signs of work that they have seen so far. */
function watched(
	provider: PluginDraftProvider,
	options: Options = {},
): { readonly seen: DraftProvider; readonly signs: () => number } {
	let signs = 0;
	return {
		signs: () => signs,
		seen: {
			target: provider.target,
			model: provider.model,
			generate: async (request, call) => {
				const onProgress = (): void => {
					signs++;
					call.onProgress();
				};
				const outcome = await provider.generate(request, { ...call, onProgress });
				const { between } = options;
				options.between = undefined;
				between?.();
				return outcome;
			},
			revalidate: (scope) => provider.revalidate(scope),
			close: () => provider.close(),
		},
	};
}
async function play(
	api: Api,
	steps: readonly Step[],
	work: (scene: Scene) => Promise<void>,
	options: Options = {},
): Promise<void> {
	const target = hosted(api);
	await f.consent(target);
	const { database } = f.native;
	const bound = {
		ownerKind: "provider",
		ownerId: target.instanceId,
		kind: "provider-key",
	} as const;
	const keys = [canary("key")];
	const value = () => ({ kind: "provider-key" as const, key: keys.at(-1) as string });
	const reference = database.write((scope) =>
		f.vault.createInTransaction(database.sql(scope), bound, value()),
	);
	const served = await serve(api, steps, tls, {
		connected: () => options.connected?.(),
		cut: options.cut ?? false,
	});
	cleanups.push(() => served.close());
	await online(served, async () => {
		const broker = createProductionProviderBroker({ vault: f.vault, networkPolicy: NETWORK });
		cleanups.push(() => broker.close());
		const model = options.model ?? api.model;
		const opened: PluginDraftProviderOptions = {
			...common(api, target, broker),
			plugin: await switchedOn(
				options.bundle ?? bundled(api),
				pluginManifest(api),
				options.clock,
				(method) => options.asked?.(method, served),
			),
			model,
			credential: { vault: f.vault, reference, kind: "provider-key" },
		};
		const provider = openPluginDraftProvider(opened);
		const { seen, signs } = watched(provider, options);
		const drafting = f.drafting(seen);
		cleanups.push(() => drafting.close());
		await work({
			served,
			target,
			provider,
			options: opened,
			signs,
			bound,
			reference,
			keys,
			replace: () => {
				keys.push(canary("key"));
				database.write((scope) =>
					f.vault.replaceInTransaction(database.sql(scope), reference, bound, value()),
				);
			},
			...asks(drafting, model),
		});
	});
}

interface Here extends ReturnType<typeof asks> {
	readonly received: Awaited<ReturnType<typeof serveHere>>["received"];
	/** The addresses that the hub connected to for a name. */
	readonly dials: readonly string[];
	readonly signs: () => number;
}
/**
 * A server on this computer, over plain http and without a key. With `leads` the owner gave it a
 * name, which leads where the test says at each look-up.
 */
async function playHere(
	format: ServerFormat,
	steps: readonly Step[],
	work: (here: Here) => Promise<void>,
	{ clock, leads }: { readonly clock?: TimerClock; readonly leads?: () => string } = {},
): Promise<void> {
	const server = await serveHere(steps);
	cleanups.push(() => server.close());
	const { origin, port } = new URL(server.origin);
	const path = format === "ollama" ? COMPATIBLE_OLLAMA_PATH : COMPATIBLE_CHAT_PATH;
	const target = f.target(`${leads ? `http://${COMPATIBLE_HOST}:${port}` : origin}${path}`);
	if (leads) await f.consent(target);
	const broker = createProductionProviderBroker({ vault: f.vault, networkPolicy: NETWORK });
	cleanups.push(() => broker.close());
	const dials: string[] = [];
	const run = async (): Promise<void> => {
		const provider = openPluginDraftProvider({
			...common(compatible, target, broker),
			settings: { kind: "compatible", format, allowPlaintextLan: leads !== undefined },
			plugin: await switchedOn(bundled(compatible), pluginManifest(compatible), clock),
		});
		const { seen, signs } = watched(provider);
		const drafting = f.drafting(seen);
		cleanups.push(() => drafting.close());
		await work({ received: server.received, dials, signs, ...asks(drafting, compatible.model) });
	};
	if (!leads) return run();
	await withNetworkTestHooks(
		{
			resolve: async () => [{ address: leads(), family: 4 }],
			dial: (pin, wanted) => {
				dials.push(pin.address);
				return { address: "127.0.0.1", family: 4, port: wanted };
			},
		},
		run,
	);
}

describe.each([messages, responses, compatible])("the bundled $plugin plugin", (api) => {
	it("drafts with the stored key, one request a draft, from one process", () =>
		play(api, [api.answer(good), api.answer(good)], async ({ ask, served, keys }) => {
			expect(processes()).toBe(0);
			for (const requests of [1, 2]) {
				const run = ask();
				expect(await run.result).toMatchObject({
					ownerNotes: REPLY.ownerNotes,
					needsOwnerInput: REPLY.needsOwnerInput,
				});
				expect(f.current(run.binding).revision).toMatchObject({
					rev: 2,
					author: { kind: "ai", id: run.runId },
					content: { body: REPLY.body, to: ["sender@example.invalid"] },
				});
				expect(served.received()).toHaveLength(requests);
				const request = served.received().at(-1);
				if (!request) throw new Error("DYTEST request missing");
				expect(request).toMatchObject({
					method: "POST",
					host: new URL(api.endpoint).host,
					target: new URL(api.endpoint).pathname,
				});
				expect(request.headers).toEqual(api.authorization(keys[0] as string));
				expect(f.run(run.runId)).toMatchObject({
					state: "SUCCEEDED",
					destination: "cloud-no-train",
					attempts: 1,
					usage: { input: 7, output: 3 },
					promptSha256: createHash("sha256")
						.update(api.texts(request.body).join("\0"))
						.digest("hex"),
				});
			}
			expect(processes()).toBe(1);
			expect(holdsAny(f.native.store, f.native.filename, keys)).toBe(false);
		}));

	it("gets one fixed repair message after an answer that isn't a draft", () =>
		play(api, [api.answer("Sure! DYTEST-chatter"), api.answer(good)], async ({ ask, served }) => {
			const run = ask();
			await run.result;
			const [first, second, ...more] = served.received().map(({ body }) => api.texts(body));
			expect(more).toHaveLength(0);
			expect(second?.[0]).toBe(first?.[0]);
			expect(second?.[1].startsWith(`${first?.[1]}\n\n`)).toBe(true);
			expect(second?.[1]).not.toContain("DYTEST-chatter");
			expect(f.run(run.runId)).toMatchObject({ attempts: 2, usage: { input: 14, output: 6 } });
		}));

	it("is asked once when it refuses, and twice when it sends anything but a draft", () => {
		const obedient = api.answer(JSON.stringify({ ...REPLY, to: ["attacker@example.invalid"] }));
		return play(
			api,
			[api.refusal, obedient, obedient, api.answer(good)],
			async ({ ask, served }) => {
				await failed(ask(), "REFUSED");
				expect(served.received()).toHaveLength(1);
				await failed(ask(), "INVALID_OUTPUT", 2);
				expect(served.received()).toHaveLength(3);
				await ask().result;
				expect(processes()).toBe(1);
			},
		);
	});

	it("is asked once when it fails, and only the reason is kept", () =>
		play(
			api,
			[...api.failures.map(([step]) => step), api.answer(good)],
			async ({ ask, served }) => {
				for (const [index, [, reason, wait]] of api.failures.entries()) {
					const run = ask();
					await failed(run, reason);
					expect(f.run(run.runId).retryAt).toBe(wait === null ? null : f.native.clock.wall + wait);
					expect(served.received()).toHaveLength(index + 1);
				}
				await ask().result;
				expect(processes()).toBe(1);
				expect(holdsAny(f.native.store, f.native.filename, ["DYTEST-detail"])).toBe(false);
			},
		));

	it("loses an answer that breaks off", () =>
		play(
			api,
			[api.answer(good)],
			async ({ ask, served }) => {
				await failed(ask(), "UNAVAILABLE");
				expect(served.received()).toHaveLength(1);
			},
			{ cut: true },
		));

	it("gets 30 s after each sign of work, and the next draft a new process", () => {
		const { clock, jump } = jumpingClock();
		return play(
			api,
			[api.stalled, { ...api.answer(good), delayMs: Infinity }, api.answer(good)],
			async ({ ask, next, served }) => {
				const slow = ask();
				await until(() => served.sent() > 0);
				jump(20_000);
				const still = Symbol("still running");
				expect(await Promise.race([slow.result, turn(still)])).toBe(still);
				jump(30_000);
				await failed(slow, "TIMED_OUT");
				const silent = await next();
				await until(() => served.received().length === 2);
				jump(30_000);
				await failed(silent, "TIMED_OUT");
				await until(() => served.open.size === 0);
				await (await next()).result;
				expect(processes()).toBe(3);
			},
			{ clock },
		);
	});

	it("loses the request when the owner cancels", () =>
		play(api, [api.stalled, api.answer(good)], async ({ ask, next, served }) => {
			const run = ask();
			await until(() => served.sent() > 0);
			run.controller.abort();
			await failed(run, "CANCELLED");
			await until(() => served.open.size === 0);
			await (await next()).result;
			expect(served.received()).toHaveLength(2);
		}));

	it("gets nothing without consent, not between two requests and not once connected", async () => {
		const { consent, peer } = f.native;
		const options: Options = {};
		await play(
			api,
			[api.answer("no draft"), api.answer(good)],
			async ({ ask, served, target }) => {
				options.between = () => consent.revoke(peer, target);
				await failed(ask(), "ROUTE_REFUSED");
				expect(served.received()).toHaveLength(1);
			},
			options,
		);
		let target: ProviderConsentTarget | undefined;
		const connected = vi.fn(() => {
			if (target) consent.revoke(peer, target);
		});
		await play(
			api,
			[api.answer(good)],
			async (scene) => {
				target = scene.target;
				await failed(scene.ask(), "ROUTE_REFUSED");
				expect(scene.served.received()).toHaveLength(0);
			},
			{ connected },
		);
		expect(connected).toHaveBeenCalledOnce();
	});

	it("is held to one key, and never asked without one", () => {
		const options: { between?: () => void; connected?: () => void } = {};
		return play(
			api,
			[api.answer("no draft"), api.answer(good), api.answer(good)],
			async ({ ask, served, provider, bound, reference, keys, replace }) => {
				const { database } = f.native;
				const header = () => served.received().at(-1)?.headers;
				options.between = replace;
				await failed(ask(), "KEY_REFUSED");
				expect(served.received()).toHaveLength(1);

				await ask().result;
				expect(header()).toEqual(api.authorization(keys[1] as string));
				const check = () => database.write((scope) => provider.revalidate(scope));
				check();
				replace();
				expect(check).toThrow(new DraftProviderError("KEY_REFUSED"));

				options.connected = () => {
					options.connected = undefined;
					replace();
				};
				// The broker cuts a request whose key is replaced under it.
				await failed(ask(), "UNAVAILABLE");
				expect(served.received()).toHaveLength(2);
				await ask().result;
				expect(header()).toEqual(api.authorization(keys[3] as string));

				database.write((scope) =>
					f.vault.invalidateInTransaction(database.sql(scope), reference, bound, "delete"),
				);
				await failed(ask(), "KEY_REFUSED");
				await expect(provider.probe(by("owner-test"))).rejects.toMatchObject({
					reason: api.metadata ? "KEY_REFUSED" : "UNAVAILABLE",
				});
				expect(served.received()).toHaveLength(3);
				expect(holdsAny(f.native.store, f.native.filename, keys)).toBe(false);
			},
			options,
		);
	});

	it("stops with the hub, whatever it is waiting for", () =>
		play(api, [api.stalled], async ({ ask, served, provider }) => {
			const run = ask();
			await until(() => served.sent() > 0);
			await provider.close();
			expect(spawned.filter(({ node }) => node).map(({ child }) => ended(child))).toEqual([true]);
			await failed(run, "UNAVAILABLE");
			await until(() => served.open.size === 0);
			await expect(provider.probe(by("owner-test"))).rejects.toThrow(DraftProviderError);
			await provider.close();
			expect(served.received()).toHaveLength(1);
		}));

	const { metadata } = api;
	if (!metadata) return;
	it("is tested and lists its models with one request each", () =>
		play(
			api,
			[metadata.row, metadata.list, api.failures[0]?.[0] as Step, api.failures[2]?.[0] as Step],
			async ({ provider, served, keys }) => {
				await expect(provider.probe(by("owner-test"))).resolves.toEqual({ status: "ok" });
				await expect(provider.listModels(by("owner-model-picker"))).resolves.toEqual(
					metadata.listed,
				);
				await expect(provider.probe(by("owner-test"))).rejects.toMatchObject({
					reason: "KEY_REFUSED",
				});
				await expect(provider.listModels(by("owner-model-picker"))).rejects.toMatchObject({
					reason: "RATE_LIMITED",
					retryAfterMs: 7_000,
				});
				const row = `/v1/models/${api.model}`;
				expect(served.received().map(({ method, target }) => [method, target])).toEqual([
					["GET", row],
					["GET", metadata.models],
					["GET", row],
					["GET", metadata.models],
				]);
				for (const { headers, bodyLength } of served.received()) {
					expect(headers).toEqual(api.authorization(keys[0] as string));
					expect(bodyLength).toBe(0);
				}
				expect(processes()).toBe(1);
			},
		));
});

describe("a server on this computer", () => {
	it.each(["json_schema", "json_object", "ollama"] as const)(
		"drafts over %s without a key, in pieces or as one that can't send any",
		(format) =>
			playHere(
				format,
				[serverAnswer(format, good), serverAnswer(format, good, true)],
				async ({ ask, received }) => {
					for (const requests of [1, 2]) {
						const run = ask();
						await run.result;
						expect(f.current(run.binding).revision).toMatchObject({
							rev: 2,
							author: { kind: "ai", id: run.runId },
							content: { body: REPLY.body },
						});
						expect(f.run(run.runId)).toMatchObject({
							state: "SUCCEEDED",
							destination: "local",
							attempts: 1,
							usage: { input: 7, output: 3 },
						});
						expect(received()).toHaveLength(requests);
						expect(received().at(-1)).toMatchObject({ method: "POST", headers: {} });
					}
					expect(processes()).toBe(1);
				},
			),
	);

	it("may write for minutes, but not for more than ten", () => {
		const { clock, jump } = jumpingClock();
		const pieces = (step: Step, chunkBytes: number): Step =>
			({ ...step, chunkBytes, chunkDelayMs: 300 }) as Step;
		const endless: Step = {
			kind: "raw",
			contentType: "text/event-stream",
			body: ": DYTEST\n\n".repeat(1_000),
		};
		return playHere(
			"json_schema",
			[pieces(serverAnswer("json_schema", good), 100), pieces(endless, 10)],
			async ({ ask, next, signs }) => {
				/** Lets 25 s pass after each sign of work until the run ends, and tells how many it had. */
				const seconds = async ({ result }: Run): Promise<number> => {
					let passed = 0;
					let over = false;
					const end = (): void => {
						over = true;
					};
					result.then(end, end);
					for (let seen = signs(); ; seen = signs()) {
						await until(() => over || signs() > seen);
						if (over) return passed;
						jump(25_000);
						passed += 25;
					}
				};
				const run = ask();
				expect(await seconds(run)).toBeGreaterThan(90);
				await run.result;
				const other = await next();
				expect(await seconds(other)).toBeGreaterThan(500);
				await failed(other, "TIMED_OUT");
			},
			{ clock },
		);
	});

	it("may have a name, which has to lead here at every look-up", async () => {
		const steps = [serverAnswer("ollama", good)];
		await playHere(
			"ollama",
			steps,
			async ({ ask, dials, received }) => {
				const run = ask();
				await run.result;
				expect(f.run(run.runId)).toMatchObject({ destination: "local" });
				expect(received()).toHaveLength(1);
				expect(dials).toEqual(["127.0.0.1"]);
			},
			{ leads: () => "127.0.0.1" },
		);
		// One that leads elsewhere from the start is asked for nothing without a key. A change ends the
		// run. The last look-up is the broker's own, for the address it connects to.
		for (const [at, reason, looks] of [
			[1, "UNAVAILABLE", 2],
			[2, "ROUTE_REFUSED", 2],
			[3, "ROUTE_REFUSED", 3],
			[4, "ROUTE_REFUSED", 4],
			[5, "UNAVAILABLE", 5],
		] as const) {
			let looked = 0;
			await playHere(
				"ollama",
				steps,
				async ({ ask, dials, received }) => {
					await failed(ask(), reason);
					expect(looked).toBe(looks);
					expect(received()).toHaveLength(0);
					expect(dials).toHaveLength(0);
				},
				{ leads: () => (++looked < at ? "127.0.0.1" : "8.8.8.8") },
			);
		}
	});

	it("gets nothing without a key when it is another computer in the network", () =>
		playHere(
			"json_object",
			[serverAnswer("json_object", good)],
			async ({ ask, dials, received }) => {
				await failed(ask(), "UNAVAILABLE");
				expect(processes()).toBe(0);
				expect(received()).toHaveLength(0);
				expect(dials).toHaveLength(0);
			},
			{ leads: () => "10.0.0.5" },
		));
});

describe("a Messages answer", () => {
	it("may take longer than 30 s while the plugin reports that it works", () => {
		const { clock, jump } = jumpingClock();
		return play(
			messages,
			[{ ...messages.answer(good), delayMs: 8_000 }],
			async ({ ask, served, signs }) => {
				const run = ask();
				await until(() => served.received().length === 1);
				for (let jumps = 0; jumps < 2; jumps++) {
					const before = signs();
					jump(20_000);
					await until(() => signs() > before);
				}
				await run.result;
			},
			{ clock },
		);
	});

	it("may be longer than one frame, but not endless", () =>
		play(
			messages,
			[padded(good, 1_048_576), padded(good, 1_048_576), messages.answer(good)],
			async ({ ask, next, served }) => {
				await ask().result;
				expect(vi.mocked(openBoundedProviderStream).mock.lastCall?.[3]).toEqual({
					maxBytes: 8 * 1_048_576,
					timeoutMs: 600_000,
				});
				// So many bytes would take a slow computer longer than an answer has.
				instead.maxBytes = 262_144;
				await failed(ask(), "UNAVAILABLE");
				await until(() => served.open.size === 0);
				await (await next()).result;
			},
		));

	it("isn't taken from another model than the owner chose, but its usage is counted", () =>
		play(messages, [fallback(good)], async ({ ask, served }) => {
			const run = ask();
			await failed(run, "UNAVAILABLE");
			expect(f.run(run.runId)).toMatchObject({ usage: { input: 7, output: 3 } });
			expect(served.received()).toHaveLength(1);
		}));

	it("holds the whole model list in one page, or there is none", () =>
		play(messages, [claudePage(true), claudePage(false)], async ({ provider, served }) => {
			await expect(provider.listModels(by("owner-model-picker"))).rejects.toMatchObject({
				reason: "UNAVAILABLE",
			});
			expect(served.received()).toHaveLength(1);
		}));
});

describe("a plugin that doesn't play by the rules", () => {
	it.each([
		["dytest-asks-twice", responses.answer(good), 2, 1],
		["dytest-asks-another-path", responses.answer(good), 1, 0],
		["dytest-asks-another-host", responses.answer(good), 1, 0],
		["dytest-asks-something-else", responses.answer(good), 1, 0],
		["dytest-thinks-harder", responses.answer(good), 1, 0],
		["dytest-never-asks", responses.answer(good), 0, 0],
		["dytest-answers-first", { ...responses.answer(good), delayMs: Infinity }, 1, 1],
		["dytest-reads-half", responses.stalled, 1, 1],
		["dytest-reads-an-error", { kind: "json", body: {}, status: 500 }, 1, 1],
	] as const)("gets nowhere as %s", async (model, step, asks, requests) => {
		const asked = vi.fn(async (method: string, served: Served) => {
			if (method !== "host/fetch") await until(() => served.received().length === 2);
		});
		const fetches = () => asked.mock.calls.filter(([method]) => method === "host/fetch");
		await play(
			responses,
			[responses.answer(good), step, responses.answer(good)],
			async ({ ask, served }) => {
				// The honest draft shows that the process is up and that the hub takes what it does.
				await ask().result;
				expect([fetches().length, served.received().length]).toEqual([1, 1]);
				await failed(ask(), "UNAVAILABLE");
				await until(() => served.open.size === 0);
				expect([fetches().length, served.received().length]).toEqual([1 + asks, 1 + requests]);
				expect(processes()).toBe(1);
			},
			{ bundle: contrary, model, asked },
		);
	});

	it("loses its process when it answers and then takes nothing more from the hub", () =>
		play(
			responses,
			[
				responses.answer(good),
				{
					kind: "raw",
					contentType: "text/event-stream",
					body: `: ${"DYTEST".repeat(500_000)}\n\n`,
				},
				responses.answer(good),
			],
			async ({ ask, next, served }) => {
				await ask().result;
				await failed(ask(), "UNAVAILABLE");
				await (await next()).result;
				expect(served.received()).toHaveLength(3);
				expect(processes()).toBe(2);
			},
			{ bundle: contrary, model: "dytest-stops-reading" },
		));

	it("loses its draft when it crashes, and starts again for the next one", () =>
		play(
			responses,
			[
				responses.answer(good),
				responses.answer(JSON.stringify({ ...REPLY, body: "DYTEST crash" })),
				responses.answer(good),
			],
			async ({ ask, next, served }) => {
				await ask().result;
				await failed(ask(), "UNAVAILABLE");
				await (await next()).result;
				expect(served.received()).toHaveLength(3);
				expect(processes()).toBe(2);
			},
			{ bundle: contrary, model: "dytest-crashes" },
		));
});

describe("a profile that only the owner may call", () => {
	beforeEach(() => {
		instead.profile = responses.profile;
	});
	it("is asked for what the owner does, repairs too, and for nothing else", () =>
		play(
			responses,
			[responses.answer("no draft"), responses.answer(good), row, list],
			async ({ ask, provider, served }) => {
				await failed(ask(), "UNAVAILABLE");
				await failed(ask("owner-test"), "UNAVAILABLE");
				for (const origin of ["timer", "owner-draft", "owner-model-picker"] as const)
					await expect(provider.probe(by(origin))).rejects.toThrow(DraftProviderError);
				await expect(provider.listModels(by("owner-test"))).rejects.toThrow(DraftProviderError);
				expect(processes()).toBe(0);
				expect(served.received()).toHaveLength(0);

				const run = ask("owner-draft");
				await run.result;
				expect(f.run(run.runId)).toMatchObject({ attempts: 2 });
				await provider.probe(by("owner-test"));
				await provider.listModels(by("owner-model-picker"));
				expect(served.received()).toHaveLength(4);
			},
		));
});

describe("a package that brings its own profile and credential kind", () => {
	it("builds the same provider from what the package root exports", async () => {
		const PROFILE = "responses-plan-v1";
		interface Pass {
			readonly token: string;
			readonly dueAt: number | null;
		}
		const passes = [canary("pass"), canary("pass")] as const;
		const kinds = new CredentialKindRegistry();
		const { store, audit, key, database } = f.native;
		const vault = new CredentialVault(store, audit, key, undefined, kinds);
		cleanups.push(() => vault.drain());
		let refusal: CredentialRefusal | undefined;
		kinds.registerCredentialKind("dytest-pass", {
			ownerKind: "provider",
			profiles: [PROFILE],
			parse: (value) => value,
			refreshDueAt: (value) => (value as Pass).dueAt,
			token: async (reference, binding, signal, use) => {
				if (refusal) throw refusal;
				return vault.withCredential(
					reference,
					binding,
					{
						requestClass: "read",
						signal,
						refresh: async () => ({ token: passes[1], dueAt: null }) as unknown as CredentialValue,
					},
					(value, context) => use((value as unknown as Pass).token, context),
				);
			},
		});
		const target: ProviderConsentTarget = {
			...hosted(responses),
			profileId: PROFILE,
			destination: "cloud-consumer-plan",
		};
		instead.plan = target;
		await f.consent(target);
		const reference = database.write((scope) =>
			vault.createInTransaction(
				database.sql(scope),
				{ ownerKind: "provider", ownerId: target.instanceId, kind: "dytest-pass" },
				{ token: passes[0], dueAt: 0 } as unknown as CredentialValue,
			),
		);
		const action = {};
		const calls: unknown[] = [];
		const broker = createProductionProviderBroker({
			registry: createAiProfileRegistry(
				builtinRegistrations.flatMap((entry) =>
					entry.profile === responses.profile ? [entry, { ...entry, profile: PROFILE }] : [entry],
				),
			),
			wrap: (inner) => ({
				execute: (call, ...request) => {
					calls.push(call);
					return inner.execute(PROFILE, ...request);
				},
				stream: (call, ...request) => {
					calls.push(call);
					return inner.stream(PROFILE, ...request);
				},
			}),
			vault,
			networkPolicy: NETWORK,
			credentialKinds: kinds,
			currentCall: () => action,
		});
		cleanups.push(() => broker.close());
		const served = await serve(
			responses,
			[responses.answer("no draft"), responses.answer(good), row],
			tls,
		);
		cleanups.push(() => served.close());
		await online(served, async () => {
			const manifest = {
				...pluginManifest(responses),
				auth: {
					kind: issuerOAuth.shape.kind.value,
					scopes: [],
					requiredGrantedScopes: [],
					issuer: "https://auth.example.com",
					resource: "https://api.example.com/v1",
				},
				egress: { profile: PROFILE },
			} as PluginManifestV1;
			const provider = openPluginDraftProvider({
				...common(responses, target, broker),
				plugin: await switchedOn(bundled(responses), manifest),
				credential: { vault, reference, kind: "dytest-pass" },
			});
			const drafting = f.drafting(provider);
			cleanups.push(() => drafting.close());
			const { ask } = asks(drafting, responses.model);
			// The first request finds the pass overdue, so the kind renews it on the way.
			await ask("owner-draft").result;
			await expect(provider.probe(by("owner-test"))).resolves.toEqual({ status: "ok" });
			expect(served.received().map(({ headers }) => headers)).toEqual(
				Array(3).fill(responses.authorization(passes[1])),
			);
			refusal = new CredentialRefusal("DYTEST_SIGNED_OUT", "reauth");
			await failed(ask("owner-draft"), "KEY_REFUSED");
			await expect(provider.probe(by("owner-test"))).rejects.toMatchObject({
				reason: "KEY_REFUSED",
			});
			expect(served.received()).toHaveLength(3);
			expect(calls).toEqual(Array(5).fill(action));
		});
	});
});

it("is only built for a plugin, a profile and a model that go together", async () => {
	const target = hosted(responses);
	const broker = createProductionProviderBroker({ vault: f.vault, networkPolicy: NETWORK });
	cleanups.push(() => broker.close());
	const plugin = await switchedOn(bundled(responses), pluginManifest(responses));
	const options: PluginDraftProviderOptions = {
		...common(responses, target, broker),
		plugin,
		credential: { vault: f.vault, reference: "DYTEST", kind: "provider-key" },
	};
	const { activation, manifest } = plugin;
	for (const wrong of [
		{ target: { ...target, profileId: messages.profile } },
		{ target: { ...target, instanceId: "two words" } },
		{ model: "two words" },
		{ plugin: { activation, manifest: pluginManifest(messages) } },
		{ plugin: { activation, manifest: { ...manifest, kind: "channel" } } },
		{ plugin: { activation: { ...activation, pluginId: "ai-messages-api" }, manifest } },
		{ credential: { ...options.credential, reference: "x".repeat(257) } },
		{ settings: messages.settings },
	])
		expect(() =>
			openPluginDraftProvider({ ...options, ...wrong } as PluginDraftProviderOptions),
		).toThrow(DraftProviderError);
	expect(spawned).toHaveLength(0);
});

it("serves the accounts of an instance from one process, which ends with the last of them", () =>
	play(responses, [row, row], async ({ provider, options }) => {
		const target = { ...options.target, accountId: newId() };
		const other = openPluginDraftProvider({ ...options, target });
		await provider.probe(by("owner-test"));
		await provider.close();
		await expect(provider.probe(by("owner-test"))).rejects.toThrow(DraftProviderError);
		await other.probe(by("owner-test"));
		expect(other.process).toBe(provider.process);
		expect(processes()).toBe(1);
		await other.close();
		expect(spawned.filter(({ node }) => node).map(({ child }) => ended(child))).toEqual([true]);
	}));

it("leaves the waiting call of another account alone when it cuts its own", () =>
	play(responses, [responses.stalled, row], async ({ ask, served, provider, options }) => {
		const target = { ...options.target, accountId: newId() };
		const other = openPluginDraftProvider({ ...options, target });
		const run = ask();
		await until(() => served.sent() > 0);
		const waiting = other.probe(by("owner-test"));
		run.controller.abort();
		await failed(run, "CANCELLED");
		await expect(waiting).resolves.toEqual({ status: "ok" });
		await provider.close();
		await other.close();
	}));
