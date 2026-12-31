import type { ConfirmationPreset } from "@draftyak/protocol/entities/device";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	AiInstanceAdmin,
	NewProvider,
	ProviderChange,
	ProviderServer,
} from "../../src/ai/instances/admin.ts";
import type { AiInstance } from "../../src/ai/instances/store.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ServiceFixture } from "../m4-pending-admin/service-fixture.ts";

requireLoopbackNetworkGuard();
const { envelope, tamper } = await import("../m4-pending-admin/fixture.ts");
const { native, serviceFixture } = await import("../m4-pending-admin/service-fixture.ts");
const { hosted, MESSAGES } = await import("./instances-fixture.ts");
const { deferred, keyValue, provider } = await import("../credentials/helpers.ts");
const { createAiInstanceAdmin } = await import("../../src/ai/instances/admin.ts");
const { InstanceLifecycleError } = await import("../../src/ai/instances/lifecycle.ts");
const { CAPABILITY_BITS } = await import("../../src/authz/decide.ts");
const { AuthzError } = await import("../../src/authz/errors.ts");
const { CredentialVault } = await import("../../src/credentials/vault.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { nativeAiInstances, nativeDeviceAuthority } = await import("../../src/lifecycle/session.ts");

const SERVER: ProviderServer = {
	endpoint: "https://models.example.com/v1/chat/completions",
	format: "json_schema",
	allowPlaintextLan: false,
};
const ELSEWHERE: ProviderServer = {
	...SERVER,
	endpoint: "https://other.example.com/v1/chat/completions",
};
const OWN: NewProvider = {
	name: "Own server",
	pluginId: "ai-chat-completions",
	profile: "chat-completions-v1",
	model: "dytest-model",
	training: "no-train",
	server: SERVER,
};
const HOSTED: NewProvider = {
	name: "Messages",
	pluginId: "ai-messages-api",
	profile: "messages-api-v1",
	model: "dytest-model",
	training: "may-train",
	server: null,
};
const stale = { outcome: "stale" };
const invalid = { outcome: "invalid" };
const removed = (...notices: string[]) => ({ outcome: "removed", notices });

interface Hub {
	readonly f: ServiceFixture;
	readonly admin: AiInstanceAdmin;
	/** The providers whose waiting key approvals were ended. */
	readonly changed: ReturnType<typeof vi.fn<(id: string) => void>>;
	readonly lifecycle: ReturnType<typeof nativeAiInstances>["lifecycle"];
	add(provider?: NewProvider): AiInstance;
	/** Gives the provider a key, past the approval that this part knows nothing of. */
	key(id: string): void;
	list(): readonly AiInstance[];
	/** The state of a provider and how many keys it has. */
	left(id: string): unknown[];
	audited(): { action: string; actor_id: string | null }[];
}
const fixtures: ServiceFixture[] = [];
afterEach(async () => {
	for (const f of fixtures.splice(0)) await f.close();
});
async function hub(): Promise<Hub> {
	const f = await serviceFixture();
	fixtures.push(f);
	const { store } = f.session;
	const instances = nativeAiInstances(f.session);
	const changed = vi.fn<(id: string) => void>();
	const admin = createAiInstanceAdmin(f.session, instances, changed);
	const list = () => store.read((db) => instances.records.list(db, native.owner(f.native)));
	return {
		...{ f, admin, changed, list, lifecycle: instances.lifecycle },
		add(wanted = OWN) {
			f.time.wall++;
			const added = admin.create(f.device.peer, wanted);
			return added.outcome === "saved" ? added.instance : expect.unreachable(added.outcome);
		},
		key(id) {
			const vault = new CredentialVault(store, f.session.audit, f.key, f.clock);
			store.write((tx) => vault.createInTransaction(tx, provider(id), keyValue()));
			vault.destroy();
		},
		left: (id) => [
			list().find((instance) => instance.id === id)?.state,
			store.read((db) => db.all("SELECT 1 FROM main.credentials WHERE owner_id=?", [id])).length,
		],
		audited: () =>
			store.read((db) =>
				db.all(
					"SELECT action,actor_id FROM main.audit_events WHERE action LIKE 'ai_instance.%' OR action LIKE 'credential.%' ORDER BY seq",
				),
			),
	};
}
/** Another device of the owner, confirmed by the first one. */
async function confirmed(f: ServiceFixture, preset: ConfirmationPreset): Promise<TestDevice> {
	const candidate = await f.candidate();
	const service = f.create();
	const ids = [native.idOf(candidate)];
	const { id } = service.open(f.device.peer, { kind: "pair-confirm", ids, preset });
	const challenge = service.challenge(f.device.peer, { kind: "pair-confirm.v1", id });
	await service.accept(f.device.peer, "pair-confirm.v1", envelope(challenge, f.device));
	return candidate;
}
const revoke = (f: ServiceFixture, device: TestDevice) =>
	nativeDeviceAuthority(f.session).revocation.revokeFromCli(native.idOf(device));
const demoteIn = (tx: SqlTransaction, device: TestDevice) =>
	tx.run("UPDATE main.devices SET capabilities=? WHERE id=?", [
		CAPABILITY_BITS.read | CAPABILITY_BITS.draft | CAPABILITY_BITS.approve,
		native.idOf(device),
	]);
const demote = (f: ServiceFixture, device: TestDevice) =>
	f.session.store.write((tx) => demoteIn(tx, device));
const denial = (work: () => unknown): string => {
	try {
		work();
	} catch (error) {
		return error instanceof AuthzError ? error.code : String(error);
	}
	return "none";
};
/** Ends the device's connection and waits until the hub has noticed. */
async function disconnect(f: ServiceFixture, { peer, socket }: TestDevice): Promise<void> {
	const { authorizer } = f.native;
	const right = () => f.session.store.read((db) => authorizer.requirePeerDevice(db, peer, "read"));
	socket.destroy();
	await vi.waitFor(() => expect(denial(right)).toBe("PEER_REFUSED"), { timeout: 10_000 });
}
const settled = () => new Promise((resolve) => setImmediate(resolve));

describe("adding a provider", () => {
	it("stores it at once, without a key, at the address its profile or its owner names", async () => {
		const { f, admin, add, list, changed, audited } = await hub();
		expect(admin.create(f.device.peer, HOSTED)).toEqual({ outcome: "saved", instance: list()[0] });
		add();
		expect(list()).toMatchObject([
			{
				providerName: "Messages",
				pluginId: "ai-messages-api",
				profile: "messages-api-v1",
				endpoint: MESSAGES,
				format: null,
				allowPlaintextLan: false,
				model: "dytest-model",
				settings: {},
				training: "may-train",
				configurationRevision: 1,
				credentialRef: null,
				state: "enabled",
			},
			{
				...SERVER,
				providerName: "Own server",
				pluginId: "ai-chat-completions",
				profile: "chat-completions-v1",
				model: "dytest-model",
				settings: {},
				training: "no-train",
				configurationRevision: 1,
				credentialRef: null,
				state: "enabled",
			},
		]);
		const entry = { action: "ai_instance.created", actor_id: native.idOf(f.device) };
		expect(audited()).toEqual([entry, entry]);
		expect(changed).not.toHaveBeenCalled();
	});

	it.each<[string, NewProvider]>([
		["without a name", { ...OWN, name: "" }],
		["with a name outside ASCII", { ...OWN, name: "Modèle" }],
		["with a name that is too long", { ...OWN, name: "x".repeat(65) }],
		["without a model's name", { ...OWN, model: "" }],
		["of a plugin the hub doesn't have", { ...OWN, pluginId: "dytest-other-plugin" }],
		["with a profile its plugin doesn't serve", { ...HOSTED, pluginId: "ai-chat-completions" }],
		["with a profile nobody serves", { ...HOSTED, profile: "dytest-profile-v1" }],
		["at another address than its profile's own", { ...HOSTED, server: SERVER }],
		["without its owner's address", { ...OWN, server: null }],
		[
			"at an address with a password",
			{ ...OWN, server: { ...SERVER, endpoint: "https://user:DYTEST@models.example.com/v1" } },
		],
		[
			"in the local network without the owner's word for it",
			{
				...OWN,
				server: { ...SERVER, endpoint: "http://192.168.1.20:8080/v1/chat/completions" },
			},
		],
		[
			"in a form that no server takes",
			{ ...OWN, server: { ...SERVER, format: "dytest" as ProviderServer["format"] } },
		],
	])("refuses one %s", async (_name, wanted) => {
		const { f, admin, list, audited } = await hub();
		expect(admin.create(f.device.peer, wanted)).toEqual(invalid);
		expect(list()).toEqual([]);
		expect(audited()).toEqual([]);
	});

	it("stops at as many as an owner can have", async () => {
		const { f, admin, add, list } = await hub();
		for (let index = 0; index < 32; index++) add();
		expect(admin.create(f.device.peer, OWN)).toEqual({ outcome: "limit" });
		expect(list()).toHaveLength(32);
	});
});

describe("changing a provider", () => {
	it("changes what is given and keeps the rest with the key", async () => {
		const { f, admin, add, key, left, changed } = await hub();
		const first = add();
		key(first.id);
		const change = (changes: Omit<ProviderChange, "configurationRevision">, revision: number) =>
			admin.change(f.device.peer, first.id, { configurationRevision: revision, ...changes });
		const reference = expect.any(String);
		const second = { ...first, model: null, configurationRevision: 2, credentialRef: reference };
		expect(change({ model: null }, 1)).toEqual({ outcome: "saved", instance: second });
		const third = { ...second, training: "may-train", configurationRevision: 3 };
		expect(change({ training: "may-train" }, 2)).toEqual({ outcome: "saved", instance: third });
		const server = { ...SERVER, format: "json_object" } as const;
		const fourth = { ...third, ...server, configurationRevision: 4 };
		expect(change({ server }, 3)).toEqual({ outcome: "saved", instance: fourth });
		expect(left(first.id)).toEqual(["enabled", 1]);
		// Each review of a key names the revision it was for.
		expect(changed.mock.calls).toEqual([[first.id], [first.id], [first.id]]);

		expect(change({}, 4)).toEqual({ outcome: "saved", instance: fourth });
		expect(change({ server, model: null }, 4)).toEqual({ outcome: "saved", instance: fourth });
		expect(changed).toHaveBeenCalledTimes(3);
	});

	it("keeps settings that the owner can't see here", async () => {
		const { f, admin, list } = await hub();
		const { records } = nativeAiInstances(f.session);
		const settings = { effort: "low", maxTokens: 16_000 };
		const { id } = f.session.store.write((tx) =>
			records.create(tx, native.owner(f.native), hosted({ settings })),
		);
		admin.change(f.device.peer, id, { configurationRevision: 1, model: "dytest-model" });
		expect(list()).toMatchObject([{ settings, model: "dytest-model", configurationRevision: 2 }]);
	});

	it("deletes the key with the address it was for", async () => {
		const { f, admin, add, key, left, audited } = await hub();
		const [moved, other] = [add(), add()];
		for (const { id } of [moved, other]) key(id);
		const change = { configurationRevision: 1, server: ELSEWHERE };
		expect(admin.change(f.device.peer, moved.id, change)).toEqual({
			outcome: "saved",
			instance: {
				...moved,
				...ELSEWHERE,
				training: "may-train",
				configurationRevision: 2,
				credentialRef: null,
			},
		});
		expect(left(moved.id)).toEqual(["enabled", 0]);
		expect(left(other.id)).toEqual(["enabled", 1]);
		expect(audited().slice(-2)).toEqual(
			["credential.purged", "ai_instance.configured"].map((action) => ({
				action,
				actor_id: native.idOf(f.device),
			})),
		);
	});

	it.each<[string, Omit<ProviderChange, "configurationRevision">, AiInstance["training"]]>([
		["another address", { server: ELSEWHERE }, "may-train"],
		["one with an answer of its own", { server: ELSEWHERE, training: "no-train" }, "no-train"],
		["one that trains", { server: ELSEWHERE, training: "may-train" }, "may-train"],
		["another format", { server: { ...SERVER, format: "json_object" } }, "no-train"],
		["another model", { model: null }, "no-train"],
	])("keeps an answer about training with its address only: %s", async (_, changes, training) => {
		const { f, admin, add, list } = await hub();
		const { id } = add();
		const change = { configurationRevision: 1, ...changes };
		expect(admin.change(f.device.peer, id, change).outcome).toBe("saved");
		expect(list()).toMatchObject([{ training, configurationRevision: 2 }]);
	});

	it("ends in one transaction what stood for it as it was, or changes nothing", async () => {
		const { f, admin, add, key, left, list, changed } = await hub();
		const { id } = add();
		// Stands for a record that another part of the hub keeps about the first one.
		const other = add();
		for (const target of [id, other.id]) key(target);
		const before = list();
		const seen: unknown[] = [];
		const answers: (() => unknown)[] = [
			() => {
				throw new Error("DYTEST not now");
			},
			async () => undefined,
		];
		nativeAiInstances(f.session).registerChange((tx, instance, actor) => {
			tx.run("DELETE FROM main.credentials WHERE owner_id=?", [other.id]);
			seen.push([instance.id, instance.endpoint, instance.training, actor]);
			return answers.shift()?.() as undefined;
		});
		const change = (revision: number, changes: Omit<ProviderChange, "configurationRevision">) =>
			admin.change(f.device.peer, id, { configurationRevision: revision, ...changes }).outcome;
		expect(() => change(1, { server: ELSEWHERE })).toThrow("DYTEST not now");
		expect(() => change(1, { server: ELSEWHERE })).toThrow(
			expect.objectContaining({ code: "AI_INSTANCE_UNAVAILABLE" }),
		);
		expect(seen.splice(0)).toHaveLength(2);
		expect(list()).toEqual(before);
		expect(changed).not.toHaveBeenCalled();

		// Nothing stood for the model or the format, and what is refused or the same ends nothing.
		expect(change(1, { model: null })).toBe("saved");
		expect(change(2, { server: { ...SERVER, format: "json_object" } })).toBe("saved");
		expect(change(3, { training: "no-train" })).toBe("saved");
		expect(change(1, { server: ELSEWHERE })).toBe("stale");
		expect(change(3, { server: { ...SERVER, endpoint: "not an address" } })).toBe("invalid");
		expect([seen, left(other.id)]).toEqual([[], ["enabled", 1]]);
		expect(change(3, { training: "may-train" })).toBe("saved");
		expect(change(4, { server: ELSEWHERE })).toBe("saved");
		const actor = { kind: "device", id: native.idOf(f.device) };
		expect(seen).toEqual([
			[id, SERVER.endpoint, "may-train", actor],
			[id, ELSEWHERE.endpoint, "may-train", actor],
		]);
		expect(left(other.id)).toEqual(["enabled", 0]);
	});

	it("refuses what isn't valid or no longer there, and changes nothing", async () => {
		const { f, admin, add, key, left, list, changed } = await hub();
		const own = add();
		const messages = add(HOSTED);
		key(own.id);
		const stranger = newId();
		const { records } = nativeAiInstances(f.session);
		const foreign = f.session.store.write((tx) => {
			tx.run("INSERT INTO main.users(id,created_at) VALUES(?,1)", [stranger]);
			return records.create(tx, stranger, hosted()).id;
		});
		const change = (id: string, changes: Partial<ProviderChange>) =>
			admin.change(f.device.peer, id, { configurationRevision: 1, ...changes });
		for (const [id, changes, answer] of [
			[own.id, { model: "" }, invalid],
			[own.id, { server: { ...SERVER, endpoint: "not an address" } }, invalid],
			[own.id, { server: { ...SERVER, endpoint: `${SERVER.endpoint}?key=DYTEST` } }, invalid],
			[messages.id, { server: SERVER }, invalid],
			[own.id, { configurationRevision: 2, model: null }, stale],
			[newId(), { model: null }, stale],
			[foreign, { model: null }, stale],
		] as const)
			expect(change(id, changes), JSON.stringify(changes)).toEqual(answer);
		expect(list()).toEqual([{ ...own, credentialRef: expect.any(String) }, messages]);
		expect(changed).not.toHaveBeenCalled();

		f.session.store.write((tx) => records.setState(tx, native.owner(f.native), own.id, "removing"));
		expect(change(own.id, { model: null })).toEqual(stale);
		expect(left(own.id)).toEqual(["removing", 1]);
	});

	it("lets one of two changes to the same revision through", async () => {
		const { f, admin, add, list } = await hub();
		const { id } = add();
		const second = await confirmed(f, "desktop");
		const change = (device: TestDevice, model: string) =>
			admin.change(device.peer, id, { configurationRevision: 1, model }).outcome;
		expect([change(f.device, "one"), change(second, "two")]).toEqual(["saved", "stale"]);
		expect(list()).toMatchObject([{ model: "one", configurationRevision: 2 }]);
	});
});

describe("removing a provider", () => {
	it("stops it at once and deletes it with its key when every kind is done", async () => {
		const { f, admin, add, key, left, lifecycle, changed, audited } = await hub();
		const { id } = add();
		const other = add();
		key(id);
		key(other.id);
		const answers = [deferred<string | undefined>(), deferred<string | undefined>()];
		let asked = 0;
		lifecycle.registerBeforeRemove("example-kind", () => answers[asked++]?.promise);
		const removing = admin.remove(f.device.peer, id);
		expect(left(id)).toEqual(["removing", 1]);
		expect(changed.mock.calls).toEqual([[id]]);
		expect(
			admin.change(f.device.peer, id, { configurationRevision: 1, model: "dytest-other" }),
		).toEqual(stale);
		// A second request, from here or another device, waits for the same answers.
		const second = admin.remove(f.device.peer, id);
		await settled();
		expect(left(id)).toEqual(["removing", 1]);
		answers[0]?.resolve("revoke-unconfirmed");
		expect(await removing).toEqual(removed("revoke-unconfirmed"));
		expect(await second).toEqual(removed("revoke-unconfirmed"));
		expect(asked).toBe(1);
		expect(left(id)).toEqual([undefined, 0]);
		expect(left(other.id)).toEqual(["enabled", 1]);
		expect(audited().slice(-3)).toEqual(
			["ai_instance.removing", "credential.purged", "ai_instance.removed"].map((action) => ({
				action,
				actor_id: native.idOf(f.device),
			})),
		);

		// For a device that never got the answer.
		expect(await admin.remove(f.device.peer, id)).toEqual(removed("revoke-unconfirmed"));
		expect(asked).toBe(1);
		expect(await admin.remove(f.device.peer, newId())).toEqual(stale);
		expect(changed.mock.calls.flat()).not.toContain(other.id);
	});

	it("keeps it out of use after a refusal, until a later request succeeds", async () => {
		const { f, admin, add, key, left, lifecycle } = await hub();
		const { id } = add();
		key(id);
		let refuses = true;
		lifecycle.registerBeforeRemove("example-kind", () => {
			if (refuses) throw new Error("DYTEST-secret");
			return "revoked";
		});
		for (let attempt = 0; attempt < 2; attempt++) {
			const failure = await admin.remove(f.device.peer, id).catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(InstanceLifecycleError);
			expect(String(failure)).not.toContain("DYTEST-secret");
			expect(left(id)).toEqual(["removing", 1]);
		}
		refuses = false;
		expect(await admin.remove(f.device.peer, id)).toEqual(removed("revoked"));
		expect(left(id)).toEqual([undefined, 0]);
	});

	it("deletes in one transaction what else belongs to it, or nothing", async () => {
		const { f, admin, add, key, left } = await hub();
		const instances = nativeAiInstances(f.session);
		const { id } = add();
		// Stands for a record that another part of the hub keeps about the first one.
		const other = add();
		for (const target of [id, other.id]) key(target);
		const seen: unknown[] = [];
		const answers: (() => unknown)[] = [
			() => {
				throw new Error("DYTEST not now");
			},
			async () => undefined,
			() => undefined,
		];
		instances.registerRemoval((tx, instance, actor) => {
			tx.run("DELETE FROM main.credentials WHERE owner_id=?", [other.id]);
			seen.push([instance.id, instance.state, actor]);
			return answers.shift()?.() as undefined;
		});
		await expect(admin.remove(f.device.peer, id)).rejects.toThrow("DYTEST not now");
		await expect(admin.remove(f.device.peer, id)).rejects.toMatchObject({
			code: "AI_INSTANCE_UNAVAILABLE",
		});
		expect([left(id), left(other.id)]).toEqual([
			["removing", 1],
			["enabled", 1],
		]);
		expect(await admin.remove(f.device.peer, id)).toEqual(removed());
		expect([left(id), left(other.id)]).toEqual([
			[undefined, 0],
			["enabled", 0],
		]);
		const actor = { kind: "device", id: native.idOf(f.device) };
		expect(seen).toEqual(Array(3).fill([id, "removing", actor]));
	});

	it("keeps the notices of the newest removals only", async () => {
		const { f, admin, add, lifecycle } = await hub();
		lifecycle.registerBeforeRemove("example-kind", () => "revoked");
		const ids: string[] = [];
		for (let index = 0; index < 33; index++) {
			const { id } = add();
			ids.push(id);
			await admin.remove(f.device.peer, id);
		}
		const [oldest = "", next = ""] = ids;
		expect(await admin.remove(f.device.peer, oldest)).toEqual(stale);
		expect(await admin.remove(f.device.peer, next)).toEqual(removed("revoked"));
	});
});

describe("the right to all of this", () => {
	it("is the admin right of a confirmed device, whatever it asks for", async () => {
		const { f, admin, add, key, left, list, changed } = await hub();
		const { id } = add();
		key(id);
		const phone = await confirmed(f, "mobile");
		const revoked = await confirmed(f, "desktop");
		await revoke(f, revoked);
		const waiting = await f.candidate();
		for (const { peer } of [phone, revoked, waiting])
			for (const target of [id, newId()]) {
				expect(denial(() => admin.create(peer, OWN))).not.toBe("none");
				expect(
					denial(() => admin.change(peer, target, { configurationRevision: 1, model: null })),
				).not.toBe("none");
				await expect(admin.remove(peer, target)).rejects.toBeInstanceOf(AuthzError);
			}
		expect(list()).toHaveLength(1);
		expect(left(id)).toEqual(["enabled", 1]);
		expect(changed).not.toHaveBeenCalled();
	});

	it("is asked for again after the write, so nobody saves a change that takes it away", async () => {
		const { f, admin, add, list, changed } = await hub();
		const { id } = add();
		const before = list();
		nativeAiInstances(f.session).registerChange((tx) => void demoteIn(tx, f.device));
		const change = (changes: Omit<ProviderChange, "configurationRevision">) =>
			admin.change(f.device.peer, id, { configurationRevision: 1, ...changes });
		expect(denial(() => change({ training: "may-train" }))).toBe("CAPABILITY_MISSING");
		expect(list()).toEqual(before);
		expect(changed).not.toHaveBeenCalled();
		// The device has kept its right along with everything else.
		expect(change({ model: null }).outcome).toBe("saved");
	});

	it("holds for a removal that outlasts the connection of its device", async () => {
		const { f, admin, add, key, left, lifecycle } = await hub();
		const desktop = await confirmed(f, "desktop");
		const { id } = add();
		key(id);
		const answer = deferred<string>();
		let asked = 0;
		lifecycle.registerBeforeRemove("example-kind", () => {
			asked++;
			return answer.promise;
		});
		const removing = admin.remove(desktop.peer, id);
		await disconnect(f, desktop);
		expect(left(id)).toEqual(["removing", 1]);
		answer.resolve("revoke-unconfirmed");
		expect(await removing).toEqual(removed("revoke-unconfirmed"));
		expect(left(id)).toEqual([undefined, 0]);
		// Back on a new connection, the device gets what it never saw.
		const back = await native.device(f.native, desktop);
		expect(await admin.remove(back.peer, id)).toEqual(removed("revoke-unconfirmed"));
		expect(asked).toBe(1);
	});

	it.each<[string, (f: ServiceFixture, device: TestDevice) => unknown, string]>([
		["a revoked device", revoke, "DEVICE_REVOKED"],
		["a device that is no admin any more", demote, "CAPABILITY_MISSING"],
	])("is needed again after the wait of a removal, so %s finishes none", async (_, lose, code) => {
		const { f, admin, add, key, left, lifecycle } = await hub();
		const desktop = await confirmed(f, "desktop");
		const { id } = add();
		key(id);
		const answer = deferred<undefined>();
		lifecycle.registerBeforeRemove("example-kind", () => answer.promise);
		const removing = admin.remove(desktop.peer, id);
		await disconnect(f, desktop);
		await lose(f, desktop);
		answer.resolve(undefined);
		await expect(removing).rejects.toMatchObject({ code });
		expect(left(id)).toEqual(["removing", 1]);
		expect(await admin.remove(f.device.peer, id)).toEqual(removed());
	});

	it("lets another device finish the removal that both waited for, with all it has to say", async () => {
		const { f, admin, add, key, left, lifecycle } = await hub();
		const desktop = await confirmed(f, "desktop");
		const { id } = add();
		key(id);
		const answer = deferred<string>();
		const finish = vi.fn(() => answer.promise);
		lifecycle.registerBeforeRemove("example-kind", finish);
		const refused = admin.remove(desktop.peer, id);
		const finished = admin.remove(f.device.peer, id);
		await revoke(f, desktop);
		answer.resolve("revoke-unconfirmed");
		await expect(refused).rejects.toMatchObject({ code: "DEVICE_REVOKED" });
		expect(await finished).toEqual(removed("revoke-unconfirmed"));
		expect(left(id)).toEqual([undefined, 0]);
		expect(finish).toHaveBeenCalledOnce();
	});

	it("belongs to the hub's owner alone, during a removal and for its notices", async () => {
		const { f, admin, add, key, left, lifecycle } = await hub();
		const [gone, going] = [add(), add()];
		key(going.id);
		const answer = deferred<string>();
		lifecycle.registerBeforeRemove("example-kind", (id) =>
			id === going.id ? answer.promise : "revoked",
		);
		expect(await admin.remove(f.device.peer, gone.id)).toEqual(removed("revoked"));
		const removing = admin.remove(f.device.peer, going.id);
		// A hub never changes its owner, so the file is changed behind its back.
		const next = newId();
		tamper(
			f,
			`DROP TRIGGER device_authority_forward; DROP TRIGGER devices_forward;
			INSERT INTO users(id,created_at) VALUES('${next}',1);
			UPDATE device_authority SET owner_user_id='${next}'; UPDATE devices SET user_id='${next}'`,
		);
		answer.resolve("revoked");
		await expect(removing).rejects.toMatchObject({ code: "AI_INSTANCE_UNAVAILABLE" });
		expect(left(going.id)).toEqual(["removing", 1]);
		expect(await admin.remove(f.device.peer, gone.id)).toEqual(stale);
	});

	it("doesn't turn a saved change into a failure when the approvals are already closed", async () => {
		const { f, admin, add, changed } = await hub();
		const { id } = add();
		changed.mockImplementation(() => {
			throw new Error("DYTEST closed");
		});
		expect(admin.change(f.device.peer, id, { configurationRevision: 1, model: null }).outcome).toBe(
			"saved",
		);
		expect((await admin.remove(f.device.peer, id)).outcome).toBe("removed");
	});
});
