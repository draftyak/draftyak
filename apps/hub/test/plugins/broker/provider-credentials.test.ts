import { getEventListeners } from "node:events";
import {
	type AiProfileRegistry,
	type CredentialBinding,
	CredentialKindRegistry,
	type CredentialRecovery,
	CredentialRefusal,
	type CredentialUse,
	type CredentialValue,
	createBuiltinAiProfileRegistry,
	createProviderHttpBroker,
	ProviderHttpError,
	type ProviderNativeCurrentnessFence,
	type RegisteredCredentialBinding,
} from "@draftyak/hub";
import { HOST_REQUEST_TIMEOUT_MS } from "@draftyak/protocol/host-channel";
import type { AiProfile } from "@draftyak/protocol/manifest/ai-http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAiProfileRegistry } from "../../../src/plugins/broker/ai/index.ts";
import { builtinRegistrations } from "../../../src/plugins/broker/ai/verifiers.ts";
import {
	canary,
	cleanupFixtures,
	deferred,
	example,
	provider,
	slack,
	slackValue,
	vaultFixture,
} from "../../credentials/helpers.ts";
import { requireLoopbackNetworkGuard } from "../../helpers/loopback-network.ts";
import {
	compatibleDraft,
	complete,
	type Entry,
	entries,
	messagesMetadata,
	modelList,
	type ProviderAnswer,
	type ProviderCall,
	type ProviderPeer,
	providerPeer,
	responsesDraft,
} from "./provider-fixture.ts";

let peer: ProviderPeer;
const brokers: { close(): void }[] = [];
beforeAll(async () => {
	requireLoopbackNetworkGuard().assertActive();
	peer = await providerPeer();
});
afterAll(() => peer.close());
beforeEach(() => peer.reset());
afterEach(() => {
	vi.restoreAllMocks();
	for (const broker of brokers.splice(0)) broker.close();
	cleanupFixtures();
});

type Use = (bearer: string, context: CredentialUse) => Promise<unknown>;
/** How the kind under test hands its token over. */
type Hand = (use: Use, signal: AbortSignal) => Promise<unknown>;
interface Bound {
	readonly reference: string;
	readonly credential: CredentialBinding;
}
interface Options extends Partial<Bound> {
	readonly signal?: AbortSignal;
	readonly fence?: ProviderNativeCurrentnessFence;
}
const networkPolicy = { deniedAddresses: [], deniedPorts: [], allowLocal: true };
const stored = (bearer: string): CredentialValue => ({ bearer }) as unknown as CredentialValue;
const refusal = (recovery: CredentialRecovery = "never"): CredentialRefusal =>
	new CredentialRefusal("EXAMPLE_DENIED", recovery);
/** Registrations that verify nothing, for the checks the broker makes itself. */
const permissive = (): AiProfileRegistry =>
	createAiProfileRegistry(
		builtinRegistrations.map(({ profile }) => ({ profile, verify() {}, verifyMetadata() {} })),
	);
/** What the Messages API answers for one model, and for a page that holds only it. */
const model = (id: string) => ({
	id,
	display_name: "DYTEST Model",
	lifecycle: "active",
	max_input_tokens: null,
});
const page = (id: string, more = false): string =>
	JSON.stringify({ data: [model(id)], has_more: more, last_id: id });

/** A broker and vault sharing one registry, where example-kind lists the given profiles. */
async function fixture(
	profiles: readonly AiProfile[] = ["responses-api-v1"],
	registry: AiProfileRegistry = createBuiltinAiProfileRegistry(),
) {
	const kinds = new CredentialKindRegistry(),
		asked: { reference: string; binding: CredentialBinding; signal: AbortSignal }[] = [],
		bearer = canary(),
		credential = example();
	const { vault, store, create } = await vaultFixture({ credentialKinds: kinds });
	const register = (kind: string, listed: readonly AiProfile[]): void =>
		kinds.registerCredentialKind(kind, {
			ownerKind: "provider",
			profiles: listed,
			parse: (value) => value,
			refreshDueAt: () => null,
			token: <T>(
				reference: string,
				binding: RegisteredCredentialBinding,
				signal: AbortSignal,
				use: (bearer: string, context: CredentialUse) => Promise<T>,
			) => {
				asked.push({ reference, binding, signal });
				return f.hand(use, signal) as Promise<T>;
			},
		});
	register("example-kind", profiles);
	const reference = create(credential, stored(bearer));
	const broker = createProviderHttpBroker({
		registry,
		vault,
		networkPolicy,
		credentialKinds: kinds,
	});
	brokers.push(broker);
	/** The usual way: under the vault's own lease, which a revoke ends. */
	const lease: Hand = (use, signal) =>
		vault.withCredential(
			reference,
			credential,
			{ requestClass: "read", signal },
			(value, context) => use((value as unknown as { bearer: string }).bearer, context),
		);
	const f = {
		asked,
		bearer,
		broker,
		reference,
		register,
		lease,
		hand: lease,
		add: (owner: CredentialBinding, value: CredentialValue): Bound => ({
			reference: create(owner, value),
			credential: owner,
		}),
		credential,
		/** What the vault's lease would say now, under a signal of the test's own. */
		context: (signal: AbortSignal): CredentialUse => ({
			...vault.describe(reference, credential),
			signal,
		}),
		replace: (): void =>
			store.write((tx) => vault.replaceInTransaction(tx, reference, credential, stored(bearer))),
		revoke: (): void =>
			store.write((tx) => vault.invalidateInTransaction(tx, reference, credential, "revoke")),
		send: (entry: Entry, call = modelList(), options: Options = {}): Promise<ProviderAnswer> =>
			peer.reach(() =>
				complete(
					entry,
					broker,
					call,
					options.reference ?? reference,
					options.credential ?? credential,
					options.signal,
					options.fence,
				),
			),
		/** The refusal of a request from each entry of the broker. */
		async refuses(call?: ProviderCall, options?: Options): Promise<void> {
			for (const entry of entries)
				await expect(f.send(entry, call, options)).rejects.toThrow(ProviderHttpError);
		},
	};
	return f;
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

describe("a provider request bound to a registered credential kind", () => {
	it.each(entries)("goes out from %s with the token its kind hands over", async (entry) => {
		const f = await fixture();
		peer.reply = (response) => {
			response.setHeader("content-type", "text/event-stream");
			response.setHeader("x-should-retry", "true");
			response.end("DYTEST-answer");
		};
		for (const call of [modelList(), responsesDraft()]) {
			const result = await f.send(entry, call);
			expect(result.answer).toMatchObject({
				status: 200,
				headers: [["content-type", "text/event-stream"]],
			});
			expect(JSON.stringify(result)).not.toContain(f.bearer);
		}
		expect(peer.requests.map(({ line }) => line)).toEqual(["GET /v1/models", "POST /v1/responses"]);
		for (const { headers } of peer.requests) {
			expect(headers.authorization).toBe(`Bearer ${f.bearer}`);
			expect(headers).not.toHaveProperty("x-api-key");
		}
		const asked = {
			reference: f.reference,
			binding: f.credential,
			signal: expect.any(AbortSignal),
		};
		expect(f.asked).toEqual([asked, asked]);
	});

	it.each(
		entries.flatMap((entry) => [
			{ entry, operation: "ai_models_list", path: "/v1/models?limit=100" } as const,
			{ entry, operation: "ai_probe", path: "/v1/models/model-2026-01" } as const,
		]),
	)(
		"answers $operation of a Messages profile its kind lists, from $entry",
		async ({ entry, operation, path }) => {
			const f = await fixture(["messages-api-v1"]),
				{ signal } = new AbortController(),
				request = messagesMetadata(operation, signal);
			peer.reply = (response) =>
				response.end(
					operation === "ai_probe" ? JSON.stringify(model("DYTEST-alias")) : page("DYTEST-only"),
				);
			const result = await f.send(entry, request(path), { signal });
			expect(result.answer.status).toBe(200);
			expect(JSON.stringify(result)).not.toContain(f.bearer);
			expect(peer.requests).toEqual([
				{ line: `GET ${path}`, headers: expect.objectContaining({ "x-api-key": f.bearer }) },
			]);
			expect(peer.requests[0]?.headers).not.toHaveProperty("authorization");
			expect(f.asked).toHaveLength(1);
			await expect(f.send(entry, request(path), { signal })).rejects.toThrow(ProviderHttpError);
			expect(peer.dials).toBe(1);
		},
	);

	it.each(entries)(
		"gets every page of a model list from %s with the credential the first one used",
		async (entry) => {
			const f = await fixture(["messages-api-v1"]);
			for (const replaced of [false, true]) {
				const { signal } = new AbortController(),
					request = messagesMetadata("ai_models_list", signal);
				peer.requests.length = 0;
				peer.reply = (response) => response.end(page("DYTEST-first", true));
				await f.send(entry, request("/v1/models?limit=100"), { signal });
				if (replaced) f.replace();
				peer.reply = (response) => response.end(page("DYTEST-last"));
				const next = f.send(entry, request("/v1/models?limit=100&after_id=DYTEST-first"), {
					signal,
				});
				if (replaced) await expect(next).rejects.toThrow(ProviderHttpError);
				else await expect(next).resolves.toMatchObject({ answer: { status: 200 } });
				expect(peer.requests).toHaveLength(replaced ? 1 : 2);
			}
		},
	);

	it("leaves a profile to provider keys until a kind lists it", async () => {
		const f = await fixture(),
			key = canary(),
			keyed = f.add(provider(), { kind: "provider-key", key });
		await f.send("execute", compatibleDraft(), keyed);
		expect(peer.requests.map(({ headers }) => headers.authorization)).toEqual([`Bearer ${key}`]);
		f.register("later-kind", ["chat-completions-v1"]);
		await f.refuses(compatibleDraft(), keyed);
		expect(f.asked).toEqual([]);
		expect(peer.lookups).toBe(1);
	});

	it.each<[string, (f: Fixture) => Bound]>([
		["a provider key", (f) => f.add(provider(), { kind: "provider-key", key: canary() })],
		[
			"a kind of another profile",
			(f) => {
				f.register("other-kind", ["chat-completions-v1"]);
				return f.add(example(undefined, "other-kind"), stored(canary()));
			},
		],
		["an account's token", (f) => f.add(slack(), slackValue())],
		["a malformed owner", (f) => ({ reference: f.reference, credential: example("DYTEST-owner") })],
	])("is refused before any lookup when it brings %s instead", async (_name, bound) => {
		const f = await fixture();
		await f.refuses(modelList(), bound(f));
		expect(f.asked).toEqual([]);
		expect(peer.lookups).toBe(0);
	});

	it("is refused before any lookup under a profile its kind doesn't list", async () => {
		const f = await fixture();
		await f.refuses(compatibleDraft());
		expect(f.asked).toEqual([]);
		expect(peer.lookups).toBe(0);
	});

	it("can't leave its credential out, even for a model on this computer", async () => {
		const f = await fixture(["chat-completions-v1"]);
		const local = compatibleDraft("http://127.0.0.1:8080", {
			authentication: "none",
			expectedDestination: "local",
		});
		for (const entry of entries)
			await expect(
				peer.reach(() => complete(entry, f.broker, local, undefined, undefined)),
			).rejects.toThrow(ProviderHttpError);
		expect(peer.lookups).toBe(0);
	});

	it("needs a real credential kind registry", () => {
		for (const credentialKinds of [null, {}, new Proxy(new CredentialKindRegistry(), {})])
			expect(() =>
				createProviderHttpBroker({
					registry: createBuiltinAiProfileRegistry(),
					networkPolicy,
					credentialKinds: credentialKinds as CredentialKindRegistry,
				}),
			).toThrow(ProviderHttpError);
	});
});

describe("a credential kind's refusal", () => {
	it.each(
		entries.flatMap((entry) =>
			(
				[
					["reauth", 401],
					["never", 403],
					["backoff", 503],
				] as const
			).map(([recovery, status]) => ({ entry, recovery, status })),
		),
	)("answers $entry inline with $status for $recovery", async ({ entry, recovery, status }) => {
		const f = await fixture();
		f.hand = async () => {
			throw refusal(recovery);
		};
		const { answer, chunks } = await f.send(entry);
		expect(answer).toStrictEqual({
			status,
			headers: [
				["content-type", "application/json"],
				["x-should-retry", "false"],
			],
			body: {
				base64: Buffer.from('{"error":{"type":"broker_refused","code":"EXAMPLE_DENIED"}}').toString(
					"base64url",
				),
			},
		});
		expect(chunks).toEqual([]);
		expect(peer.dials).toBe(0);
	});

	it.each<[string, (f: Fixture) => Hand]>([
		[
			"thrown after the answer",
			(f) => async (use, signal) => {
				await f.lease(use, signal);
				throw refusal();
			},
		],
		[
			"thrown while the request runs",
			(f) => async (use, signal) => {
				const running = deferred<void>();
				peer.reply = () => running.resolve();
				void use(f.bearer, f.context(signal));
				await running.promise;
				throw refusal();
			},
		],
		[
			"thrown after its token was turned down",
			(f) => async (use, signal) => {
				await use(f.bearer, { ...f.context(signal), generation: 2 }).catch(() => undefined);
				throw refusal();
			},
		],
		[
			"only an error with the same fields",
			() => async () => {
				throw Object.assign(new Error("Credential refused"), {
					code: "EXAMPLE_DENIED",
					recovery: "never",
					status: 403,
				});
			},
		],
		[
			"only an object with its prototype",
			() => async () => {
				throw Object.create(CredentialRefusal.prototype);
			},
		],
	])("gives no answer when it is %s", async (_name, hand) => {
		const f = await fixture();
		f.hand = hand(f);
		await f.refuses();
	});

	it.each(entries.flatMap((entry) => [0, 1, 2, 3].map((microtasks) => ({ entry, microtasks }))))(
		"answers $entry, and nothing begins, when the token follows it by $microtasks microtasks",
		async ({ entry, microtasks }) => {
			const f = await fixture(),
				late = deferred<unknown>();
			f.hand = (use, signal) => {
				const refused = Promise.reject(refusal()),
					context = f.context(signal);
				void (async () => {
					for (let passed = 0; passed < microtasks; passed++) await undefined;
					await use(f.bearer, context);
				})().then(late.resolve, late.resolve);
				return refused;
			};
			const { answer } = await f.send(entry);
			expect(answer.status).toBe(403);
			expect(await late.promise).toBeInstanceOf(ProviderHttpError);
			expect(peer.dials).toBe(0);
		},
	);

	it("answers even when it climbs out of many calls after the token was handed over", async () => {
		const f = await fixture(),
			climb = async (calls: number): Promise<never> => {
				if (calls === 0) throw refusal();
				return await climb(calls - 1);
			};
		let handed: Promise<unknown> | undefined;
		f.hand = (use, signal) => {
			handed = use(f.bearer, f.context(signal));
			return climb(20);
		};
		const { answer } = await f.send("execute");
		expect(answer.status).toBe(403);
		await expect(handed).rejects.toThrow(ProviderHttpError);
		expect(peer.dials).toBe(0);
	});

	it.each(entries)("gives %s no answer once the request was given up", async (entry) => {
		const f = await fixture(),
			caller = new AbortController();
		let held = true;
		const fence = (): undefined => {
			if (!held) throw new Error("DYTEST-denied");
			return undefined;
		};
		f.hand = async () => {
			held = false;
			throw refusal();
		};
		await expect(f.send(entry, undefined, { fence })).rejects.toThrow(ProviderHttpError);
		f.hand = async () => {
			caller.abort();
			throw refusal();
		};
		await expect(f.send(entry, undefined, { signal: caller.signal })).rejects.toThrow(
			ProviderHttpError,
		);
		expect(f.asked).toHaveLength(2);
	});

	it("ends the model-list call it was asked for", async () => {
		const f = await fixture(["messages-api-v1"]),
			{ signal } = new AbortController(),
			request = messagesMetadata("ai_models_list", signal);
		f.hand = async () => {
			throw refusal();
		};
		expect(getEventListeners(signal, "abort")).toHaveLength(1);
		const { answer } = await f.send("execute", request("/v1/models?limit=100"), { signal });
		expect(answer.status).toBe(403);
		expect(getEventListeners(signal, "abort")).toHaveLength(0);
	});
});

describe("a credential kind's token", () => {
	it.each<[string, (f: Fixture) => Hand]>([
		["it isn't text", (f) => (use, signal) => use([f.bearer] as never, f.context(signal))],
		["it holds a line break", (f) => (use, signal) => use(`${f.bearer}\n`, f.context(signal))],
		[
			"it belongs to another credential",
			(f) => {
				const { reference } = f.add(example(), stored(f.bearer));
				return (use, signal) => use(f.bearer, { ...f.context(signal), reference });
			},
		],
		[
			"its credential was replaced",
			(f) => (use, signal) => {
				const context = f.context(signal);
				f.replace();
				return use(f.bearer, context);
			},
		],
		[
			"its credential was revoked",
			(f) => (use, signal) => {
				const context = f.context(signal);
				f.revoke();
				return use(f.bearer, context);
			},
		],
		[
			"its credential is revoked while the broker reads the context",
			(f) => (use, signal) =>
				use(f.bearer, {
					...f.context(signal),
					get signal() {
						f.revoke();
						return signal;
					},
				}),
		],
		[
			"its credential is replaced right after it was handed over",
			(f) => (use, signal) => {
				const sent = use(f.bearer, f.context(signal));
				f.replace();
				return sent;
			},
		],
		[
			"its credential is revoked right after it was handed over",
			(f) => (use, signal) => {
				const sent = use(f.bearer, f.context(signal));
				f.revoke();
				return sent;
			},
		],
		[
			"it is never handed over",
			() => async () => ({ status: 200, headers: [], body: { base64: "" } }),
		],
	])("is refused when %s, and nothing is sent", async (_name, hand) => {
		const f = await fixture();
		f.hand = hand(f);
		await expect(f.send("execute")).rejects.toThrow(ProviderHttpError);
		expect(f.asked).toHaveLength(1);
		expect(peer.dials).toBe(0);
	});

	it("can't be missing where a profile also allows no credential", async () => {
		const f = await fixture(["chat-completions-v1"]);
		f.hand = (use, signal) => use(undefined as never, f.context(signal));
		await f.refuses(compatibleDraft());
		expect(peer.dials).toBe(0);
	});

	it("only replaces the plugin's placeholder", async () => {
		const f = await fixture(undefined, permissive());
		for (const headers of [
			[],
			[["authorization", "Bearer other"]],
			[
				["authorization", "Bearer brokered"],
				["x-api-key", "brokered"],
			],
		] as [string, string][][])
			await f.refuses(modelList("responses-api-v1", headers));
		expect(f.asked).toHaveLength(6);
		expect(peer.dials).toBe(0);
	});

	it.each(["header", "body"])("is never passed on when the answer's %s echoes it", async (part) => {
		const f = await fixture();
		peer.reply = (response) => {
			if (part === "header") response.setHeader("x-unused", f.bearer);
			response.end(part === "body" ? `DYTEST-prefix ${f.bearer}` : "DYTEST-safe");
		};
		await f.refuses();
		expect(peer.requests).toHaveLength(2);
	});

	it("sends one request", async () => {
		const f = await fixture();
		f.hand = (use, signal) =>
			f.lease(async (bearer, context) => {
				await use(bearer, context);
				return use(bearer, context);
			}, signal);
		await expect(f.send("execute")).rejects.toThrow(ProviderHttpError);
		expect(peer.requests).toHaveLength(1);
	});

	it("brings back the answer of its first use when a second one is refused", async () => {
		const f = await fixture();
		f.hand = (use, signal) =>
			f.lease(async (bearer, context) => {
				const answer = await use(bearer, context);
				await expect(async () => use(bearer, context)).rejects.toThrow(ProviderHttpError);
				return answer;
			}, signal);
		expect((await f.send("execute")).answer.status).toBe(200);
		expect(peer.requests).toHaveLength(1);
	});

	it("is refused when it is handed over again while the broker reads the context", async () => {
		const f = await fixture();
		let again: Promise<unknown> | undefined;
		f.hand = (use, signal) => {
			const context = f.context(signal);
			return use(f.bearer, {
				...context,
				get signal() {
					again = use(f.bearer, context);
					return signal;
				},
			});
		};
		await expect(f.send("execute")).rejects.toThrow(ProviderHttpError);
		await expect(again).rejects.toThrow(ProviderHttpError);
		expect(peer.dials).toBe(0);
	});

	it.each(entries)("brings back to %s an answer its kind can't edit", async (entry) => {
		const f = await fixture(),
			list = '{"object":"list","data":[]}';
		f.hand = (use, signal) =>
			f.lease(async (bearer, context) => {
				const answer = (await use(bearer, context)) as {
					readonly headers: unknown[];
					readonly body?: { base64: string };
				};
				answer.headers.push(["retry-after", "1"]);
				if (answer.body) answer.body.base64 = "";
				return Object.assign(answer, { status: 299, code: "EXAMPLE_DENIED" });
			}, signal);
		const { answer } = await f.send(entry);
		expect(answer).toStrictEqual({
			status: 200,
			headers: [["content-type", "application/json"]],
			...(entry === "execute"
				? { body: { base64: Buffer.from(list).toString("base64url") } }
				: { streamId: expect.any(String) }),
		});
	});

	it("brings back only what its request answered", async () => {
		const f = await fixture(),
			invented = { status: 200, headers: [], body: { base64: "" } };
		f.hand = async (use, signal) => {
			await f.lease(use, signal);
			return invented;
		};
		await f.refuses();
		peer.reply = (response) => response.end(f.bearer);
		f.hand = async (use, signal) => {
			await f.lease(use, signal).catch(() => undefined);
			return invented;
		};
		await f.refuses();
	});

	it.each(["abort", "close", "deadline"])(
		"is no longer waited for or used after %s",
		async (cause) => {
			const f = await fixture(),
				caller = new AbortController(),
				handed = deferred<Use>();
			f.hand = (use) => {
				handed.resolve(use);
				return new Promise(() => undefined);
			};
			const setTimer = globalThis.setTimeout;
			let expire = (): void => undefined;
			vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms: number) => {
				if (ms === HOST_REQUEST_TIMEOUT_MS) expire = run;
				return setTimer(run, ms);
			}) as typeof setTimeout);
			const pending = f
				.send("execute", undefined, { signal: caller.signal })
				.catch((error: unknown) => error);
			const use = await handed.promise;
			if (cause === "abort") caller.abort();
			if (cause === "close") f.broker.close();
			if (cause === "deadline") expire();
			expect(await pending).toBeInstanceOf(ProviderHttpError);
			expect(f.asked[0]?.signal.aborted).toBe(true);
			await expect(
				peer.reach(() => use(f.bearer, f.context(new AbortController().signal))),
			).rejects.toThrow();
			expect(peer.dials).toBe(0);
		},
	);

	it.each(["the credential is revoked", "its lease ends"])(
		"stops a request in progress when %s",
		async (cause) => {
			const f = await fixture(),
				lease = new AbortController(),
				started = deferred<void>(),
				stopped = deferred<void>();
			peer.reply = (response) => {
				response.once("close", () => stopped.resolve());
				response.write("DYTEST-partial");
				started.resolve();
			};
			if (cause === "its lease ends") f.hand = (use) => use(f.bearer, f.context(lease.signal));
			const pending = f.send("execute").catch((error: unknown) => error);
			await started.promise;
			if (cause === "its lease ends") lease.abort();
			else f.revoke();
			expect(await pending).toBeInstanceOf(ProviderHttpError);
			await stopped.promise;
		},
	);
});
