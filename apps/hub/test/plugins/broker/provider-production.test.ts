import {
	type AiProfileRegistry,
	builtinRegistrations,
	CredentialKindRegistry,
	CredentialRefusal,
	type CredentialValue,
	createAiProfileRegistry,
	createProductionProviderBroker,
	type GuardedProviderBroker,
	type ProductionProviderBrokerOptions,
	type ProviderHttpBroker,
	ProviderHttpError,
} from "@draftyak/hub";
import type { AiProfile } from "@draftyak/protocol/manifest/ai-http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	canary,
	cleanupFixtures,
	example,
	provider,
	vaultFixture,
} from "../../credentials/helpers.ts";
import { requireLoopbackNetworkGuard } from "../../helpers/loopback-network.ts";
import {
	complete,
	type Entry,
	entries,
	modelList,
	type ProviderAnswer,
	type ProviderCall,
	type ProviderPeer,
	providerPeer,
	responsesDraft,
} from "./provider-fixture.ts";

const GUARDED_PROFILE = "responses-plan-v1";
let peer: ProviderPeer;
const brokers: ProviderHttpBroker[] = [];
beforeAll(async () => {
	requireLoopbackNetworkGuard().assertActive();
	peer = await providerPeer();
});
afterAll(() => peer.close());
beforeEach(() => peer.reset());
afterEach(() => {
	for (const broker of brokers.splice(0)) broker.close();
	cleanupFixtures();
});

const networkPolicy = { deniedAddresses: [], deniedPorts: [] };
/** The built-in registrations, and the Responses verifiers once more for responses-plan-v1. */
const guardedRegistry = (): AiProfileRegistry =>
	createAiProfileRegistry(
		builtinRegistrations.flatMap((entry) =>
			entry.profile === "responses-api-v1"
				? [entry, { ...entry, profile: GUARDED_PROFILE }]
				: [entry],
		),
	);
interface Guarded {
	readonly entry: Entry;
	readonly call: object | undefined;
	readonly request: readonly unknown[];
}
/** A wrapper that records what it's handed and lets it through. */
function recorder() {
	const wrapped: ProviderHttpBroker[] = [],
		seen: Guarded[] = [];
	const wrap = (inner: ProviderHttpBroker): GuardedProviderBroker => {
		wrapped.push(inner);
		return {
			execute(call, ...request) {
				seen.push({ entry: "execute", call, request });
				return inner.execute(GUARDED_PROFILE, ...request);
			},
			stream(call, ...request) {
				seen.push({ entry: "stream", call, request });
				return inner.stream(GUARDED_PROFILE, ...request);
			},
		};
	};
	return { wrap, wrapped, seen };
}
/** A vault with a provider key, a credential of a kind that lists responses-plan-v1, and a broker. */
async function fixture(options: Partial<ProductionProviderBrokerOptions> = {}) {
	const kinds = new CredentialKindRegistry(),
		bearer = canary(),
		key = canary(),
		owners = { kind: example(), key: provider() },
		state: { refusal?: CredentialRefusal } = {};
	const { vault, create } = await vaultFixture({ credentialKinds: kinds });
	kinds.registerCredentialKind("example-kind", {
		ownerKind: "provider",
		profiles: [GUARDED_PROFILE],
		parse: (value) => value,
		refreshDueAt: () => null,
		token: async (reference, binding, signal, use) => {
			if (state.refusal) throw state.refusal;
			return vault.withCredential(
				reference,
				binding,
				{ requestClass: "read", signal },
				(value, context) => use((value as unknown as { bearer: string }).bearer, context),
			);
		},
	});
	const references = {
		kind: create(owners.kind, { bearer } as unknown as CredentialValue),
		key: create(owners.key, { kind: "provider-key", key }),
	};
	const broker = createProductionProviderBroker({
		vault,
		networkPolicy,
		credentialKinds: kinds,
		...options,
	});
	brokers.push(broker);
	const send = (
		entry: Entry,
		call: ProviderCall,
		signal?: AbortSignal,
		fence?: () => undefined,
	): Promise<ProviderAnswer> => {
		const owner = call.profile === GUARDED_PROFILE ? "kind" : "key";
		return peer.reach(() =>
			complete(entry, broker, call, references[owner], owners[owner], signal, fence),
		);
	};
	return { bearer, key, broker, references, owners, state, send };
}
const authorizations = (): (string | undefined)[] =>
	peer.requests.map(({ headers }) => headers.authorization);

describe("the production provider broker", () => {
	it("takes a registry and its wrapper together or neither", () => {
		const { wrap, wrapped } = recorder(),
			registry = guardedRegistry();
		for (const half of [{ registry }, { wrap }, { registry, wrap: null }, { registry: null, wrap }])
			expect(() =>
				createProductionProviderBroker({
					networkPolicy,
					...(half as Partial<ProductionProviderBrokerOptions>),
				}),
			).toThrow(TypeError);
		expect(wrapped).toEqual([]);
	});

	it("needs a guarded broker from the wrapper", () => {
		for (const returned of [undefined, {}, { execute: () => undefined }, Promise.resolve()])
			expect(() =>
				createProductionProviderBroker({
					networkPolicy,
					registry: guardedRegistry(),
					wrap: () => returned as unknown as GuardedProviderBroker,
				}),
			).toThrow(TypeError);
	});

	it.each(entries)(
		"hands every responses-plan-v1 request from %s to the wrapper with the call in progress",
		async (entry) => {
			const guard = recorder(),
				calls = [{}, undefined];
			let current: object | undefined;
			const f = await fixture({
				registry: guardedRegistry(),
				wrap: guard.wrap,
				currentCall: () => current,
			});
			const signal = new AbortController().signal,
				fence = (): undefined => undefined;
			for (current of calls)
				for (const call of [responsesDraft(GUARDED_PROFILE), modelList(GUARDED_PROFILE)]) {
					await expect(f.send(entry, call, signal, fence)).resolves.toMatchObject({
						answer: { status: 200 },
					});
					const seen = guard.seen.at(-1),
						sink = entry === "stream" ? [expect.any(Function)] : [];
					expect(seen?.entry).toBe(entry);
					expect(seen?.call).toBe(current);
					expect(seen?.request).toEqual([
						call.candidate,
						call.binding,
						f.references.kind,
						f.owners.kind,
						signal,
						...sink,
						fence,
					]);
				}
			expect(guard.seen).toHaveLength(4);
			expect(guard.wrapped).toHaveLength(1);
			expect(authorizations()).toEqual(Array(4).fill(`Bearer ${f.bearer}`));
		},
	);

	it("sends other profiles straight to the inner broker", async () => {
		const guard = recorder();
		const f = await fixture({
			registry: guardedRegistry(),
			wrap: guard.wrap,
			currentCall: () => {
				throw new Error("DYTEST-unused");
			},
		});
		for (const entry of entries)
			for (const call of [responsesDraft(), modelList()]) await f.send(entry, call);
		expect(authorizations()).toEqual(Array(4).fill(`Bearer ${f.key}`));
		expect(guard.seen).toEqual([]);
	});

	it("answers a credential kind's refusal through the wrapper", async () => {
		const f = await fixture({ registry: guardedRegistry(), wrap: recorder().wrap });
		f.state.refusal = new CredentialRefusal("EXAMPLE_EXPIRED", "reauth");
		for (const entry of entries)
			await expect(f.send(entry, responsesDraft(GUARDED_PROFILE))).resolves.toMatchObject({
				answer: {
					status: 401,
					headers: [
						["content-type", "application/json"],
						["x-should-retry", "false"],
					],
				},
				chunks: [],
			});
		expect(peer.dials).toBe(0);
	});

	it.each<[string, (fail: () => never) => Partial<ProductionProviderBrokerOptions>]>([
		["the guard", (fail) => ({ wrap: () => ({ execute: fail, stream: fail }) })],
		["currentCall", (fail) => ({ wrap: recorder().wrap, currentCall: fail })],
	])("rejects a request from either entry when %s throws", async (_name, options) => {
		const failure = new Error("DYTEST-refused"),
			fail = (): never => {
				throw failure;
			};
		const f = await fixture({ registry: guardedRegistry(), ...options(fail) });
		const { profile, candidate, binding } = responsesDraft(GUARDED_PROFILE),
			{ signal } = new AbortController(),
			request = [profile, candidate, binding, f.references.kind, f.owners.kind, signal] as const,
			stream = () => peer.reach(() => f.broker.stream(...request, async () => undefined));
		await expect(peer.reach(() => f.broker.execute(...request))).rejects.toBe(failure);
		const { response, completion, start, cancel } = stream();
		start();
		cancel();
		await expect(response).rejects.toBe(failure);
		await expect(completion).rejects.toBe(failure);
		expect(peer.lookups).toBe(0);
		// A caller that awaits neither promise leaves no unhandled rejection.
		const unhandled = vi.fn();
		process.on("unhandledRejection", unhandled);
		stream();
		await new Promise((resolve) => setImmediate(resolve));
		process.off("unhandledRejection", unhandled);
		expect(unhandled).not.toHaveBeenCalled();
	});

	it("gives the wrapper no call until something names one", async () => {
		const guard = recorder();
		const f = await fixture({ registry: guardedRegistry(), wrap: guard.wrap });
		await f.send("execute", modelList(GUARDED_PROFILE));
		expect(guard.seen.map(({ call }) => call)).toEqual([undefined]);
	});

	it("refuses responses-plan-v1 without a registry and wrapper", async () => {
		const f = await fixture();
		for (const entry of entries) {
			for (const call of [responsesDraft(GUARDED_PROFILE), modelList(GUARDED_PROFILE)])
				await expect(f.send(entry, call)).rejects.toThrow(ProviderHttpError);
			await f.send(entry, modelList());
		}
		expect(authorizations()).toEqual(Array(2).fill(`Bearer ${f.key}`));
	});

	it("closes the inner broker", async () => {
		const f = await fixture({ registry: guardedRegistry(), wrap: recorder().wrap });
		f.broker.close();
		for (const profile of [GUARDED_PROFILE, "responses-api-v1"] satisfies AiProfile[])
			await expect(f.send("execute", modelList(profile))).rejects.toThrow(ProviderHttpError);
		expect(peer.lookups).toBe(0);
	});
});
