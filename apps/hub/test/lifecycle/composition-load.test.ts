import { readdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HubCompositionEntry, HubCompositionLoader } from "../../src/kernel/composition.ts";
import { loadHubComposition } from "../../src/lifecycle/composition-load.ts";
import type { SqlReader } from "../../src/store/store.ts";
import { noteModule } from "./composition-helpers.ts";
import { type SessionFixture, sessionFixture } from "./session-helpers.ts";

let f: SessionFixture;
beforeEach(() => {
	f = sessionFixture("draftyak-composition-load-");
});
afterEach(async () => {
	await f.remove();
});

/** Every migration of the module that a store file holds, by its file's name. */
const applied = ({ namespace }: HubCompositionEntry, db: SqlReader): string[] =>
	db
		.all<{ name: string }>(`SELECT name FROM main._migrations_${namespace} ORDER BY name`)
		.map(({ name }) => `${name}.sql`);

it.each<[string, () => HubCompositionLoader]>([
	[
		"a module",
		() => {
			const { composition } = noteModule(f);
			return async () => ({ default: () => composition });
		},
	],
])("one load of %s opens the first session and the next one", async (_, made) => {
	const load = vi.fn(made());
	const composition = await loadHubComposition(load);
	const { entry } = composition;
	const files = readdirSync(entry.migrations).toSorted();
	expect(files).not.toEqual([]);

	for (let opened = 0; opened < 2; opened++) {
		const session = await f.open({ composition });
		expect(session.store.read((db) => applied(entry, db))).toEqual(files);
		await session.close();
	}
	expect(load).toHaveBeenCalledTimes(1);
});
