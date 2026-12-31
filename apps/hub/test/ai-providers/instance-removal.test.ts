import type { Ulid } from "@draftyak/protocol/scalars";
import { afterEach, describe, expect, it } from "vitest";
import {
	createInstanceLifecycleRegistry,
	InstanceLifecycleError,
	registerBeforeRemove,
	registerInstanceHosts,
} from "../../src/ai/instances/lifecycle.ts";
import { createNativeAiInstancesHandle } from "../../src/ai/instances/service.ts";
import type { AiInstance } from "../../src/ai/instances/store.ts";
import { CredentialKindRegistry } from "../../src/credentials/registry.ts";
import { newId } from "../../src/kernel/ids.ts";
import { deferred } from "../credentials/helpers.ts";
import {
	configuration,
	connect,
	hosted,
	type InstancesFixture,
	instancesFixture,
	local,
	refusal,
} from "./instances-fixture.ts";

const open: InstancesFixture[] = [];
async function fixture(): Promise<InstancesFixture> {
	const f = await instancesFixture();
	open.push(f);
	return f;
}
afterEach(() => {
	for (const f of open.splice(0)) f.close();
});

const read = (f: InstancesFixture, id: string): AiInstance | undefined =>
	f.store.read((db) => f.instances.find(db, id));
const draftable = (f: InstancesFixture, owner: string, id: string) =>
	f.store.read((db) => f.instances.forDrafting(db, owner, id));
const credentials = (f: InstancesFixture, id: string): number =>
	f.store.read((db) => db.all("SELECT id FROM main.credentials WHERE owner_id=?", [id])).length;
/** The instances of one open session and its module. `end` closes the session without telling them. */
function service(f: InstancesFixture, lifecycle = createInstanceLifecycleRegistry<Ulid>()) {
	let ended = false;
	const handle = createNativeAiInstancesHandle({
		admitted: () => {
			if (ended) throw new Error("DYTEST session ended");
			return { store: f.store, audit: f.audit };
		},
		masterKey: f.key,
		clock: f.clock.clock,
		module: { profiles: f.profiles, credentialKinds: new CredentialKindRegistry(), lifecycle },
	});
	return {
		handle,
		lifecycle,
		instances: handle.get(),
		end: () => {
			ended = true;
		},
	};
}

describe("the hosts of an instance", () => {
	it("are its server's and those its credential kinds call", async () => {
		const f = await fixture();
		const { handle, instances, lifecycle } = service(f);
		const id = f.create(f.user(), hosted());
		lifecycle.registerInstanceHosts("example-kind", (instance) =>
			instance === id ? ["auth.example.com", "device.example.com"] : [],
		);
		expect(await instances.destinations(read(f, id) as AiInstance)).toEqual({
			pluginEgress: ["api.anthropic.com"],
			instanceHosts: ["auth.example.com", "device.example.com"],
		});
		const other = read(f, f.create(f.user())) as AiInstance;
		expect(await instances.destinations(other)).toEqual({
			pluginEgress: ["127.0.0.1"],
			instanceHosts: [],
		});
		// Without every kind's answer there is no list, rather than a part of one.
		const forget = lifecycle.registerInstanceHosts("silent-kind", () => new Promise(() => {}));
		const waiting = instances.destinations(other);
		f.clock.advance(15_000);
		await expect(waiting).rejects.toMatchObject({ code: "AI_INSTANCE_UNAVAILABLE" });
		forget();
		lifecycle.registerInstanceHosts("failing-kind", () => {
			throw new Error("DYTEST-secret");
		});
		await expect(instances.destinations(other)).rejects.toThrow("Instance lifecycle hooks failed");
		await handle.close();
	});
});

describe("removing an instance", () => {
	const actor = { kind: "device", id: newId() } as const;
	async function removal(authorize: () => void = () => undefined) {
		const f = await fixture();
		const parts = service(f);
		const owner = f.user();
		const id = f.create(owner);
		connect(f, id);
		const remove = (user = owner, instances = parts.instances) =>
			instances.remove(user, id, authorize, actor);
		/** The state the instance is left in and how many credentials it still has. */
		const left = () => [read(f, id)?.state, credentials(f, id)];
		return { ...parts, f, owner, id, remove, left };
	}
	const audited = (f: InstancesFixture) =>
		f.store.read((db) =>
			db.all<{ action: string; actor_id: string }>(
				"SELECT action,actor_id FROM main.audit_events WHERE action IN('ai_instance.removing','credential.purged','ai_instance.removed') ORDER BY seq",
			),
		);
	const WHOLE = ["ai_instance.removing", "credential.purged", "ai_instance.removed"].map(
		(action) => ({ action, actor_id: actor.id }),
	);
	/** A kind that answers when the test says so. */
	function waiting(lifecycle: ReturnType<typeof createInstanceLifecycleRegistry<Ulid>>) {
		const calls: ReturnType<typeof deferred<string | undefined>>[] = [];
		lifecycle.registerBeforeRemove("slow-kind", () => {
			const call = deferred<string | undefined>();
			calls.push(call);
			return call.promise;
		});
		return calls;
	}
	const settled = () => new Promise((resolve) => setImmediate(resolve));

	it("waits for every credential kind before anything goes, and passes on their notices", async () => {
		const { f, lifecycle, id, remove, left } = await removal();
		const seen: unknown[] = [];
		const calls = waiting(lifecycle);
		lifecycle.registerBeforeRemove("quick-kind", (instance) => {
			seen.push(instance, ...left());
			return undefined;
		});
		const removing = remove();
		expect(seen).toEqual([id, "removing", 1]);
		await settled();
		expect(left()).toEqual(["removing", 1]);
		expect(f.added(() => calls[0]?.resolve("revoke-unconfirmed"))).toEqual([]);
		expect(await removing).toEqual(["revoke-unconfirmed"]);
		expect(left()).toEqual([undefined, 0]);
		expect(audited(f)).toEqual(WHOLE);
	});

	it("keeps the instance out of use after a kind refused, and can be asked for again", async () => {
		const { f, handle, lifecycle, owner, id, remove, left } = await removal();
		let refuses = true;
		const kind = () => {
			if (refuses) throw new Error("DYTEST-secret");
			return "revoked";
		};
		lifecycle.registerBeforeRemove("example-kind", kind);
		for (let attempt = 0; attempt < 2; attempt++) {
			const failure = await remove().catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(InstanceLifecycleError);
			expect(String(failure)).not.toContain("DYTEST-secret");
			expect(left()).toEqual(["removing", 1]);
			expect(refusal(() => draftable(f, owner, id))).toBe("AI_INSTANCE_DISABLED");
		}
		// The next run of the hub finds it as it was left.
		await handle.close();
		await f.restart();
		expect(left()).toEqual(["removing", 1]);
		expect(refusal(() => draftable(f, owner, id))).toBe("AI_INSTANCE_DISABLED");
		refuses = false;
		const next = service(f, lifecycle);
		expect(await remove(owner, next.instances)).toEqual(["revoked"]);
		expect(left()).toEqual([undefined, 0]);
		expect(audited(f)).toEqual(WHOLE);
		await expect(remove(owner, next.instances)).rejects.toMatchObject({
			code: "AI_INSTANCE_NOT_FOUND",
		});
	});

	it("needs the caller's right before the wait and after it", async () => {
		const answers = [false, true, false, true, true];
		const { f, lifecycle, remove, left } = await removal(() => {
			if (!answers.shift()) throw new Error("DYTEST not allowed");
		});
		let asked = 0;
		lifecycle.registerBeforeRemove("example-kind", () => {
			asked++;
			return undefined;
		});
		await expect(remove()).rejects.toThrow("DYTEST not allowed");
		expect([...left(), asked]).toEqual(["enabled", 1, 0]);
		await expect(remove()).rejects.toThrow("DYTEST not allowed");
		expect([...left(), asked]).toEqual(["removing", 1, 1]);
		// Another owner's instance is none, also to somebody who may remove their own.
		await expect(remove(f.user())).rejects.toMatchObject({ code: "AI_INSTANCE_NOT_FOUND" });
		expect([...left(), asked]).toEqual(["removing", 1, 1]);
	});

	it("asks each kind once for two requests at a time, and both get the answer", async () => {
		const { f, lifecycle, remove, left } = await removal();
		const calls = waiting(lifecycle);
		const both = [remove(), remove()];
		await settled();
		expect(calls).toHaveLength(1);
		calls[0]?.reject(new Error("DYTEST-secret"));
		for (const one of await Promise.allSettled(both))
			expect(one).toMatchObject({ status: "rejected", reason: { name: "InstanceLifecycleError" } });
		expect(left()).toEqual(["removing", 1]);
		const again = [remove(), remove(), remove()];
		await settled();
		expect(calls).toHaveLength(2);
		calls[1]?.resolve("revoked");
		expect(await Promise.all(again)).toEqual([["revoked"], ["revoked"], ["revoked"]]);
		expect(left()).toEqual([undefined, 0]);
		expect(audited(f)).toEqual(WHOLE);
	});

	it("asks what was registered for every session as well as the session's own kinds", async () => {
		const { f, instances, lifecycle, id, remove, left } = await removal();
		const calls: ReturnType<typeof deferred<string | undefined>>[] = [];
		const forget = [
			registerBeforeRemove("shared-kind", (instance) => {
				expect(instance).toBe(id);
				const call = deferred<string | undefined>();
				calls.push(call);
				return call.promise;
			}),
			registerInstanceHosts("shared-kind", () => ["shared.example.com"]),
		];
		try {
			let refuses = true;
			lifecycle.registerBeforeRemove("own-kind", () => {
				if (refuses) throw new Error("DYTEST-secret");
				return "own-notice";
			});
			lifecycle.registerInstanceHosts("own-kind", () => ["own.example.com"]);
			expect(await instances.destinations(read(f, id) as AiInstance)).toEqual({
				pluginEgress: ["127.0.0.1"],
				instanceHosts: ["shared.example.com", "own.example.com"],
			});
			// A failure on either side waits for the other one, and loses nothing of its answer.
			let failure: unknown;
			const removing = remove().catch((error: unknown) => {
				failure = error;
			});
			await settled();
			expect(failure).toBeUndefined();
			calls[0]?.resolve("revoke-unconfirmed");
			await removing;
			const own = { kind: "own-kind", code: "callback-rejected" };
			expect(failure).toMatchObject({ failures: [own], notices: ["revoke-unconfirmed"] });
			expect(left()).toEqual(["removing", 1]);
			const again = remove();
			calls[1]?.reject(new Error("DYTEST-secret"));
			await expect(again).rejects.toMatchObject({
				failures: [{ ...own, kind: "shared-kind" }, own],
				notices: [],
			});
			expect(left()).toEqual(["removing", 1]);
			refuses = false;
			const last = remove();
			calls[2]?.resolve("revoked");
			// With what the first try found out, although the kind had no more to say about it.
			expect(await last).toEqual(["revoke-unconfirmed", "own-notice", "revoked"]);
			expect(left()).toEqual([undefined, 0]);
		} finally {
			for (const undo of forget) undo();
		}
	});

	it("notices a kind that is registered while any other still works", async () => {
		const { f, instances, lifecycle, id, remove, left } = await removal();
		const shared = { registerBeforeRemove, registerInstanceHosts };
		const changed = { failures: [{ kind: null, code: "registrations-changed" }] };
		for (const [working, late] of [
			[shared, lifecycle],
			[lifecycle, shared],
		] as const) {
			const notice = deferred<string | undefined>(),
				hosts = deferred<readonly string[]>();
			const forget = [
				working.registerBeforeRemove("slow-kind", () => notice.promise),
				working.registerInstanceHosts("slow-kind", () => hosts.promise),
			];
			try {
				const ends = Promise.allSettled([
					remove(),
					instances.destinations(read(f, id) as AiInstance),
				]);
				await settled();
				forget.push(
					late.registerBeforeRemove("late-kind", () => undefined),
					late.registerInstanceHosts("late-kind", () => []),
				);
				notice.resolve("revoked");
				hosts.resolve([]);
				for (const one of await ends)
					expect(one).toMatchObject({ status: "rejected", reason: changed });
				expect(left()).toEqual(["removing", 1]);
			} finally {
				for (const undo of forget) undo();
			}
		}
		// Both tries had this answer already when they were refused.
		expect(await remove()).toEqual(["revoked"]);
		expect(left()).toEqual([undefined, 0]);
	});

	it("gives a kind 15 seconds, and a late answer deletes nothing but is kept", async () => {
		const { f, lifecycle, owner, id, remove, left } = await removal();
		const calls = waiting(lifecycle);
		let failure: unknown;
		const removing = remove().catch((error: unknown) => {
			failure = error;
		});
		f.clock.advance(14_999);
		await settled();
		expect(failure).toBeUndefined();
		f.clock.advance(1);
		await removing;
		expect(failure).toMatchObject({ code: "AI_INSTANCE_UNAVAILABLE" });
		expect(left()).toEqual(["removing", 1]);
		expect(refusal(() => draftable(f, owner, id))).toBe("AI_INSTANCE_DISABLED");
		calls[0]?.resolve("late");
		await settled();
		expect(left()).toEqual(["removing", 1]);
		const again = remove();
		calls[1]?.resolve(undefined);
		expect(await again).toEqual(["late"]);
		expect(left()).toEqual([undefined, 0]);
		expect(f.clock.waits.size).toBe(0);
	});

	describe("a notice of a try that deleted nothing", () => {
		const REFUSED = { code: "AI_INSTANCE_UNAVAILABLE" };
		/** A kind that says once what it couldn't confirm, and is done with the instance from then on. */
		const once = (notice: string) => {
			const answers = [notice];
			return () => answers.shift();
		};

		it("is there for the next one when another kind never answered", async () => {
			const { f, lifecycle, remove, left } = await removal();
			lifecycle.registerBeforeRemove("example-kind", once("revoke-unconfirmed"));
			const calls = waiting(lifecycle);
			const removing = expect(remove()).rejects.toMatchObject(REFUSED);
			f.clock.advance(15_000);
			await removing;
			expect(left()).toEqual(["removing", 1]);
			const again = remove();
			calls[1]?.resolve("revoked");
			expect(await again).toEqual(["revoke-unconfirmed", "revoked"]);
			expect(left()).toEqual([undefined, 0]);
		});

		it("is there for one that began while the last call was still running", async () => {
			const { f, lifecycle, remove, left } = await removal();
			const calls = waiting(lifecycle);
			const removing = expect(remove()).rejects.toMatchObject(REFUSED);
			f.clock.advance(15_000);
			await removing;
			const again = [remove(), remove()];
			await settled();
			expect(calls).toHaveLength(2);
			calls[0]?.resolve("revoke-unconfirmed");
			await settled();
			expect(left()).toEqual(["removing", 1]);
			calls[1]?.resolve(undefined);
			expect(await Promise.all(again)).toEqual([["revoke-unconfirmed"], ["revoke-unconfirmed"]]);
			expect(left()).toEqual([undefined, 0]);
		});

		it("is there for the next one when another kind refused", async () => {
			const { lifecycle, remove, left } = await removal();
			lifecycle.registerBeforeRemove("example-kind", once("revoke-unconfirmed"));
			let refuses = true;
			lifecycle.registerBeforeRemove("other-kind", () => {
				if (refuses) throw new Error("DYTEST-secret");
				return undefined;
			});
			for (const notices of [["revoke-unconfirmed"], []])
				await expect(remove()).rejects.toMatchObject({
					failures: [{ kind: "other-kind", code: "callback-rejected" }],
					notices,
				});
			refuses = false;
			expect(await remove()).toEqual(["revoke-unconfirmed"]);
			expect(left()).toEqual([undefined, 0]);
		});

		it("is there for the next one when the caller lost the right during the wait", async () => {
			const answers = [true, false, true, true];
			const { lifecycle, remove, left } = await removal(() => {
				if (!answers.shift()) throw new Error("DYTEST not allowed");
			});
			lifecycle.registerBeforeRemove("example-kind", once("revoke-unconfirmed"));
			await expect(remove()).rejects.toThrow("DYTEST not allowed");
			expect(left()).toEqual(["removing", 1]);
			expect(await remove()).toEqual(["revoke-unconfirmed"]);
			expect(left()).toEqual([undefined, 0]);
		});

		it("belongs to its own instance, and 32 of them are kept", async () => {
			const { f, lifecycle, owner, id, remove, instances } = await removal();
			const other = f.create(owner);
			let tries = 0;
			lifecycle.registerBeforeRemove("example-kind", (instance) =>
				instance === id ? `notice-${++tries}` : undefined,
			);
			let refuses = true;
			lifecycle.registerBeforeRemove("other-kind", () => {
				if (refuses) throw new Error("DYTEST-secret");
				return undefined;
			});
			for (let attempt = 0; attempt < 40; attempt++)
				await expect(remove()).rejects.toBeInstanceOf(InstanceLifecycleError);
			await expect(instances.remove(owner, other, () => undefined)).rejects.toBeInstanceOf(
				InstanceLifecycleError,
			);
			refuses = false;
			expect(await instances.remove(owner, other, () => undefined)).toEqual([]);
			expect(await remove()).toEqual(
				Array.from({ length: 32 }, (_, index) => `notice-${index + 1}`),
			);
		});

		it("ends with the session, and the next one has what a kind says again", async () => {
			const { f, handle, lifecycle, owner, remove, left } = await removal();
			lifecycle.registerBeforeRemove("example-kind", once("said-once"));
			lifecycle.registerBeforeRemove("steady-kind", () => "revoke-unconfirmed");
			const calls = waiting(lifecycle);
			const removing = expect(remove()).rejects.toMatchObject(REFUSED);
			await handle.close();
			await removing;
			calls[0]?.resolve("late");
			await settled();
			await expect(remove()).rejects.toMatchObject(REFUSED);
			await f.restart();
			const again = remove(owner, service(f, lifecycle).instances);
			calls[1]?.resolve("revoked");
			expect(await again).toEqual(["revoke-unconfirmed", "revoked"]);
			expect(left()).toEqual([undefined, 0]);
		});
	});

	it("tells a kind when nobody waits for it any more, and keeps what it says then", async () => {
		const { f, handle, instances, lifecycle, owner, id, remove } = await removal();
		const signals: (AbortSignal | undefined)[] = [];
		const answers = ["revoke-unconfirmed", undefined];
		lifecycle.registerBeforeRemove("patient-kind", (instance, signal) => {
			signals.push(signal);
			if (instance === id && signals.length > 1) return undefined;
			return new Promise((resolve) => {
				signal?.addEventListener("abort", () => resolve(answers.shift()));
			});
		});
		const aborted = () => signals.map((signal) => signal?.aborted);
		const refused = { code: "AI_INSTANCE_UNAVAILABLE" };
		const first = expect(remove()).rejects.toMatchObject(refused);
		f.clock.advance(14_999);
		expect(aborted()).toEqual([false]);
		f.clock.advance(1);
		await first;
		expect(aborted()).toEqual([true]);
		expect(await remove()).toEqual(["revoke-unconfirmed"]);

		const last = instances.remove(owner, f.create(owner), () => undefined);
		const ended = expect(last).rejects.toMatchObject(refused);
		expect(aborted()).toEqual([true, false, false]);
		await handle.close();
		await ended;
		expect(aborted()).toEqual([true, false, true]);
	});

	it("ends with its session, whose close waits for no kind", async () => {
		const { f, handle, instances, lifecycle, owner, id, remove, left } = await removal();
		const calls = waiting(lifecycle);
		const removing = remove();
		const hosts = lifecycle.registerInstanceHosts("silent-kind", () => new Promise(() => {}));
		const instance = read(f, id) as AiInstance;
		const listing = instances.destinations(instance);
		const ends = Promise.allSettled([removing, listing]);
		await handle.close();
		for (const one of await ends)
			expect(one).toMatchObject({
				status: "rejected",
				reason: { name: "AiInstanceError", code: "AI_INSTANCE_UNAVAILABLE" },
			});
		hosts();
		const entries = f.added(() => calls[0]?.resolve("late"));
		await settled();
		expect(entries).toEqual([]);
		expect(left()).toEqual(["removing", 1]);
		expect(f.clock.waits.size).toBe(0);

		const { records } = instances;
		f.store.write((tx) => {
			for (const use of [
				() => handle.get(),
				() => records.list(tx, owner),
				() => records.get(tx, owner, id),
				() => records.find(tx, id),
				() => records.forDrafting(tx, owner, id),
				() => records.create(tx, owner, local()),
				() => records.configure(tx, owner, id, 1, configuration(local())),
				() => records.setState(tx, owner, id, "disabled"),
				() => instances.lifecycle.registerBeforeRemove("late-kind", () => undefined),
				() => instances.lifecycle.registerInstanceHosts("late-kind", () => []),
				() => instances.registerRemoval(() => undefined),
				() => instances.registerChange(() => undefined),
			])
				expect(refusal(use)).toBe("AI_INSTANCE_UNAVAILABLE");
		});
		for (const use of [remove(), instances.destinations(instance)])
			await expect(use).rejects.toMatchObject({ code: "AI_INSTANCE_UNAVAILABLE" });
		expect(calls).toHaveLength(1);
		await handle.close();
	});

	it("takes only an answer that is there for the caller's right", async () => {
		let answer: () => unknown = () => undefined;
		const { remove, left } = await removal(() => answer() as undefined);
		for (const pending of [
			async () => undefined,
			async () => {
				throw new Error("DYTEST not allowed");
			},
		]) {
			answer = pending;
			await expect(remove()).rejects.toMatchObject({ code: "AI_INSTANCE_UNAVAILABLE" });
			expect(left()).toEqual(["enabled", 1]);
		}
		answer = () => ({ deviceId: "DYTEST" });
		expect(await remove()).toEqual([]);
		expect(left()).toEqual([undefined, 0]);
	});

	it("changes nothing once the session has ended, even in the caller's own check", async () => {
		let check: () => void = () => undefined;
		const { lifecycle, end, remove, left } = await removal(() => check());
		let asked = 0;
		lifecycle.registerBeforeRemove("example-kind", () => {
			asked++;
			return undefined;
		});
		check = end;
		await expect(remove()).rejects.toMatchObject({ code: "AI_INSTANCE_UNAVAILABLE" });
		check = () => undefined;
		await expect(remove()).rejects.toMatchObject({ code: "AI_INSTANCE_UNAVAILABLE" });
		expect([...left(), asked]).toEqual(["enabled", 1, 0]);
	});
});
