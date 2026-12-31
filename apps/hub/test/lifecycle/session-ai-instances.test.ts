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
import { noteModule } from "./composition-helpers.ts";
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
	let answer: () => string | Promise<string> = () => {
		throw new Error("DYTEST-PRIVATE");
	};
	const { composition } = noteModule(f, {
		credentialKinds: kinds,
		compose({ lifecycle }) {
			lifecycle.registerBeforeRemove("example-kind", (instance) => {
				asked.push(instance);
				return answer();
			});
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
	expect(await remove(owner, id, allow)).toEqual(["example-notice"]);
	expect(stored()).toEqual([]);
	expect(store.read((db) => db.all("SELECT id FROM main.credentials"))).toEqual([]);
	expect(asked).toEqual([id, id]);

	// The session closes, whether or not the module ever answers.
	const last = create();
	answer = () => new Promise(() => {});
	const removing = remove(owner, last, allow).catch((error: unknown) => error);
	await session.close();
	expect(await removing).toMatchObject({ code: "AI_INSTANCE_UNAVAILABLE" });
	expect(asked).toEqual([id, id, last]);
});
