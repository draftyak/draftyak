import { existsSync } from "node:fs";
import path from "node:path";
import type { Ulid } from "@draftyak/protocol/scalars";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InstanceLookup } from "../../src/ai/instances/lookup.ts";
import type { NewAiInstance } from "../../src/ai/instances/store.ts";
import type { HubCompositionContext } from "../../src/kernel/composition.ts";
import { newId } from "../../src/kernel/ids.ts";
import {
	type HubSession,
	type HubSessionOptions,
	nativeAiInstances,
} from "../../src/lifecycle/session.ts";
import { hosted, signedIn } from "../ai-providers/instances-fixture.ts";
import { example, exampleValue } from "../credentials/helpers.ts";
import { bundle } from "../plugins/installer-fixtures.ts";
import { addNote, type NoteModule, noteModule, notes } from "./composition-helpers.ts";
import { moduleBundle, ownedSession, pins, signInModule } from "./module-plugin-helpers.ts";
import { type SessionFixture, sessionFixture } from "./session-helpers.ts";

let f: SessionFixture;
beforeEach(() => {
	f = sessionFixture("draftyak-session-lookup-");
});
afterEach(() => f.remove());

const plan = moduleBundle("1.0.0");
const own = bundle("ai-messages-api");
const bundles = pins(plan, own);
const FOUND = { name: "DYTEST plan", auth: plan.manifest.auth };
const allow = (): void => undefined;
/** For the plugins, which open by themselves. */
const WAIT = { timeout: 20_000 };

const pluginsOpened = (): boolean => existsSync(path.join(f.folder, "plugins"));
const lookupOf = ({ contexts }: NoteModule): InstanceLookup => {
	expect(contexts).toHaveLength(1);
	return contexts[0]?.lookup as InstanceLookup;
};
const ownerOf = ({ devices }: HubSession): string => devices.currentState().ownerUserId as string;
function create(session: HubSession, input: NewAiInstance, user = ownerOf(session)): Ulid {
	const { records } = nativeAiInstances(session);
	return session.store.write((tx) => records.create(tx, user, input)).id as Ulid;
}
/** What a lookup says: an instance, none, or the code with which it throws. */
const told = (lookup: InstanceLookup, instance: Ulid): unknown => {
	try {
		return lookup(instance);
	} catch (error) {
		return (error as { code?: unknown }).code;
	}
};
async function install(session: HubSession): Promise<void> {
	const registry = await session.plugins();
	for (const { id, archive } of [plan, own]) await registry.stageBundled(id, "1.0.0", archive, 0);
}

it("shows a module the owner's instances that it signs in, and no other", async () => {
	const module = signInModule(f);
	const session = await ownedSession(f, { composition: module.composition, bundles });
	const lookup = lookupOf(module);
	const id = create(session, signedIn()),
		keyed = create(session, hosted());
	await install(session);
	const other = newId();
	session.store.write((tx) => tx.run("INSERT INTO main.users(id,created_at) VALUES(?,1)", [other]));
	const found = lookup(id);
	expect(found).toEqual(FOUND);
	expect([found, found?.auth].every(Object.isFrozen)).toBe(true);
	for (const unknown of [keyed, create(session, signedIn(), other), newId()])
		expect(lookup(unknown)).toBeUndefined();
});

it("opens the plugins of a new hub once the module asks for one of its instances", async () => {
	const module = signInModule(f);
	const session = await ownedSession(f, { composition: module.composition, bundles });
	const lookup = lookupOf(module);
	const id = create(session, signedIn()),
		keyed = create(session, hosted());
	expect(told(lookup, keyed)).toBeUndefined();
	expect(pluginsOpened()).toBe(false);
	expect(told(lookup, id)).toBe("PLUGINS_UNAVAILABLE");
	expect(pluginsOpened()).toBe(true);
	await vi.waitFor(() => expect(told(lookup, id)).toBeUndefined(), WAIT);
	await install(session);
	expect(lookup(id)).toEqual(FOUND);
});

it("opens the plugins with the hub for a module that looks into its store", async () => {
	const first = await ownedSession(f, { bundles: pins(own) });
	await first.close();
	for (const options of [
		{ bundles: pins(own) },
		{ bundles: pins(own), composition: noteModule(f).composition, instanceLookup: () => undefined },
	]) {
		const session = await f.open(options);
		await session.close();
		expect(pluginsOpened()).toBe(false);
	}
	await f.open({ bundles, composition: signInModule(f).composition });
	expect(pluginsOpened()).toBe(true);
});

it("answers from the end of the hub's open until its close", async () => {
	const first = await ownedSession(f, { composition: signInModule(f).composition, bundles });
	const id = create(first, signedIn());
	await install(first);
	await first.close();

	const answers: unknown[] = [];
	const module = signInModule(f, {
		compose: ({ lookup }) => answers.push(told(lookup, id)),
		close: ({ lookup }) => answers.push(told(lookup, id)),
	});
	const session = await f.open({ composition: module.composition, bundles });
	const lookup = lookupOf(module);
	await vi.waitFor(() => expect(told(lookup, id)).toEqual(FOUND), WAIT);
	const closing = session.close();
	answers.push(told(lookup, id));
	await closing;
	answers.push(told(lookup, id));
	expect(answers).toEqual(new Array(4).fill("SESSION_UNAVAILABLE"));
});

it("still finds an instance whose removal a callback holds back, and none that is gone", async () => {
	const seen: unknown[] = [];
	let refuse = true;
	const module = signInModule(f, {
		compose({ lifecycle, lookup }) {
			lifecycle.registerBeforeRemove("example-kind", (instance) => {
				seen.push(told(lookup, instance));
				if (refuse) throw new Error("DYTEST-PRIVATE");
				return "example-notice";
			});
		},
	});
	const session = await ownedSession(f, { composition: module.composition, bundles });
	const lookup = lookupOf(module);
	const id = create(session, signedIn());
	await install(session);
	const { remove } = nativeAiInstances(session);
	await expect(remove(ownerOf(session), id, allow)).rejects.toMatchObject({
		failures: [{ kind: "example-kind", code: "callback-rejected" }],
	});
	expect(lookup(id)).toEqual(FOUND);
	refuse = false;
	expect(await remove(ownerOf(session), id, allow)).toEqual(["example-notice"]);
	expect(seen).toEqual([FOUND, FOUND]);
	expect(lookup(id)).toBeUndefined();
});

it.each<[string, Partial<HubSessionOptions>]>([
	["before the plugins are open", { bundles }],
	["in a hub that has no plugins", {}],
])("lets a module end what its own rows name %s", async (_name, options) => {
	const seen: unknown[] = [];
	const module = signInModule(f, {
		compose({ lifecycle, lookup, store }) {
			lifecycle.registerBeforeRemove("example-kind", (instance) => {
				seen.push([instance, told(lookup, instance)]);
				return store.read(notes).includes(instance) ? "revoke-unconfirmed" : undefined;
			});
		},
	});
	const session = await ownedSession(f, { composition: module.composition, ...options });
	const id = create(session, signedIn()),
		unused = create(session, signedIn()),
		keyed = create(session, hosted());
	const { store, vault } = module.contexts[0] as HubCompositionContext;
	store.write((tx) => vault.createInTransaction(tx, example(id), exampleValue()));
	addNote({ store }, id);
	const { remove, records } = nativeAiInstances(session);
	const owner = ownerOf(session);
	expect(await remove(owner, id, allow)).toEqual(["revoke-unconfirmed"]);
	expect(await remove(owner, unused, allow)).toEqual([]);
	expect(await remove(owner, keyed, allow)).toEqual([]);
	expect(seen).toEqual([
		[id, "PLUGINS_UNAVAILABLE"],
		[unused, "PLUGINS_UNAVAILABLE"],
		[keyed, undefined],
	]);
	expect(store.read((db) => records.list(db, owner))).toEqual([]);
	expect(store.read((db) => db.all("SELECT id FROM main.credentials"))).toEqual([]);
});
