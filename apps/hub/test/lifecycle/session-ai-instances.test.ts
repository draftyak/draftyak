import { afterEach, beforeEach, expect, it } from "vitest";
import type { AiInstance } from "../../src/ai/instances/store.ts";
import { CredentialVault } from "../../src/credentials/vault.ts";
import { newId } from "../../src/kernel/ids.ts";
import { nativeAiInstances } from "../../src/lifecycle/session.ts";
import type { SqlReader } from "../../src/store/store.ts";
import {
	COMPOSED,
	composedProfiles,
	hosted,
	refusal as instanceRefusal,
	local,
} from "../ai-providers/instances-fixture.ts";
import {
	example,
	exampleKinds,
	exampleValue,
	fakeClock,
	keyValue,
	provider,
} from "../credentials/helpers.ts";
import { addNote, noteModule, notes } from "./composition-helpers.ts";
import { refusalNow, type SessionFixture, sessionFixture } from "./session-helpers.ts";

let f: SessionFixture;
beforeEach(() => {
	f = sessionFixture("draftyak-session-instances-");
});
afterEach(() => f.remove());

const allow = (): void => undefined;

it("gives an original session one store of provider instances, and nothing else one", async () => {
	const session = await f.open();
	const instances = nativeAiInstances(session);
	expect(nativeAiInstances(session)).toBe(instances);
	for (const part of [instances, instances.records, instances.lifecycle])
		expect(Object.isFrozen(part)).toBe(true);
	// The one way to delete an instance waits for its credential kinds first.
	expect(Object.keys(instances.records)).not.toContain("remove");
	expect(Object.keys(instances.lifecycle)).not.toContain("beforeRemove");
	for (const foreign of [
		undefined,
		{},
		{ ...session },
		Object.create(session),
		new Proxy(session, {}),
	])
		expect(refusalNow(() => nativeAiInstances(foreign)).code).toBe("SESSION_UNAVAILABLE");
});

it("closes the store with its session, and the next one can finish a removal", async () => {
	const time = fakeClock();
	const { clock } = time;
	const masterKey = f.key();
	const first = await f.open({ clock, masterKey });
	const owner = newId();
	const { records, lifecycle, remove } = nativeAiInstances(first);
	const create = (input: ReturnType<typeof local>): string => {
		time.advance(1);
		return first.store.write((tx) => records.create(tx, owner, input)).id;
	};
	first.store.write((tx) => tx.run("INSERT INTO main.users(id,created_at) VALUES(?,1)", [owner]));
	const going = create(hosted()),
		kept = create(local({ training: "no-train" }));
	const vault = new CredentialVault(first.store, first.audit, masterKey, clock);
	first.store.write((tx) => vault.createInTransaction(tx, provider(going), keyValue()));
	vault.destroy();
	lifecycle.registerBeforeRemove("silent-kind", () => new Promise(() => {}));
	const removing = remove(owner, going, allow).catch((error: unknown) => error);
	// Neither the kind nor the clock moves, and the session closes all the same.
	await first.close();
	expect(await removing).toMatchObject({ code: "AI_INSTANCE_UNAVAILABLE" });
	expect(refusalNow(() => nativeAiInstances(first)).code).toBe("SESSION_UNAVAILABLE");
	expect(instanceRefusal(() => records.list({} as SqlReader, owner))).toBe(
		"AI_INSTANCE_UNAVAILABLE",
	);

	const second = await f.open({ clock });
	const next = nativeAiInstances(second);
	const stored = () =>
		second.store.read((db) =>
			next.records
				.list(db, owner)
				.map(({ id, state, credentialRef }) => ({ id, state, keyed: credentialRef !== null })),
		);
	const rest = { id: kept, state: "enabled", keyed: false };
	expect(stored()).toEqual([{ id: going, state: "removing", keyed: true }, rest]);
	expect(await next.remove(owner, going, allow)).toEqual([]);
	expect(stored()).toEqual([rest]);
	expect(second.store.read((db) => db.all("SELECT id FROM main.credentials"))).toEqual([]);
	second.store.read((db) => second.audit.verify(db));
});

it("follows a composed module's profiles, credential kinds and callbacks", async () => {
	const { kinds } = exampleKinds("example-kind", ["responses-plan-v1"]);
	const asked: unknown[] = [];
	let answer: (signal?: AbortSignal) => string | Promise<string> = () => {
		throw new Error("DYTEST-PRIVATE");
	};
	const first = ["other-notice"];
	const { composition } = noteModule(f, {
		credentialKinds: kinds,
		compose({ lifecycle }) {
			lifecycle.registerBeforeRemove("example-kind", (instance, signal) => {
				asked.push(instance);
				return answer(signal);
			});
			lifecycle.registerBeforeRemove("other-kind", () => first.shift());
			lifecycle.registerInstanceHosts("example-kind", () => ["auth.example.com"]);
		},
		answer: (composed) => ({ ...composed, registry: composedProfiles(COMPOSED) }),
	});
	const session = await f.open({ composition });
	const { records, destinations, remove } = nativeAiInstances(session);
	const { store } = session;
	const owner = newId();
	store.write((tx) => tx.run("INSERT INTO main.users(id,created_at) VALUES(?,1)", [owner]));
	const create = () =>
		store.write((tx) =>
			records.create(
				tx,
				owner,
				hosted({ profile: "responses-plan-v1", endpoint: COMPOSED, model: "dytest-model" }),
			),
		).id;
	const id = create();
	const reference = store.write((tx) =>
		session.composition?.vault.createInTransaction(tx, example(id), exampleValue()),
	);
	const stored = () => store.read((db) => records.list(db, owner));
	expect(store.read((db) => records.forDrafting(db, owner, id)).credential).toEqual({
		reference,
		binding: example(id),
	});
	expect(await destinations(stored()[0] as AiInstance)).toEqual({
		pluginEgress: ["composed.example.com"],
		instanceHosts: ["auth.example.com"],
	});

	await expect(remove(owner, id, allow)).rejects.toMatchObject({
		failures: [{ kind: "example-kind", code: "callback-rejected" }],
	});
	expect(stored()).toMatchObject([{ id, state: "removing", credentialRef: reference }]);
	answer = () => "example-notice";
	expect(await remove(owner, id, allow)).toEqual(["other-notice", "example-notice"]);
	expect(stored()).toEqual([]);
	expect(store.read((db) => db.all("SELECT id FROM main.credentials"))).toEqual([]);
	expect(asked).toEqual([id, id]);

	// The session closes, whether or not the module ever answers.
	const last = create();
	const signals: (AbortSignal | undefined)[] = [];
	answer = (signal) => {
		signals.push(signal);
		return new Promise(() => {});
	};
	const removing = remove(owner, last, allow).catch((error: unknown) => error);
	expect(signals.map((signal) => signal?.aborted)).toEqual([false]);
	await session.close();
	expect(signals.map((signal) => signal?.aborted)).toEqual([true]);
	expect(await removing).toMatchObject({ code: "AI_INSTANCE_UNAVAILABLE" });
	expect(asked).toEqual([id, id, last]);
});

it.each<[string, boolean, object]>([
	["another callback refused", false, { failures: [{ kind: "other-kind" }] }],
	["the hub closed during the wait", true, { code: "AI_INSTANCE_UNAVAILABLE" }],
])("shows after a restart what the module noted when %s", async (_name, waits, refused) => {
	let refuses = !waits;
	const composition = () =>
		noteModule(f, {
			compose({ lifecycle, store }) {
				lifecycle.registerBeforeRemove("example-kind", (instance, signal) => {
					const known = store.read(notes).includes(instance);
					// Before the wait, so that the note is there however the wait ends.
					if (!known) addNote({ store }, instance);
					if (known || !waits) return "revoke-unconfirmed";
					return new Promise((resolve) => {
						signal?.addEventListener("abort", () => resolve("revoke-unconfirmed"));
					});
				});
				lifecycle.registerBeforeRemove("other-kind", () => {
					if (refuses) throw new Error("DYTEST-PRIVATE");
					return undefined;
				});
			},
		}).composition;
	const first = await f.open({ composition: composition() });
	const { records, remove } = nativeAiInstances(first);
	const owner = newId();
	first.store.write((tx) => tx.run("INSERT INTO main.users(id,created_at) VALUES(?,1)", [owner]));
	const { id } = first.store.write((tx) => records.create(tx, owner, hosted()));
	const removing = remove(owner, id, allow).catch((error: unknown) => error);
	if (!waits) await removing;
	await first.close();
	expect(await removing).toMatchObject(refused);

	refuses = false;
	const second = await f.open({ composition: composition() });
	const next = nativeAiInstances(second);
	const states = () =>
		second.store.read((db) => next.records.list(db, owner).map(({ state }) => state));
	expect(states()).toEqual(["removing"]);
	expect(await next.remove(owner, id, allow)).toEqual(["revoke-unconfirmed"]);
	expect(states()).toEqual([]);
});
