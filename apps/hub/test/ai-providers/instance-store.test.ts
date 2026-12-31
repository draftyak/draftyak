import { createHmac } from "node:crypto";
import { canonicalize } from "@draftyak/protocol/jcs";
import Database from "better-sqlite3-multiple-ciphers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AiInstanceConfiguration,
	admitConfiguration,
} from "../../src/ai/instances/configuration.ts";
import {
	type AiInstance,
	type AiInstanceState,
	MAX_AI_INSTANCES,
	type NewAiInstance,
} from "../../src/ai/instances/store.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { dropPages, type SqlTransaction } from "../../src/store/store.ts";
import { changedFile, overwritten, watchRenewed } from "../audit/segment-fixture.ts";
import { example, exampleKinds, exampleValue } from "../credentials/helpers.ts";
import {
	COMPOSED,
	composedProfiles,
	configuration,
	connect,
	hosted,
	type InstancesFixture,
	instancesFixture,
	local,
	MESSAGES,
	RESPONSES,
	refusal,
} from "./instances-fixture.ts";

/** What the store sees of its files once this is set: how they were before a change. */
const times = vi.hoisted(() => ({ kept: undefined as Map<unknown, unknown> | undefined }));
vi.mock("node:fs", async (load) => {
	const actual = await load<typeof import("node:fs")>();
	const statSync = (...args: Parameters<typeof actual.statSync>): unknown =>
		times.kept?.get(args[0]) ?? actual.statSync(...args);
	return { ...actual, statSync };
});
const open: InstancesFixture[] = [];
async function fixture(
	options?: Parameters<typeof instancesFixture>[0],
): Promise<InstancesFixture> {
	const f = await instancesFixture(options);
	open.push(f);
	return f;
}
afterEach(() => {
	vi.restoreAllMocks();
	for (const f of open.splice(0)) f.close();
	times.kept = undefined;
});

const read = (f: InstancesFixture, owner: string, id: string): AiInstance => {
	const found = f.store.read((db) => f.instances.get(db, owner, id));
	if (!found) throw new Error("DYTEST instance missing");
	return found;
};
const list = (f: InstancesFixture, owner: string) =>
	f.store.read((db) => f.instances.list(db, owner));
const setState = (f: InstancesFixture, owner: string, id: string, state: AiInstanceState) =>
	f.store.write((tx) => f.instances.setState(tx, owner, id, state));
const configure = (
	f: InstancesFixture,
	owner: string,
	id: string,
	input: NewAiInstance,
	revision = read(f, owner, id).configurationRevision,
) => f.store.write((tx) => f.instances.configure(tx, owner, id, revision, configuration(input)));
const remove = (f: InstancesFixture, owner: string, id: string) =>
	f.store.write((tx) => f.instances.remove(tx, owner, id));
/** The credentials the vault holds, whatever they belong to. */
const references = (f: InstancesFixture): string[] =>
	f.store
		.read((db) => db.all<{ id: string }>("SELECT id FROM main.credentials"))
		.map((row) => row.id)
		.sort();

describe("records", () => {
	it("keeps an instance whole, for its owner only", async () => {
		const f = await fixture();
		const owner = f.user(),
			other = f.user();
		const settings = {
			stop: ["END", "\u00e9"],
			nested: { temperature: 0.5, seed: null, ok: true },
		};
		const input = local({ settings, model: "vendor/model:7b" });
		let created: AiInstance | undefined;
		const entries = f.added(() => {
			created = f.store.write((tx) => f.instances.create(tx, owner, input));
		});
		const id = created?.id ?? "";
		expect(created).toEqual({
			...input,
			training: "may-train",
			id: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/),
			ownerUserId: owner,
			configurationRevision: 1,
			credentialRef: null,
			state: "enabled",
			createdAt: f.clock.state.wall,
		});
		expect(entries).toEqual([
			{
				action: "ai_instance.created",
				actor_kind: "hub",
				actor_id: null,
				refs: JSON.stringify({ instance: id, user: owner }),
			},
		]);
		expect(read(f, owner, id)).toEqual(created);
		expect(Object.isFrozen(created) && Object.isFrozen(created?.settings.nested)).toBe(true);

		f.clock.advance(1);
		const second = f.create(owner, hosted());
		expect(list(f, owner).map((one) => one.id)).toEqual([id, second]);
		expect(list(f, other)).toEqual([]);
		expect(f.store.read((db) => f.instances.get(db, other, id))).toBeUndefined();
		for (const change of [
			() => configure(f, other, id, local({ model: "x" }), 1),
			() => setState(f, other, id, "disabled"),
			() => remove(f, other, id),
			() => setState(f, owner, newId(), "disabled"),
		])
			expect(refusal(change)).toBe("AI_INSTANCE_NOT_FOUND");
		expect(read(f, owner, id)).toEqual(created);

		await f.restart();
		expect(read(f, owner, id)).toEqual(created);
	});

	it("names the acting device and nothing of the content in the audit", async () => {
		const f = await fixture();
		const owner = f.user();
		const actor = { kind: "device", id: newId() } as const;
		const input = local({
			providerName: "DYTEST-name",
			model: "DYTEST-model",
			settings: { note: "DYTEST-setting" },
			endpoint: "https://dytest-host.example.com/v1/chat/completions",
		});
		const entries = f.added(() => {
			const id = f.store.write((tx) => f.instances.create(tx, owner, input, actor)).id;
			const next = configuration({ ...input, model: "DYTEST-other" });
			f.store.write((tx) => {
				f.instances.configure(tx, owner, id, 1, next, actor);
				f.instances.setState(tx, owner, id, "disabled", actor);
				f.instances.setState(tx, owner, id, "enabled", actor);
				f.instances.setState(tx, owner, id, "removing", actor);
				f.instances.remove(tx, owner, id, actor);
			});
		});
		expect(entries.map((entry) => entry.action)).toEqual([
			"ai_instance.created",
			"ai_instance.configured",
			"ai_instance.disabled",
			"ai_instance.enabled",
			"ai_instance.removing",
			"ai_instance.removed",
		]);
		for (const { actor_kind, actor_id, refs } of entries) {
			expect({ actor_kind, actor_id }).toEqual({ actor_kind: "device", actor_id: actor.id });
			expect(Object.keys(JSON.parse(refs))).toEqual(["instance", "user"]);
		}
		expect(JSON.stringify(entries)).not.toMatch(/dytest/i);
	});

	it("holds at most 32 instances for each owner, those being removed included", async () => {
		const f = await fixture();
		const owner = f.user();
		const ids = Array.from({ length: MAX_AI_INSTANCES }, () => f.create(owner));
		expect(MAX_AI_INSTANCES).toBe(32);
		expect(refusal(() => f.create(owner))).toBe("AI_INSTANCE_LIMIT");
		const first = ids[0] ?? "";
		setState(f, owner, first, "removing");
		expect(refusal(() => f.create(owner))).toBe("AI_INSTANCE_LIMIT");
		remove(f, owner, first);
		f.create(owner);
		expect(list(f, owner)).toHaveLength(MAX_AI_INSTANCES);
		f.create(f.user());
	});

	it("takes only the named fields, as plain data", async () => {
		const f = await fixture();
		const owner = f.user();
		const invalid: readonly unknown[] = [
			null,
			[],
			{ ...local(), state: "disabled" },
			{ ...local(), model: undefined },
			{ ...local(), training: undefined },
			{ ...local(), training: null },
			local({ training: "never" as string as "no-train" }),
			local({ training: ["no-train"] as unknown as "no-train" }),
			(({ settings: _, ...rest }) => rest)(local()),
			new Proxy(local(), {}),
			Object.defineProperty({ ...local() }, "endpoint", { enumerable: true, get: () => MESSAGES }),
			local({ pluginId: "" }),
			local({ pluginId: "../plugin" }),
			local({ pluginId: "a".repeat(215) }),
			local({ providerName: "" }),
			local({ providerName: " padded" }),
			local({ providerName: "a".repeat(65) }),
			local({ providerName: "caf\u00e9" }),
			local({ providerName: "two\nlines" }),
			local({ profile: "Upper" }),
			local({ profile: "a".repeat(65) }),
			local({ model: "" }),
			local({ model: "two words" }),
			local({ model: "m".repeat(257) }),
			local({ format: "yaml" as string as "ollama" }),
			local({
				endpoint: "http://192.168.1.20:8080/v1/chat/completions",
				allowPlaintextLan: 1 as unknown as boolean,
			}),
		];
		for (const [index, input] of invalid.entries())
			expect([index, refusal(() => f.create(owner, input as NewAiInstance))]).toEqual([
				index,
				"AI_INSTANCE_INVALID",
			]);
		for (const user of ["", "not-an-id", undefined])
			expect(refusal(() => f.create(user as string))).toBe("AI_INSTANCE_INVALID");
		expect(list(f, owner)).toEqual([]);
		// The largest of each still fits.
		const largest = local({
			pluginId: "p".repeat(214),
			providerName: "n".repeat(64),
			model: "m".repeat(256),
		});
		expect(read(f, owner, f.create(owner, largest))).toMatchObject(largest);
	});
});

describe("training", () => {
	it("is expected until the owner says that the provider doesn't do it", async () => {
		const f = await fixture();
		const owner = f.user();
		const id = f.create(owner, hosted()),
			declared = f.create(owner, hosted({ training: "no-train" }));
		expect(list(f, owner).map((one) => one.training)).toEqual(["may-train", "no-train"]);
		for (const [index, training] of (["no-train", "may-train", "no-train"] as const).entries())
			expect(configure(f, owner, id, hosted({ training }))).toMatchObject({
				training,
				configurationRevision: index + 2,
			});
		// A change has to say it again: left out, it is neither kept nor assumed.
		const { training: _, ...rest } = configuration(hosted({ training: "no-train" }));
		expect(
			refusal(() =>
				f.store.write((tx) =>
					f.instances.configure(tx, owner, declared, 1, rest as AiInstanceConfiguration),
				),
			),
		).toBe("AI_INSTANCE_INVALID");
		await f.restart();
		expect(list(f, owner).map((one) => one.training)).toEqual(["no-train", "no-train"]);
	});
});

describe("profiles", () => {
	it("lets a hosted profile use its one address only", async () => {
		const f = await fixture();
		const owner = f.user();
		const responses = hosted({ profile: "responses-api-v1", endpoint: RESPONSES });
		expect(read(f, owner, f.create(owner, hosted())).endpoint).toBe(MESSAGES);
		expect(read(f, owner, f.create(owner, responses)).endpoint).toBe(RESPONSES);
		for (const endpoint of [
			RESPONSES,
			`${MESSAGES}?beta=true`,
			`${MESSAGES}/`,
			MESSAGES.replace("https:", "http:"),
			"https://api.anthropic.com/v1/complete",
			"https://api.anthropic.com.example.com/v1/messages",
			"https://api.anthropic.com:8443/v1/messages",
			"http://127.0.0.1:8080/v1/messages",
		])
			expect([endpoint, refusal(() => f.create(owner, hosted({ endpoint })))]).toEqual([
				endpoint,
				"AI_INSTANCE_ENDPOINT_REFUSED",
			]);
		for (const changes of [{ format: "json_schema" }, { allowPlaintextLan: true }] as const)
			expect(refusal(() => f.create(owner, hosted(changes)))).toBe("AI_INSTANCE_INVALID");
		const [first] = list(f, owner);
		expect(
			refusal(() => configure(f, owner, first?.id ?? "", hosted({ endpoint: RESPONSES }))),
		).toBe("AI_INSTANCE_ENDPOINT_REFUSED");
	});

	it("follows the registry for a profile the hub does not bring itself", async () => {
		const plan = hosted({ profile: "responses-plan-v1", endpoint: COMPOSED });
		const builtin = await fixture();
		const owner = builtin.user();
		expect(refusal(() => builtin.create(owner, plan))).toBe("AI_INSTANCE_PROFILE_REFUSED");
		expect(refusal(() => builtin.create(owner, hosted({ profile: "unknown-v1" })))).toBe(
			"AI_INSTANCE_PROFILE_REFUSED",
		);

		const f = await fixture({ profiles: composedProfiles(COMPOSED) });
		const user = f.user();
		const id = f.create(user, plan);
		expect(read(f, user, id)).toMatchObject({ profile: "responses-plan-v1", endpoint: COMPOSED });
		expect(refusal(() => f.create(user, { ...plan, endpoint: RESPONSES }))).toBe(
			"AI_INSTANCE_ENDPOINT_REFUSED",
		);

		// Without its module, or an address in its registration, the instance can only go.
		for (const profiles of [composedProfiles(), builtin.profiles]) {
			const later = f.open({ profiles });
			expect(refusal(() => f.store.write((tx) => later.create(tx, user, plan)))).toBe(
				"AI_INSTANCE_PROFILE_REFUSED",
			);
			expect(
				refusal(() =>
					f.store.write((tx) =>
						later.configure(tx, user, id, 1, configuration({ ...plan, model: "m" })),
					),
				),
			).toBe("AI_INSTANCE_PROFILE_REFUSED");
			expect(f.store.read((db) => later.get(db, user, id))?.id).toBe(id);
		}
		setState(f, user, id, "removing");
		remove(f, user, id);
		expect(list(f, user)).toEqual([]);
	});
});

describe("compatible servers", () => {
	const at = (origin: string) => `${origin}/v1/chat/completions`;
	let f: InstancesFixture, owner: string;
	beforeAll(async () => {
		f = await instancesFixture();
	});
	afterAll(() => f.close());
	beforeEach(() => {
		owner = f.user();
	});
	it.each([
		["a user name", "https://user@models.example.com/v1/chat/completions"],
		["a password", "https://user:DYTEST-secret@models.example.com/v1/chat/completions"],
		["a password alone", "https://:DYTEST-secret@models.example.com/v1/chat/completions"],
		["an empty user name", "https://@models.example.com/v1/chat/completions"],
		["a fragment", `${at("https://models.example.com")}#part`],
		["an empty fragment", `${at("https://models.example.com")}#`],
		["a query", `${at("https://models.example.com")}?key=DYTEST-secret`],
		["an empty query", `${at("https://models.example.com")}?`],
		["another scheme", at("ftp://models.example.com")],
		["no scheme", "models.example.com/v1/chat/completions"],
		["an upper-case host", at("https://Models.example.com")],
		["its default port", at("https://models.example.com:443")],
		["another spelling of an address", at("http://2130706433:8080")],
		["a space", `${at("https://models.example.com")} `],
		["a non-ASCII host", at("https://mod\u00e9les.example.com")],
		["a path in front", at("https://models.example.com/base")],
		["the path of another format", "http://127.0.0.1:8080/api/chat"],
		["a trailing dot", at("https://models.example.com.")],
		["port zero", at("http://127.0.0.1:0")],
		["a port of the hub", at("http://127.0.0.1:47613")],
		["a metadata address", at("https://169.254.169.254")],
		["a metadata address in plain text", at("http://169.254.169.254")],
		["the unspecified address", at("http://0.0.0.0:8080")],
		["a public address in plain text", at("http://1.1.1.1")],
		["a public IPv6 address in plain text", at("http://[2606:4700:4700::1111]")],
		["this computer's IPv4 address in an IPv6 one", at("http://[::ffff:7f00:1]:8080")],
		["the older form of that", at("http://[::7f00:1]:8080")],
		["a local IPv4 address in an IPv6 one", at("http://[::ffff:c0a8:105]:8080")],
		["a public IPv4 address in an IPv6 one", at("https://[::ffff:808:808]")],
		["the older form of such an address", at("https://[::808:808]")],
		["nothing", ""],
	])("refuses an address with %s", (_, endpoint) => {
		for (const allowPlaintextLan of [false, true])
			expect(refusal(() => f.create(owner, local({ endpoint, allowPlaintextLan })))).toBe(
				"AI_INSTANCE_ENDPOINT_REFUSED",
			);
	});

	it("takes an address of 2,048 bytes and no more", () => {
		// A compatible server's path is fixed and DNS bounds its host, so only a hosted one gets there.
		const long = (bytes: number) => `https://models.example.com/${"a".repeat(bytes - 27)}`;
		const admit = (endpoint: string) =>
			admitConfiguration({ kind: "fixed", endpoint }, configuration(hosted({ endpoint })));
		expect(long(2_048)).toHaveLength(2_048);
		expect(admit(long(2_048)).endpoint).toBe(long(2_048));
		for (const bytes of [2_049, 1 << 20])
			expect(refusal(() => admit(long(bytes)))).toBe("AI_INSTANCE_ENDPOINT_REFUSED");
		const label = "a".repeat(63);
		const widest = at(`https://${[label, label, label, "a".repeat(57)].join(".")}.com`);
		expect(read(f, owner, f.create(owner, local({ endpoint: widest }))).endpoint).toBe(widest);
	});

	it("ties the path to the wire format", () => {
		for (const [format, path] of [
			["json_schema", "/v1/chat/completions"],
			["json_object", "/v1/chat/completions"],
			["ollama", "/api/chat"],
		] as const) {
			const endpoint = `http://localhost:11434${path}`;
			const input = local({ endpoint, format });
			expect(read(f, owner, f.create(owner, input))).toMatchObject({ endpoint, format });
		}
		expect(refusal(() => f.create(owner, local({ format: null })))).toBe("AI_INSTANCE_INVALID");
	});

	it("needs the owner's word before drafts cross the local network in plain text", () => {
		for (const origin of [
			"http://192.168.1.20:8080",
			"http://10.0.0.5",
			"http://172.16.0.9:1234",
			"http://100.64.3.4:8080",
			"http://169.254.7.7:8080",
			"http://[fd12:3456::1]:8080",
			"http://[fe80::1]:8080",
			"http://models.local:8080",
			"http://workstation:8080",
			"http://models.example.com",
		]) {
			const input = local({ endpoint: at(origin) });
			expect([origin, refusal(() => f.create(owner, input))]).toEqual([
				origin,
				"AI_INSTANCE_PLAINTEXT_LAN",
			]);
			const id = f.create(owner, { ...input, allowPlaintextLan: true });
			expect(read(f, owner, id).allowPlaintextLan).toBe(true);
		}
		// Where nothing crosses it in plain text there is nothing to accept.
		for (const origin of [
			"http://127.0.0.1:8080",
			"http://127.8.9.10:8080",
			"http://[::1]:8080",
			"http://localhost:8080",
			"https://192.168.1.20:8443",
			"https://models.example.com",
		]) {
			const input = local({ endpoint: at(origin) });
			expect([
				origin,
				refusal(() => f.create(owner, { ...input, allowPlaintextLan: true })),
			]).toEqual([origin, "AI_INSTANCE_INVALID"]);
			expect(read(f, owner, f.create(owner, input)).allowPlaintextLan).toBe(false);
		}
	});

	it("asks for that word again with every new address", () => {
		const lan = local({ endpoint: at("http://192.168.1.20:8080"), allowPlaintextLan: true });
		const id = f.create(owner, lan);
		const moved = { ...lan, endpoint: at("http://192.168.1.21:8080") };
		expect(refusal(() => configure(f, owner, id, { ...moved, allowPlaintextLan: false }))).toBe(
			"AI_INSTANCE_PLAINTEXT_LAN",
		);
		expect(configure(f, owner, id, moved)).toMatchObject({
			endpoint: moved.endpoint,
			allowPlaintextLan: true,
			configurationRevision: 2,
		});
		expect(configure(f, owner, id, local()).allowPlaintextLan).toBe(false);
	});
});

describe("settings", () => {
	let f: InstancesFixture, owner: string;
	beforeAll(async () => {
		f = await instancesFixture();
	});
	afterAll(() => f.close());
	beforeEach(() => {
		owner = f.user();
	});
	const nested = (depth: number): Record<string, unknown> =>
		depth === 0 ? {} : { deeper: nested(depth - 1) };
	it.each<[string, () => unknown]>([
		["null", () => null],
		["a list", () => []],
		["text", () => "{}"],
		["bytes", () => Buffer.from("{}")],
		["a map", () => new Map([["a", 1]])],
		["a date", () => ({ since: new Date(0) })],
		["a function", () => ({ toJSON: () => ({}) })],
		["undefined", () => ({ a: undefined })],
		["a number JSON can't hold", () => ({ a: Number.NaN })],
		["a getter", () => Object.defineProperty({}, "a", { enumerable: true, get: () => 1 })],
		["a hidden member", () => Object.defineProperty({}, "a", { value: 1 })],
		["a symbol", () => ({ [Symbol("a")]: 1 })],
		["a proxy", () => new Proxy({}, {})],
		["a proxy inside", () => ({ a: new Proxy({}, {}) })],
		["a hole", () => ({ a: new Array(1) })],
		["half a character", () => ({ a: "\ud800" })],
		["a prototype member", () => JSON.parse('{"__proto__":{"a":1}}')],
		["too much depth", () => nested(17)],
		["too many bytes", () => ({ a: "x".repeat(4_089) })],
		["too many bytes in few characters", () => ({ a: "\u20ac".repeat(1_400) })],
		["a second address", () => ({ endpoint: MESSAGES })],
		["a second model", () => ({ model: "other" })],
		["a second format", () => ({ format: "ollama" })],
		["a second word on training", () => ({ training: "no-train" })],
		["a second acknowledgement", () => ({ allowPlaintextLan: true })],
	])("refuses %s", (_, settings) => {
		const input = local({ settings: settings() as NewAiInstance["settings"] });
		expect(refusal(() => f.create(owner, input))).toBe("AI_INSTANCE_INVALID");
		const id = f.create(owner);
		expect(refusal(() => configure(f, owner, id, input))).toBe("AI_INSTANCE_INVALID");
		expect(read(f, owner, id)).toMatchObject({ settings: {}, configurationRevision: 1 });
	});

	it("runs no code that comes with them", () => {
		const ran: string[] = [];
		const trap = (name: string) => () => {
			ran.push(name);
			return {};
		};
		const handler = Object.fromEntries(
			["get", "getOwnPropertyDescriptor", "getPrototypeOf", "has", "ownKeys"].map((name) => [
				name,
				trap(name),
			]),
		);
		for (const settings of [
			Object.defineProperty({}, "a", { enumerable: true, get: trap("getter") }),
			{ a: Object.defineProperty({}, "b", { enumerable: true, get: trap("inner getter") }) },
			{ toJSON: trap("toJSON") },
			Object.defineProperty({ a: 1 }, "toJSON", { value: trap("hidden toJSON") }),
			Object.create({ toJSON: trap("inherited toJSON") }),
			{ a: { [Symbol.toPrimitive]: trap("toPrimitive") } },
			Object.assign([], { toJSON: trap("toJSON of a list") }),
			new Proxy({}, handler),
			{ a: new Proxy([], handler) },
		])
			expect(refusal(() => f.create(owner, local({ settings })))).toBe("AI_INSTANCE_INVALID");
		for (const name of ["endpoint", "settings", "training"])
			expect(
				refusal(() =>
					f.create(
						owner,
						Object.defineProperty(local({ training: "no-train" }), name, {
							enumerable: true,
							get: trap(name),
						}),
					),
				),
			).toBe("AI_INSTANCE_INVALID");
		expect(ran).toEqual([]);
		expect(list(f, owner)).toEqual([]);
	});

	it("keeps up to 4,096 bytes and no tie to what the caller passed", () => {
		const settings = { a: "x".repeat(4_088) };
		const id = f.create(owner, local({ settings }));
		settings.a = "changed";
		expect(read(f, owner, id).settings).toEqual({ a: "x".repeat(4_088) });
		expect(
			f.store.read((db) =>
				db.get("SELECT length(CAST(settings AS BLOB)) AS n FROM main.ai_instances WHERE id=?", [
					id,
				]),
			),
		).toEqual({ n: 4_096 });
	});
});

describe("changes", () => {
	it("makes one new revision for each change of the configuration", async () => {
		const f = await fixture();
		const owner = f.user();
		const id = f.create(owner, local({ settings: { a: 1, b: 2 } }));
		const steps: readonly Partial<NewAiInstance>[] = [
			{ model: "other" },
			{ model: null },
			{ settings: { a: 1, b: 3 } },
			{ training: "no-train" },
			{ format: "json_object" },
			{ endpoint: "http://127.0.0.1:9000/v1/chat/completions" },
			{ endpoint: "http://10.0.0.1/v1/chat/completions", allowPlaintextLan: true },
		];
		let input = local({ settings: { a: 1, b: 2 } });
		for (const [index, step] of steps.entries()) {
			input = { ...input, allowPlaintextLan: false, ...step };
			let changed: AiInstance | undefined;
			const entries = f.added(() => {
				changed = configure(f, owner, id, input);
			});
			expect(changed).toMatchObject({ ...input, configurationRevision: index + 2 });
			expect(entries.map((entry) => entry.action)).toEqual(["ai_instance.configured"]);
			expect(read(f, owner, id)).toEqual(changed);
		}
	});

	it("changes nothing for the same configuration or a new state", async () => {
		const f = await fixture();
		const owner = f.user();
		const id = f.create(owner, local({ settings: { a: 1, b: { c: 2, d: 3 } } }));
		const same = local({ settings: { b: { d: 3, c: 2 }, a: 1 } });
		expect(f.added(() => configure(f, owner, id, same))).toEqual([]);
		expect(read(f, owner, id).configurationRevision).toBe(1);
		setState(f, owner, id, "disabled");
		expect(f.added(() => setState(f, owner, id, "disabled"))).toEqual([]);
		expect(setState(f, owner, id, "enabled")).toMatchObject({
			state: "enabled",
			configurationRevision: 1,
		});
	});

	it("refuses a change on top of a revision the caller did not see", async () => {
		const f = await fixture();
		const owner = f.user();
		const id = f.create(owner);
		configure(f, owner, id, local({ model: "second" }));
		for (const revision of [1, 0, 3, Number.NaN, "2"])
			expect(
				refusal(() => configure(f, owner, id, local({ model: "late" }), revision as number)),
			).toBe("AI_INSTANCE_STALE");
		// Even one that would change nothing.
		expect(refusal(() => configure(f, owner, id, local({ model: "second" }), 1))).toBe(
			"AI_INSTANCE_STALE",
		);
		expect(read(f, owner, id)).toMatchObject({ model: "second", configurationRevision: 2 });
	});

	it("never brings back an instance that is being removed", async () => {
		const f = await fixture();
		const owner = f.user();
		const id = f.create(owner);
		expect(refusal(() => remove(f, owner, id))).toBe("AI_INSTANCE_STALE");
		setState(f, owner, id, "disabled");
		expect(refusal(() => remove(f, owner, id))).toBe("AI_INSTANCE_STALE");
		expect(refusal(() => setState(f, owner, id, "gone" as string as AiInstanceState))).toBe(
			"AI_INSTANCE_INVALID",
		);
		setState(f, owner, id, "removing");
		for (const state of ["enabled", "disabled"] as const)
			expect(refusal(() => setState(f, owner, id, state))).toBe("AI_INSTANCE_STALE");
		expect(refusal(() => configure(f, owner, id, local({ model: "x" })))).toBe("AI_INSTANCE_STALE");
		// Trying again after a stop is fine.
		await f.restart();
		expect(setState(f, owner, id, "removing").state).toBe("removing");
		remove(f, owner, id);
		expect(list(f, owner)).toEqual([]);
		expect(refusal(() => remove(f, owner, id))).toBe("AI_INSTANCE_NOT_FOUND");
	});

	it("needs a live transaction of its own store", async () => {
		const f = await fixture(),
			g = await fixture();
		const owner = f.user();
		const id = f.create(owner);
		let ended: SqlTransaction | undefined;
		f.store.write((tx) => {
			ended = tx;
		});
		const input = configuration(local({ model: "x" }));
		const uses = (tx: SqlTransaction) => [
			() => f.instances.create(tx, owner, local()),
			() => f.instances.configure(tx, owner, id, 1, input),
			() => f.instances.setState(tx, owner, id, "removing"),
			() => f.instances.remove(tx, owner, id),
		];
		const refused = (tx: SqlTransaction) => {
			for (const use of uses(tx)) expect(refusal(use)).toBe("AI_INSTANCE_UNAVAILABLE");
		};
		refused(ended as SqlTransaction);
		f.store.read((db) => refused(db as SqlTransaction));
		g.store.write((tx) => refused(tx));
		expect(refusal(() => f.instances.list(ended as SqlTransaction, owner))).toBe(
			"AI_INSTANCE_UNAVAILABLE",
		);
		expect(read(f, owner, id)).toMatchObject({ state: "enabled", configurationRevision: 1 });
	});
});

describe("credentials", () => {
	it("shows the one live credential the vault holds for the instance", async () => {
		const { kinds } = exampleKinds("example-kind", ["responses-plan-v1"]);
		const f = await fixture({ profiles: composedProfiles(COMPOSED), credentialKinds: kinds });
		const owner = f.user();
		const keyed = f.create(owner, hosted()),
			signedIn = f.create(owner, hosted({ profile: "responses-plan-v1", endpoint: COMPOSED }));
		expect(read(f, owner, keyed).credentialRef).toBeNull();
		const key = connect(f, keyed),
			session = connect(f, signedIn, example(signedIn), exampleValue());
		expect(list(f, owner).map((one) => one.credentialRef)).toEqual([key, session]);
		expect(read(f, owner, keyed).configurationRevision).toBe(1);

		// While a session renews itself its row is not active.
		const status = (value: string, id: string) =>
			f.store.write((tx) => {
				tx.run("UPDATE main.credentials SET status=? WHERE id=?", [value, id]);
			});
		status("refreshing", session);
		expect(read(f, owner, signedIn).credentialRef).toBe(session);
		status("active", session);
		// Another kind's credential is not this profile's.
		connect(f, signedIn);
		expect(read(f, owner, signedIn).credentialRef).toBe(session);
		// Two of them name none.
		connect(f, keyed);
		expect(read(f, owner, keyed).credentialRef).toBeNull();
		f.store.write((tx) =>
			f.vault.invalidateInTransaction(tx, session, example(signedIn), "revoke"),
		);
		expect(read(f, owner, signedIn).credentialRef).toBeNull();
	});

	it("ends every credential of a removed instance in the same transaction", async () => {
		const { kinds } = exampleKinds("example-kind", ["responses-plan-v1"]);
		const f = await fixture({ credentialKinds: kinds });
		const owner = f.user();
		const gone = f.create(owner),
			kept = f.create(owner);
		const first = connect(f, gone),
			second = connect(f, gone, example(gone), exampleValue()),
			other = connect(f, kept);
		setState(f, owner, gone, "removing");
		expect(references(f)).toEqual([first, second, other].sort());
		// A stop before the commit leaves both, so the removal can be tried again.
		expect(() =>
			f.store.write((tx) => {
				f.instances.remove(tx, owner, gone);
				throw new Error("DYTEST stop");
			}),
		).toThrow("DYTEST stop");
		expect(references(f)).toEqual([first, second, other].sort());
		expect(read(f, owner, gone).state).toBe("removing");

		const entries = f.added(() => remove(f, owner, gone));
		expect(entries.map((entry) => entry.action)).toEqual([
			"credential.purged",
			"credential.purged",
			"ai_instance.removed",
		]);
		expect(references(f)).toEqual([other]);
		expect(list(f, owner).map((one) => one.id)).toEqual([kept]);
		// One in use is refused before any credential ends, even if the caller commits after that.
		f.store.write((tx) => {
			expect(refusal(() => f.instances.remove(tx, owner, kept))).toBe("AI_INSTANCE_STALE");
		});
		expect(references(f)).toEqual([other]);
	});

	it("are all deleted in the transaction that changes the address", async () => {
		const { kinds } = exampleKinds("example-kind", ["responses-plan-v1"]);
		const f = await fixture({ credentialKinds: kinds });
		const owner = f.user();
		const input = local({ endpoint: "https://models.example.com/v1/chat/completions" });
		const id = f.create(owner, input),
			kept = f.create(owner, input);
		const other = connect(f, kept);
		for (const [what, change] of Object.entries<Partial<NewAiInstance>>({
			"another host": { endpoint: "https://other.example.com/v1/chat/completions" },
			"another port": { endpoint: "https://models.example.com:8443/v1/chat/completions" },
			"no encryption": { endpoint: "http://127.0.0.1:8080/v1/chat/completions" },
			"another path": { endpoint: "https://models.example.com/api/chat", format: "ollama" },
		})) {
			// One of two, one that renews itself and one of another kind: the owner gave them all.
			const renewing = connect(f, id);
			const held = [connect(f, id), renewing, connect(f, id, example(id), exampleValue())];
			f.store.write((tx) => {
				tx.run("UPDATE main.credentials SET status='refreshing',value=NULL WHERE id=?", [renewing]);
			});
			const before = read(f, owner, id);
			const moved = configuration({ ...input, ...change });
			// A stop before the commit keeps the keys along with the old address.
			expect(() =>
				f.store.write((tx) => {
					f.instances.configure(tx, owner, id, before.configurationRevision, moved);
					expect(tx.all("SELECT id FROM main.credentials WHERE owner_id=?", [id])).toEqual([]);
					throw new Error("DYTEST stop");
				}),
			).toThrow("DYTEST stop");
			expect([what, references(f)]).toEqual([what, [...held, other].sort()]);
			expect(read(f, owner, id)).toEqual(before);

			const entries = f.added(() => configure(f, owner, id, { ...input, ...change }));
			expect(entries.map((entry) => entry.action)).toEqual([
				"credential.purged",
				"credential.purged",
				"credential.purged",
				"ai_instance.configured",
			]);
			expect([what, references(f)]).toEqual([what, [other]]);
			expect(read(f, owner, id)).toMatchObject({ ...change, credentialRef: null });
			// Going back doesn't bring the key back.
			expect(configure(f, owner, id, input).credentialRef).toBeNull();
		}
	});

	it("stay for a change of anything but the address, and for a refused one", async () => {
		const f = await fixture();
		const owner = f.user();
		const id = f.create(owner);
		const key = connect(f, id);
		let input = local();
		for (const change of [
			{ model: "other" },
			{ model: null },
			{ settings: { temperature: 0 } },
			{ training: "no-train" },
			{ format: "json_object" },
		] satisfies Partial<NewAiInstance>[]) {
			input = { ...input, ...change };
			expect(configure(f, owner, id, input).credentialRef).toBe(key);
		}
		setState(f, owner, id, "disabled");
		expect(setState(f, owner, id, "enabled").credentialRef).toBe(key);

		const moved = { ...input, endpoint: "https://other.example.com/v1/chat/completions" };
		// Even when the caller commits after the refusal.
		f.store.write((tx) => {
			const attempt = (revision: number, next: NewAiInstance) =>
				refusal(() => f.instances.configure(tx, owner, id, revision, configuration(next)));
			expect(attempt(1, moved)).toBe("AI_INSTANCE_STALE");
			expect(attempt(6, { ...moved, model: "" })).toBe("AI_INSTANCE_INVALID");
			expect(attempt(6, { ...moved, endpoint: `${moved.endpoint}#part` })).toBe(
				"AI_INSTANCE_ENDPOINT_REFUSED",
			);
			expect(attempt(6, { ...moved, endpoint: "http://10.0.0.1/v1/chat/completions" })).toBe(
				"AI_INSTANCE_PLAINTEXT_LAN",
			);
		});
		expect(read(f, owner, id)).toMatchObject({ credentialRef: key, configurationRevision: 6 });
	});

	it("never pass to another plugin or profile, which takes a new instance", async () => {
		const f = await fixture();
		const owner = f.user();
		const input = hosted({ model: "dytest-model" });
		const id = f.create(owner, input);
		const key = connect(f, id);
		for (const change of [
			{ pluginId: "another-plugin" },
			{ profile: "responses-api-v1", endpoint: RESPONSES },
			{ providerName: "Another" },
		])
			expect(
				refusal(() =>
					f.store.write((tx) =>
						f.instances.configure(tx, owner, id, 1, { ...configuration(input), ...change }),
					),
				),
			).toBe("AI_INSTANCE_INVALID");
		const other = f.create(owner, { ...input, pluginId: "another-plugin" });
		expect(read(f, owner, other).credentialRef).toBeNull();
		expect(read(f, owner, id)).toMatchObject({ ...input, credentialRef: key });
		setState(f, owner, id, "removing");
		remove(f, owner, id);
		expect(references(f)).toEqual([]);
	});
});

describe("authenticity", () => {
	type Raw = Readonly<Record<string, string | number | null>>;
	const raw = (f: InstancesFixture, id: string): Raw => {
		const row = f.store.read((db) =>
			db.get<Record<string, string | number | null>>("SELECT * FROM main.ai_instances WHERE id=?", [
				id,
			]),
		);
		if (!row) throw new Error("DYTEST row missing");
		return row;
	};
	const literal = (value: Raw[string] | undefined): string =>
		value === null || value === undefined
			? "NULL"
			: typeof value === "number"
				? String(value)
				: `'${value}'`;
	/** The documented format, written out independently: a labelled MAC over the canonical row. */
	const resign = (
		f: InstancesFixture,
		id: string,
		changes: Raw,
		run: (sql: string) => void = f.tamper,
	): void => {
		const { mac: _, ...row } = { ...raw(f, id), ...changes };
		const key = f.key.derive("approvals");
		const mac = createHmac("sha256", key)
			.update(`draftyak/ai-instance/v1\n${canonicalize(row)}`)
			.digest("hex");
		key.fill(0);
		const assignments = Object.entries({ ...changes, mac })
			.map(([name, value]) => `${name}=${literal(value)}`)
			.join(",");
		run(
			`PRAGMA ignore_check_constraints=ON; UPDATE ai_instances SET ${assignments} WHERE id='${id}'`,
		);
	};

	const written = (table: string, row: Raw): string =>
		`INSERT INTO ${table}(${Object.keys(row).join(",")}) VALUES(${Object.values(row).map(literal).join(",")})`;
	/** Puts rows back behind the hub. The schema stays as it was, so that only they can tell. */
	const replay = (f: InstancesFixture, owner: string, id: string) => {
		const triggers = f.store.read((db) =>
			db.all<{ name: string; sql: string }>(
				"SELECT name,sql FROM main.sqlite_schema WHERE type='trigger' AND tbl_name IN('ai_instances','audit_events')",
			),
		);
		expect(triggers).toHaveLength(5);
		const behind = (sql: string) =>
			f.tamper(
				[
					...triggers.map(({ name }) => `DROP TRIGGER ${name}`),
					sql,
					...triggers.map((trigger) => trigger.sql),
				].join(";"),
			);
		return {
			behind,
			putBack: (row: Raw) =>
				behind(`DELETE FROM ai_instances WHERE id='${id}';${written("ai_instances", row)}`),
			/** No read and no change takes the row as it is now. */
			refused: (): void => {
				for (const [use, work] of Object.entries({
					get: () => read(f, owner, id),
					find: () => f.store.read((db) => f.instances.find(db, id)),
					forDrafting: () => f.store.read((db) => f.instances.forDrafting(db, owner, id)),
					list: () => list(f, owner),
					configure: () => configure(f, owner, id, local({ model: "x" }), 1),
					enable: () => setState(f, owner, id, "enabled"),
					retire: () => setState(f, owner, id, "removing"),
					remove: () => remove(f, owner, id),
				}))
					expect([use, refusal(work)]).toEqual([use, "AI_INSTANCE_UNAVAILABLE"]);
			},
		};
	};

	it("refuses a row whose every column was changed behind the hub", async () => {
		const f = await fixture();
		const owner = f.user(),
			other = f.user();
		const id = f.create(owner, local({ settings: { a: 1 } })),
			twin = f.create(owner);
		f.tamper(
			"DROP TRIGGER ai_instances_fixed; DROP TRIGGER ai_instances_forward; DROP TRIGGER ai_instances_removal",
		);
		const forged: Readonly<Record<string, string>> = {
			id: `'${newId()}'`,
			owner_user_id: `'${other}'`,
			plugin_id: "'ai-messages-api'",
			provider_name: "'Another'",
			profile: "'messages-api-v1'",
			endpoint: "'http://127.0.0.1:8081/v1/chat/completions'",
			allow_plaintext_lan: "1",
			format: "'json_object'",
			model: "NULL",
			settings: "'{\"a\":2}'",
			training: "'no-train'",
			configuration_revision: "2",
			state: "'disabled'",
			created_at: "1",
			audit_seq: "2",
			audit_mac: `(SELECT audit_mac FROM ai_instances WHERE id='${twin}')`,
			mac: `(SELECT mac FROM ai_instances WHERE id='${twin}')`,
		};
		const saved = raw(f, id);
		expect(Object.keys(forged)).toEqual(Object.keys(saved));
		const intact = read(f, owner, id);
		for (const [column, value] of Object.entries(forged)) {
			f.tamper(`UPDATE ai_instances SET ${column}=${value} WHERE id='${id}'`);
			const [at, user] = [
				column === "id" ? value.slice(1, -1) : id,
				column === "owner_user_id" ? other : owner,
			];
			expect([column, refusal(() => f.store.read((db) => f.instances.get(db, user, at)))]).toEqual([
				column,
				"AI_INSTANCE_UNAVAILABLE",
			]);
			expect(refusal(() => list(f, user))).toBe("AI_INSTANCE_UNAVAILABLE");
			for (const change of [
				() => configure(f, user, at, local({ model: "x" }), 1),
				() => setState(f, user, at, "removing"),
				() => remove(f, user, at),
			])
				expect(refusal(change)).toBe("AI_INSTANCE_UNAVAILABLE");
			f.tamper(`UPDATE ai_instances SET ${column}=${literal(saved[column])} WHERE id='${at}'`);
			expect(read(f, owner, id)).toEqual(intact);
		}
		// The hub writes a MAC in one spelling only.
		f.tamper(`UPDATE ai_instances SET mac=upper(mac) WHERE id='${id}'`);
		expect(refusal(() => read(f, owner, id))).toBe("AI_INSTANCE_UNAVAILABLE");
	});

	it("refuses a row the hub signed that does not hold what it writes today", async () => {
		const f = await fixture();
		const owner = f.user();
		const id = f.create(owner, local({ settings: { a: 1, b: 2 } }));
		f.tamper("DROP TRIGGER ai_instances_fixed; DROP TRIGGER ai_instances_forward");
		const server = "127.0.0.1:8080/v1/chat/completions";
		for (const [column, value] of [
			["plugin_id", "../plugin"],
			["provider_name", "caf\u00e9"],
			["profile", "Upper"],
			["endpoint", `http://user@${server}`],
			["endpoint", `http://:DYTEST-secret@${server}`],
			["endpoint", `http://${server}?key=DYTEST-secret`],
			["endpoint", `http://${server}#part`],
			["endpoint", `ftp://${server}`],
			["endpoint", `HTTP://${server}`],
			["format", "yaml"],
			["model", "two words"],
			["settings", '{"b":2,"a":1}'],
			["settings", '{"model":"other"}'],
			["settings", "[]"],
			["training", "sometimes"],
			["state", "paused"],
		] as const) {
			const saved = raw(f, id)[column] ?? null;
			resign(f, id, { [column]: value });
			expect([value, refusal(() => read(f, owner, id))]).toEqual([
				value,
				"AI_INSTANCE_UNAVAILABLE",
			]);
			expect(refusal(() => list(f, owner))).toBe("AI_INSTANCE_UNAVAILABLE");
			resign(f, id, { [column]: saved });
			expect(read(f, owner, id).id).toBe(id);
		}
		resign(f, id, { model: "signed-model" });
		expect(read(f, owner, id).model).toBe("signed-model");

		// Nor a list longer than the hub lets it grow.
		const full = f.user();
		for (let index = 0; index < MAX_AI_INSTANCES; index++) f.create(full);
		const entry = f.store.write((tx) => {
			f.audit.append(tx, {
				id: newId(),
				at: f.clock.state.wall,
				action: "ai_instance.created",
				actor: { kind: "hub", id: null },
				refs: { instance: id, user: full },
			});
			return tx.get<Record<string, string | number>>(
				"SELECT audit_seq,audit_head AS audit_mac FROM main.audit_meta",
			);
		});
		resign(f, id, { ...entry, owner_user_id: full });
		expect(read(f, full, id).id).toBe(id);
		expect(refusal(() => list(f, full))).toBe("AI_INSTANCE_UNAVAILABLE");
	});

	it("refuses an older row of the hub's own that was put back", async () => {
		const f = await fixture();
		const owner = f.user();
		const input = local({ training: "no-train" });
		const id = f.create(owner, input);
		const { behind, putBack, refused } = replay(f, owner, id);
		const older = [raw(f, id)];
		for (const change of [
			() => configure(f, owner, id, { ...input, training: "may-train" }),
			() => configure(f, owner, id, { ...input, training: "may-train", model: "other" }),
			() => setState(f, owner, id, "disabled"),
			() => setState(f, owner, id, "enabled"),
			() => setState(f, owner, id, "removing"),
		]) {
			change();
			older.push(raw(f, id));
		}
		const newest = older.pop() as Raw;
		// Another instance's changes and other entries don't stand in for its own.
		const twin = f.create(owner);
		connect(f, twin);
		for (const row of older) {
			putBack(row);
			refused();
			await f.restart();
			refused();
		}
		putBack(newest);
		expect(list(f, owner).map((one) => [one.id, one.state])).toEqual([
			[id, "removing"],
			[twin, "enabled"],
		]);
		// Even one that the hub's key would sign needs its own entry, and the newest.
		for (const { audit_seq, audit_mac } of [...older, raw(f, twin)])
			for (const change of [{ audit_seq }, { audit_mac }, { audit_seq, audit_mac }]) {
				resign(f, id, change as Raw, behind);
				refused();
				putBack(newest);
			}
		remove(f, owner, id);
		// Gone is gone: no row of it counts any more.
		for (const row of [newest, ...older]) {
			putBack(row);
			refused();
		}
	});

	it("refuses an older row even when the entry that gives it away was changed as well", async () => {
		const f = await fixture();
		const owner = f.user();
		const first = local({ endpoint: "https://first.example.com/v1/chat/completions" }),
			moved = { ...first, endpoint: "https://moved.example.com/v1/chat/completions" };
		const id = f.create(owner, first);
		const older = raw(f, id);
		configure(f, owner, id, moved);
		// The owner gives this key for the second address alone.
		const key = connect(f, id);
		const newest = raw(f, id);
		// A list has to look further back than to the entry of its last instance.
		f.create(owner);
		const { behind, putBack, refused } = replay(f, owner, id);
		const entry = f.store.read((db) =>
			db.get<Raw>("SELECT * FROM main.audit_events WHERE action='ai_instance.configured'"),
		) as Raw;
		putBack(older);
		for (const change of [
			"UPDATE audit_events SET action='ai_instance.other'",
			"UPDATE audit_events SET refs='{}'",
			"DELETE FROM audit_events",
		]) {
			behind(`${change} WHERE seq=${entry.seq}`);
			refused();
			behind(`DELETE FROM audit_events WHERE seq=${entry.seq};${written("audit_events", entry)}`);
			// No change signed the first address again, so the log is whole and the row still an old one.
			refused();
		}
		f.store.read((db) => f.audit.verify(db));
		putBack(newest);
		expect(f.store.read((db) => f.instances.forDrafting(db, owner, id))).toMatchObject({
			endpoint: moved.endpoint,
			credential: { reference: key },
		});
	});

	it("refuses an older row while another connection changes the log under the read", async () => {
		const f = await fixture();
		const owner = f.user();
		const id = f.create(
			owner,
			local({ endpoint: "https://first.example.com/v1/chat/completions" }),
		);
		const older = raw(f, id);
		configure(f, owner, id, local({ endpoint: "https://moved.example.com/v1/chat/completions" }));
		connect(f, id);
		const { audit_seq } = raw(f, id);
		replay(f, owner, id).putBack(older);
		f.tamper("DROP TRIGGER audit_no_update");
		const rename = (action: string): void =>
			f.tamper(`UPDATE audit_events SET action='ai_instance.${action}' WHERE seq=${audit_seq}`);
		const prepare = Database.prototype.prepare;
		for (const [use, work] of Object.entries({
			get: () => read(f, owner, id),
			find: () => f.store.read((db) => f.instances.find(db, id)),
			forDrafting: () => f.store.read((db) => f.instances.forDrafting(db, owner, id)),
			list: () => list(f, owner),
		})) {
			// The entry has another name only while the read looks for it: the log is whole before and after.
			let renamed = 0;
			const spy = vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
				this: Database.Database,
				sql,
			) {
				const statement = (prepare<unknown[]>).call(this, sql);
				if (sql.includes("'ai_instance.configured'")) {
					const { get } = statement;
					statement.get = (...bindings: unknown[]) => {
						rename("other");
						const row = get.apply(statement, bindings);
						rename("configured");
						renamed++;
						return row;
					};
				}
				return statement;
			});
			try {
				expect([use, refusal(work), renamed]).toEqual([use, "AI_INSTANCE_UNAVAILABLE", 1]);
			} finally {
				spy.mockRestore();
			}
			f.store.read((db) => f.audit.verify(db));
		}
	});

	it("refuses an older row once the entry that gives it away is gone, even if nothing shows it", async () => {
		const f = await fixture();
		const owner = f.user();
		const input = local({ training: "no-train" });
		const id = f.create(owner, input);
		const older = raw(f, id);
		configure(f, owner, id, { ...input, training: "may-train" });
		const { audit_seq } = raw(f, id);
		// Every check reads the log's last entry again, so that must be another one.
		f.create(owner);
		const bytes = changedFile(f, (run) => {
			run(`DELETE FROM audit_events WHERE seq=${audit_seq}`);
			run(`DELETE FROM ai_instances WHERE id='${id}'`);
			run(written("ai_instances", older));
		});
		const check = (): void => f.store.read((db) => f.audit.verify(db));
		check();
		times.kept = overwritten(f.filename, bytes);
		// SQLite reads the file again once other pages have taken the place of its own in the memory.
		f.store.read(dropPages);
		expect(raw(f, id)).toEqual(older);
		check();
		expect(refusal(() => read(f, owner, id))).toBe("AI_INSTANCE_UNAVAILABLE");
	});

	it("reads of a long audit log only the entries about an instance's own changes", async () => {
		const f = await fixture();
		const owner = f.user();
		const [id, other] = [f.create(owner), f.create(owner, hosted())];
		for (const state of ["disabled", "enabled"] as const) setState(f, owner, id, state);
		const about = (instance: string): number[] =>
			f.store.read((db) =>
				db
					.all<{ seq: number }>(
						"SELECT seq FROM main.audit_events WHERE json_extract(refs,'$.instance')=?",
						[instance],
					)
					.map(({ seq }) => seq),
			);
		const [own, others] = [about(id), about(other)];
		expect([own, others]).toMatchObject([{ length: 3 }, { length: 1 }]);
		const { placed, scans } = watchRenewed(f, { provider: id });
		for (const work of [
			() => read(f, owner, id),
			() => f.store.read((db) => f.instances.find(db, id)),
			() => f.store.read((db) => f.instances.forDrafting(db, owner, id)),
		]) {
			work();
			expect(new Set(placed.splice(0))).toEqual(new Set(own));
		}
		expect(list(f, owner)).toHaveLength(2);
		expect(new Set(placed)).toEqual(new Set([...own, ...others]));
		expect(scans).toEqual([]);
	});

	it("keeps the fixed parts, the order of changes and a used instance in the table itself", async () => {
		const f = await fixture();
		const owner = f.user();
		const id = f.create(owner);
		configure(f, owner, id, local({ model: "second" }));
		const run = (sql: string) => () => f.store.write((tx) => tx.run(sql));
		for (const column of [
			"id",
			"owner_user_id",
			"plugin_id",
			"provider_name",
			"profile",
			"created_at",
		])
			expect(run(`UPDATE main.ai_instances SET ${column}=${column},audit_seq=audit_seq+1`)).toThrow(
				"Instance is fixed",
			);
		for (const change of [
			"configuration_revision=1,audit_seq=audit_seq+1",
			"model='third'",
			"audit_seq=audit_seq-1",
		])
			expect(run(`UPDATE main.ai_instances SET ${change}`)).toThrow("only moves forward");
		expect(run("DELETE FROM main.ai_instances")).toThrow("Instance is in use");
		setState(f, owner, id, "removing");
		expect(run("UPDATE main.ai_instances SET state='enabled',audit_seq=audit_seq+1")).toThrow(
			"only moves forward",
		);
		expect(read(f, owner, id).state).toBe("removing");
	});

	it("needs the hub's own key and ends with it", async () => {
		const f = await fixture();
		const owner = f.user();
		const id = f.create(owner);
		const foreign = new MasterKey(Buffer.alloc(32, 7));
		expect(refusal(() => f.open({ masterKey: foreign }))).toBe("AI_INSTANCE_UNAVAILABLE");
		foreign.destroy();
		expect(refusal(() => f.open({ profiles: {} as ReturnType<typeof composedProfiles> }))).toBe(
			"AI_INSTANCE_UNAVAILABLE",
		);
		for (const [part, value] of Object.entries({
			store: f.store,
			audit: f.audit,
			masterKey: f.key,
			vault: f.vault,
			clock: f.clock.clock,
		}))
			expect([part, refusal(() => f.open({ [part]: new Proxy(value, {}) }))]).toEqual([
				part,
				"AI_INSTANCE_UNAVAILABLE",
			]);
		f.key.destroy();
		expect(refusal(() => f.store.read((db) => f.instances.get(db, owner, id)))).toBe(
			"AI_INSTANCE_UNAVAILABLE",
		);
		expect(refusal(() => f.create(owner))).toBe("AI_INSTANCE_UNAVAILABLE");
	});

	it("says nothing of a refused address", async () => {
		const f = await fixture();
		const owner = f.user();
		// refusal() checks that the error holds its fixed message and code only.
		const endpoint = "https://user:DYTEST-secret@[bad/v1/chat/completions";
		expect(refusal(() => f.create(owner, local({ endpoint })))).toBe(
			"AI_INSTANCE_ENDPOINT_REFUSED",
		);
	});
});
