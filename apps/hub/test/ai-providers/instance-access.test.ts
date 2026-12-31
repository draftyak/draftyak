import { afterEach, describe, expect, it } from "vitest";
import { aiInstanceDestination } from "../../src/ai/instances/configuration.ts";
import type { AiInstance } from "../../src/ai/instances/store.ts";
import {
	createInstanceLookup,
	type InstanceLookupSource,
} from "../../src/ai/instances/stored-lookup.ts";
import { newId } from "../../src/kernel/ids.ts";
import { captureAiRequestInputs } from "../../src/plugins/broker/ai/index.ts";
import type { PluginRecord } from "../../src/plugins/registry/index.ts";
import { captureProviderConsentTarget } from "../../src/policy/consent.ts";
import { example, exampleKinds, exampleValue, provider } from "../credentials/helpers.ts";
import {
	COMPOSED,
	composedProfiles,
	connect,
	hosted,
	type InstancesFixture,
	instancesFixture,
	local,
	refusal,
	signedIn,
} from "./instances-fixture.ts";

const open: InstancesFixture[] = [];
async function fixture(
	options?: Parameters<typeof instancesFixture>[0],
): Promise<InstancesFixture> {
	const f = await instancesFixture(options);
	open.push(f);
	return f;
}
afterEach(() => {
	for (const f of open.splice(0)) f.close();
});

const read = (f: InstancesFixture, id: string): AiInstance | undefined =>
	f.store.read((db) => f.instances.find(db, id));
const draftable = (f: InstancesFixture, owner: string, id: string, instances = f.instances) =>
	f.store.read((db) => instances.forDrafting(db, owner, id));

describe("what a draft needs of an instance", () => {
	it("is its settings, its address and a credential the vault finds", async () => {
		const { kinds } = exampleKinds("example-kind", ["responses-plan-v1"]);
		const f = await fixture({ profiles: composedProfiles(COMPOSED), credentialKinds: kinds });
		const owner = f.user();
		const input = hosted({ model: "dytest-model" });
		const keyed = f.create(owner, input),
			signedIn = f.create(owner, { ...input, profile: "responses-plan-v1", endpoint: COMPOSED }),
			keyless = f.create(owner, local({ settings: { stop: ["END"] } })),
			guarded = f.create(owner);
		const references = [
			connect(f, keyed),
			connect(f, signedIn, example(signedIn), exampleValue()),
			connect(f, guarded),
		];
		const [first, second, third, fourth] = [keyed, signedIn, keyless, guarded].map((id) =>
			draftable(f, owner, id),
		);
		expect(first).toEqual({
			...read(f, keyed),
			credential: { reference: references[0], binding: provider(keyed) },
		});
		expect(first).toMatchObject({ ...input, configurationRevision: 1, state: "enabled" });
		expect(second?.credential).toEqual({ reference: references[1], binding: example(signedIn) });
		expect(third).toMatchObject({ settings: { stop: ["END"] }, credential: null });
		expect(fourth?.credential).toEqual({ reference: references[2], binding: provider(guarded) });
		f.store.write((tx) => {
			for (const one of [first, second, fourth]) {
				const { reference, binding } = one?.credential ?? { reference: "", binding: provider() };
				expect(f.vault.describeInTransaction(tx, reference, binding)).toMatchObject({ reference });
			}
		});
		expect(Object.isFrozen(first) && Object.isFrozen(first?.credential?.binding)).toBe(true);
	});

	it("is refused for an instance that can't draft", async () => {
		const f = await fixture();
		const owner = f.user(),
			other = f.user();
		const id = f.create(owner);
		const code = (wanted = id, user = owner) => refusal(() => draftable(f, user, wanted));
		const setState = (state: AiInstance["state"]) =>
			f.store.write((tx) => f.instances.setState(tx, owner, id, state));
		expect(code(id, other)).toBe("AI_INSTANCE_NOT_FOUND");
		expect(code(newId())).toBe("AI_INSTANCE_NOT_FOUND");
		expect(code("not-an-id")).toBe("AI_INSTANCE_INVALID");
		setState("disabled");
		expect(code()).toBe("AI_INSTANCE_DISABLED");
		setState("enabled");
		expect(draftable(f, owner, id).id).toBe(id);
		expect(code(f.create(owner, local({ model: null })))).toBe("AI_INSTANCE_MODEL_MISSING");
		setState("removing");
		expect(code()).toBe("AI_INSTANCE_DISABLED");
		f.store.write((tx) => f.instances.remove(tx, owner, id));
		expect(code()).toBe("AI_INSTANCE_NOT_FOUND");
	});

	it("never goes without the credential that the owner connected or has to connect", async () => {
		const f = await fixture();
		const owner = f.user();
		const input = hosted({ model: "dytest-model" });
		const code = (id: string) => refusal(() => draftable(f, owner, id));
		const online = f.create(owner, input),
			onSite = f.create(owner);
		expect(code(online)).toBe("AI_INSTANCE_CREDENTIAL_MISSING");
		// A credential of a kind that isn't the profile's helps neither.
		for (const id of [online, onSite]) {
			f.store.write((tx) =>
				tx.run(
					"INSERT INTO main.credentials(id,owner_kind,owner_id,kind,generation,status,value) VALUES(?,'provider',?,'other-kind',1,'active',?)",
					[newId(), id, Buffer.alloc(30)],
				),
			);
			expect(code(id)).toBe("AI_INSTANCE_CREDENTIAL_MISSING");
			f.store.write((tx) => tx.run("DELETE FROM main.credentials WHERE owner_id=?", [id]));
		}
		for (const id of [online, onSite]) {
			const [first, second] = [connect(f, id), connect(f, id)];
			expect(code(id)).toBe("AI_INSTANCE_CREDENTIAL_MISSING");
			const revoke = (reference: string) =>
				f.store.write((tx) =>
					f.vault.invalidateInTransaction(tx, reference, provider(id), "revoke"),
				);
			revoke(first);
			expect(draftable(f, owner, id).credential?.reference).toBe(second);
			revoke(second);
		}
		// Without its key a hosted provider can't be asked; a server on this computer can.
		expect(code(online)).toBe("AI_INSTANCE_CREDENTIAL_MISSING");
		expect(draftable(f, owner, onSite).credential).toBeNull();
	});

	it("is refused without a key wherever the broker asks no server without one", async () => {
		const f = await fixture();
		const owner = f.user();
		const bytes = new TextEncoder().encode("{}");
		/** The broker's own rule, for a server that is where its address says. */
		const asks = (endpoint: string, expectedDestination: string): boolean => {
			const draft = { model: "dytest-model", system: "s", prompt: "p", contextIds: [] };
			const settings = { kind: "compatible", format: "json_schema", allowPlaintextLan: true };
			try {
				captureAiRequestInputs(
					{ method: "POST", url: endpoint, headers: [], body: bytes },
					{ draft, settings, endpoint, authentication: "none", expectedDestination },
				);
				return true;
			} catch {
				return false;
			}
		};
		for (const [origin, destination, allowPlaintextLan = false] of [
			["http://127.0.0.1:8080", "local"],
			["http://localhost:8080", "local"],
			["https://[::1]:8443", "local"],
			["http://192.168.1.20:8080", "local-network", true],
			["https://192.168.1.20:8443", "local-network"],
			["https://[fd12:3456::1]:8443", "local-network"],
			["https://1.1.1.1", "cloud"],
			["https://models.example.com", null],
			["http://models.local:8080", null, true],
		] as const) {
			const endpoint = `${origin}/v1/chat/completions`;
			const id = f.create(owner, local({ endpoint, allowPlaintextLan }));
			expect(aiInstanceDestination(read(f, id) as AiInstance)).toBe(destination);
			// Only a lookup can place a name, so the broker decides about that one.
			const unkeyed = destination === null || asks(endpoint, destination);
			expect([origin, unkeyed]).toEqual([origin, destination === null || destination === "local"]);
			const withoutKey = (): void => {
				if (unkeyed) expect([origin, draftable(f, owner, id).credential]).toEqual([origin, null]);
				else
					expect([origin, refusal(() => draftable(f, owner, id))]).toEqual([
						origin,
						"AI_INSTANCE_CREDENTIAL_MISSING",
					]);
			};
			withoutKey();
			const key = connect(f, id);
			expect([origin, draftable(f, owner, id).credential?.reference]).toEqual([origin, key]);
			f.store.write((tx) => f.vault.invalidateInTransaction(tx, key, provider(id), "revoke"));
			withoutKey();
		}
	});

	it("follows today's registry, not that of the day the instance was saved", async () => {
		const f = await fixture({ profiles: composedProfiles(COMPOSED) });
		const owner = f.user();
		const id = f.create(
			owner,
			hosted({ profile: "responses-plan-v1", endpoint: COMPOSED, model: "dytest-model" }),
		);
		connect(f, id);
		expect(draftable(f, owner, id).endpoint).toBe(COMPOSED);
		for (const [profiles, code] of [
			[composedProfiles("https://moved.example.com/v1/responses"), "AI_INSTANCE_ENDPOINT_REFUSED"],
			[composedProfiles(), "AI_INSTANCE_PROFILE_REFUSED"],
		] as const)
			expect(refusal(() => draftable(f, owner, id, f.open({ profiles })))).toBe(code);
	});

	it("is refused for a row that was changed behind the hub", async () => {
		const f = await fixture();
		const owner = f.user();
		const id = f.create(owner);
		f.tamper(
			`DROP TRIGGER ai_instances_forward; UPDATE ai_instances SET endpoint='http://127.0.0.1:9/v1/chat/completions' WHERE id='${id}'`,
		);
		expect(refusal(() => draftable(f, owner, id))).toBe("AI_INSTANCE_UNAVAILABLE");
		expect(refusal(() => read(f, id))).toBe("AI_INSTANCE_UNAVAILABLE");
	});

	it("always makes a target that consent can be given for", async () => {
		const f = await fixture();
		const owner = f.user();
		for (const input of [
			hosted({ training: "no-train" }),
			local({ providerName: "~".repeat(64) }),
			local({
				endpoint: "http://[fd12:3456::1]:8080/v1/chat/completions",
				allowPlaintextLan: true,
			}),
		]) {
			const { id, profile, providerName, endpoint, training } = read(
				f,
				f.create(owner, input),
			) as AiInstance;
			const target = {
				accountId: newId(),
				instanceId: id,
				profileId: profile,
				provider: "gmail",
				providerName,
				endpoint,
				destination: "cloud",
				training,
			} as const;
			expect(captureProviderConsentTarget(target)).toEqual(target);
		}
	});
});

describe("the lookup of a session's module", () => {
	const auth = { kind: "DYTEST-auth", fields: [{ name: "key" }] };
	const unavailable = (): never => {
		throw new Error("DYTEST unavailable");
	};
	/** A hub whose module takes the credentials of one profile. */
	const composed = async () => {
		const { kinds } = exampleKinds("example-kind", ["responses-plan-v1"]);
		const f = await fixture({ profiles: composedProfiles(COMPOSED), credentialKinds: kinds });
		const user = f.user();
		const parts: { owner: string | null; plugins: InstanceLookupSource["plugins"] } = {
			owner: user,
			plugins: () => ({
				get: (id) =>
					["ai-plan", "ai-messages-api"].includes(id)
						? ({ installed: { manifest: { auth } } } as unknown as PluginRecord)
						: undefined,
			}),
		};
		const source = (): InstanceLookupSource => ({
			store: f.store,
			instances: f.instances,
			owner: () => parts.owner,
			plugins: () => parts.plugins(),
		});
		return { f, user, kinds, parts, source, lookup: createInstanceLookup(kinds, source) };
	};

	it("finds the owner's instance in any state, by its name and its plugin's auth block", async () => {
		const { f, user, parts, lookup } = await composed();
		const id = f.create(user, signedIn());
		connect(f, id, example(id), exampleValue());
		const found = { name: "DYTEST plan", auth };
		expect(lookup(id)).toEqual(found);
		expect(Object.isFrozen(lookup(id))).toBe(true);
		for (const state of ["disabled", "removing"] as const) {
			f.store.write((tx) => f.instances.setState(tx, user, id, state));
			expect(lookup(id)).toEqual(found);
		}
		f.store.write((tx) => f.instances.remove(tx, user, id));
		expect(lookup(id)).toBeUndefined();
		expect(lookup(newId())).toBeUndefined();

		const others = f.create(f.user(), signedIn());
		expect(lookup(others)).toBeUndefined();
		const own = f.create(user, signedIn());
		parts.owner = null;
		expect(lookup(own)).toBeUndefined();
	});

	it("doesn't find an instance that takes a key of another kind", async () => {
		const { f, user, kinds, parts, source, lookup } = await composed();
		const keyed = f.create(user, hosted()),
			keyless = f.create(user, local());
		connect(f, keyed);
		expect(lookup(keyed)).toBeUndefined();
		// Nor does it ask for the plugins then.
		parts.plugins = unavailable;
		expect([keyed, keyless].map(lookup)).toEqual([undefined, undefined]);
		const { kinds: none } = exampleKinds("example-kind", ["responses-api-v1"]);
		const id = f.create(user, signedIn());
		expect(createInstanceLookup(none, source)(id)).toBeUndefined();
		expect(() => createInstanceLookup(kinds, source)(id)).toThrow("DYTEST unavailable");
	});

	it("doesn't find an instance whose plugin isn't installed", async () => {
		const { f, user, lookup } = await composed();
		expect(lookup(f.create(user, signedIn({ pluginId: "ai-other" })))).toBeUndefined();
	});

	it("throws where it can't read", async () => {
		const { f, user, kinds, lookup } = await composed();
		const id = f.create(user, signedIn());
		expect(() => createInstanceLookup(kinds, unavailable)(id)).toThrow("DYTEST unavailable");
		expect(() => f.store.read(() => lookup(id))).toThrow();
		f.tamper(
			`DROP TRIGGER ai_instances_forward; UPDATE ai_instances SET state='disabled' WHERE id='${id}'`,
		);
		expect(refusal(() => lookup(id))).toBe("AI_INSTANCE_UNAVAILABLE");
	});
});
