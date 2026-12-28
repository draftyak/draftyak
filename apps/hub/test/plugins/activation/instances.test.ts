import { afterEach, describe, expect, it } from "vitest";
import { advanceEpochForRestore } from "../../../src/identity/devices.ts";
import { newId } from "../../../src/kernel/ids.ts";
import { HUB_NAMESPACES } from "../../../src/kernel/namespaces.ts";
import { PluginActivationError } from "../../../src/plugins/activation/errors.ts";
import {
	activePluginInstance,
	approvedInstance,
	type InstanceApproval,
	isPluginInstanceOn,
	recordInstance,
} from "../../../src/plugins/activation/instances.ts";
import { BUNDLED_PLUGIN_IDS, type BundledPluginId } from "../../../src/plugins/installer/index.ts";
import type { PluginRecord, PluginRegistry } from "../../../src/plugins/registry/index.ts";
import { PLUGIN_ID } from "../../../src/plugins/supervisor/generation.ts";
import type { SqlTransaction } from "../../../src/store/store.ts";
import type { Bundle } from "../installer-fixtures.ts";
import { bundle, fixture, removeFixtures } from "../registry/helpers.ts";
import { outcome, repeatRows } from "./helpers.ts";

type Fixture = Awaited<ReturnType<typeof fixture>>;
const fixtures: Fixture[] = [];
const first = bundle();
const second = bundle("channel-gmail", { version: "1.0.1" });
const slack = bundle("channel-slack");

async function setup(): Promise<{ current: Fixture; registry: PluginRegistry }> {
	const current = await fixture(true, [first, second, slack], {
		pluginactivation: HUB_NAMESPACES.pluginactivation,
	});
	fixtures.push(current);
	return { current, registry: await current.open() };
}
afterEach(async () => {
	for (const current of fixtures.splice(0)) await current.close();
	await removeFixtures();
});

/** Whoever asks by the instance's own id, as a claim does, hears the same. */
const active = ({ native }: Fixture, plugin: BundledPluginId = "channel-gmail") =>
	native.store.read((sql) => {
		const found = activePluginInstance(sql, plugin);
		for (const { id } of sql.all<{ id: string }>(
			"SELECT id FROM main.plugin_instances WHERE plugin_id=?",
			[plugin],
		))
			expect(isPluginInstanceOn(sql, id)).toBe(id === found?.pluginInstanceId);
		return found;
	});

function approval(
	selected: PluginRecord,
	changes: Partial<InstanceApproval> = {},
): InstanceApproval {
	return {
		pluginId: selected.pluginId,
		registryId: selected.id,
		versionId: selected.versionId,
		epoch: selected.epoch,
		generation: selected.generation,
		artifactDigest: "a".repeat(64),
		surfaceDigest: "b".repeat(64),
		reviewDigest: "c".repeat(64),
		operationId: newId(),
		at: Date.now(),
		...changes,
	};
}
/** What an applied approval writes: the registry's next selection and the instance's record. */
async function approve(
	{ database }: Fixture,
	registry: PluginRegistry,
	item: Bundle,
): Promise<{ readonly id: string; readonly selected: PluginRecord }> {
	const candidate = await registry.reserveBundledCandidate(
		item.id,
		item.lock.version,
		item.archive,
		registry.get(item.id)?.generation ?? 0,
	);
	return database.write((scope) => {
		const selected = registry.selectCandidate(scope, candidate);
		return { id: recordInstance(database.sql(scope), approval(selected)), selected };
	});
}
const rows = ({ native }: Fixture) =>
	native.store.read((sql) =>
		sql.all<{ id: string; generation: number }>("SELECT * FROM main.plugin_instances"),
	);

describe("the active instance of a plugin", { concurrent: false }, () => {
	it("exists only once an approval of the selected generation is recorded", async () => {
		const { current, registry } = await setup();
		expect(active(current)).toBeUndefined();
		const candidate = await registry.reserveBundledCandidate(first.id, "1.0.0", first.archive, 0);
		expect(active(current)).toBeUndefined();
		const selected = current.database.write((scope) => registry.selectCandidate(scope, candidate));
		expect(active(current)).toBeUndefined();
		const id = current.native.store.write((sql) => recordInstance(sql, approval(selected)));

		const instance = active(current);
		expect(instance).toEqual({ pluginInstanceId: id, generation: 1 });
		expect(Object.isFrozen(instance)).toBe(true);
		expect(active(current, "channel-slack")).toBeUndefined();
		await current.reopen();
		expect(active(current)).toEqual(instance);
	});

	it("stays the same instance through an upgrade and through switching off and on", async () => {
		const { current, registry } = await setup();
		const { id } = await approve(current, registry, first);
		expect((await approve(current, registry, second)).id).toBe(id);
		expect(active(current)).toEqual({ pluginInstanceId: id, generation: 2 });
		current.database.write((scope) => registry.disable(scope, first.id, 2));
		expect(active(current)).toBeUndefined();
		expect((await approve(current, registry, second)).id).toBe(id);
		expect(active(current)).toEqual({ pluginInstanceId: id, generation: 4 });
		expect((await approve(current, registry, slack)).id).not.toBe(id);
		expect(rows(current)).toHaveLength(2);
	});

	it.each(["disable", "quarantine"] as const)(
		"is gone after %s, also after a restart",
		async (tighten) => {
			const { current, registry } = await setup();
			await approve(current, registry, first);
			current.database.write((scope) => {
				registry[tighten](scope, first.id, 1);
				expect(activePluginInstance(current.database.sql(scope), first.id)).toBeUndefined();
			});
			expect(active(current)).toBeUndefined();
			await current.reopen();
			expect(active(current)).toBeUndefined();
		},
	);

	it("is gone when a version is selected without an approval, even the approved one", async () => {
		const { current, registry } = await setup();
		await approve(current, registry, first);
		current.database.write((scope) => registry.disable(scope, first.id, 1));
		const again = await registry.reserveBundledCandidate(first.id, "1.0.0", first.archive, 2);
		current.database.write((scope) => registry.selectCandidate(scope, again));
		expect(registry.get(first.id)).toMatchObject({ version: "1.0.0", state: "staged" });
		expect(active(current)).toBeUndefined();
		await registry.stageBundled(second.id, "1.0.1", second.archive, 3);
		expect(active(current)).toBeUndefined();
	});

	it("is gone once its record isn't staged, whatever the generation says", async () => {
		const { current, registry } = await setup();
		await approve(current, registry, first);
		current.native.store.write((sql) =>
			sql.run("UPDATE main.plugin_generations SET state='disabled' WHERE plugin_id=?", [first.id]),
		);
		expect(active(current)).toBeUndefined();
	});

	it.each([
		["version", "SET version_id=(SELECT id FROM main.plugin_versions WHERE version='1.0.1')"],
		["generation", "SET generation=generation+1"],
		["epoch", "SET epoch=epoch+1"],
	])("is gone when its record has another %s than the approved one", async (_name, change) => {
		const { current, registry } = await setup();
		await approve(current, registry, first);
		await registry.reserveBundledCandidate(second.id, "1.0.1", second.archive, 1);
		current.native.store.write((sql) => {
			expect(activePluginInstance(sql, first.id)?.generation).toBe(1);
			sql.run(`UPDATE main.plugin_generations ${change} WHERE plugin_id=?`, [first.id]);
			expect(activePluginInstance(sql, first.id)).toBeUndefined();
		});
	});

	it("doesn't survive a restore", async () => {
		const { current, registry } = await setup();
		const { selected } = await approve(current, registry, first);
		const { registry: devices, store } = current.native;
		store.write((sql) => advanceEpochForRestore(devices, sql));
		expect(active(current)).toBeUndefined();
		// Even with an owner again: what was approved before belongs to the earlier epoch.
		store.write((sql) =>
			sql.run("UPDATE main.device_authority SET bootstrap_done=1 WHERE singleton=1"),
		);
		expect(active(current)).toBeUndefined();
		expect(selected.epoch).toBe(0);
	});

	it("is read inside the caller's own transaction", async () => {
		const { current, registry } = await setup();
		const candidate = await registry.reserveBundledCandidate(first.id, "1.0.0", first.archive, 0);
		expect(() =>
			current.database.write((scope) => {
				const sql = current.database.sql(scope);
				const id = recordInstance(sql, approval(registry.selectCandidate(scope, candidate)));
				expect(activePluginInstance(sql, first.id)).toEqual({
					pluginInstanceId: id,
					generation: 1,
				});
				throw new Error("DYTEST undone");
			}),
		).toThrow("DYTEST undone");
		expect(active(current)).toBeUndefined();
	});

	it("is on for no other id than its own", async () => {
		const { current, registry } = await setup();
		const { id, selected } = await approve(current, registry, first);
		const on = (instance: string) =>
			current.native.store.read((sql) => isPluginInstanceOn(sql, instance));
		expect([id, selected.id, newId()].map(on)).toEqual([true, false, false]);
		for (const bad of ["", first.id, `${id}0`, null, 1]) expect(() => on(bad as string)).toThrow();
	});

	it("exists for the bundled plugins only", async () => {
		const { current } = await setup();
		for (const id of [
			"channel-teams",
			"",
			"__proto__",
			"CHANNEL-GMAIL",
			null,
			1,
			["channel-gmail"],
		]) {
			let refusal: unknown;
			try {
				active(current, id as BundledPluginId);
			} catch (error) {
				refusal = error;
			}
			expect(refusal).toBeInstanceOf(PluginActivationError);
			expect(refusal).toMatchObject({ code: "input" });
		}
	});

	it("is never on for another plugin, even with every row of one that is on", async () => {
		const { current, registry } = await setup();
		await approve(current, registry, first);
		const { store } = current.native;
		const bundled = repeatRows(store, first.id, slack.id);
		const unknown = repeatRows(store, first.id, "channel-teams");
		const on = () =>
			[bundled, unknown].map(({ instanceId }) =>
				current.native.store.read((sql) => isPluginInstanceOn(sql, instanceId)),
			);
		expect(active(current, slack.id)?.pluginInstanceId).toBe(bundled.instanceId);
		expect(outcome(() => active(current, "channel-teams" as BundledPluginId))).toEqual({
			code: "input",
		});
		expect(on()).toEqual([true, false]);
		await current.reopen();
		expect(on()).toEqual([true, false]);
	});

	it("carries what the owner approved to the hub's own start check", async () => {
		const { current, registry } = await setup();
		const { id, selected } = await approve(current, registry, first);
		expect(current.native.store.read((sql) => approvedInstance(sql, first.id))).toEqual({
			pluginInstanceId: id,
			generation: 1,
			versionId: selected.versionId,
			epoch: 0,
			artifactDigest: "a".repeat(64),
			surfaceDigest: "b".repeat(64),
		});
	});
});

describe("the instance table", { concurrent: false }, () => {
	const write =
		({ native }: Fixture, work: (sql: SqlTransaction) => unknown) =>
		() =>
			native.store.write((sql) => {
				work(sql);
			});
	/** Inserts a whole row, but for these changes, for a plugin that is selected and not approved. */
	async function inserter(current: Fixture, registry: PluginRegistry) {
		const candidate = await registry.reserveBundledCandidate(slack.id, "1.0.0", slack.archive, 0);
		const other = current.database.write((scope) => registry.selectCandidate(scope, candidate));
		const row = {
			id: newId(),
			plugin_id: slack.id,
			registry_id: other.id,
			version_id: other.versionId,
			epoch: 0,
			generation: 1,
			artifact_digest: "a".repeat(64),
			surface_digest: "b".repeat(64),
			review_digest: "c".repeat(64),
			operation_id: newId(),
			activated_at: 1,
		};
		return (changes: Record<string, string | number>) => {
			const values = Object.values({ ...row, ...changes });
			return write(current, (sql) =>
				sql.run(
					`INSERT INTO main.plugin_instances(${Object.keys(row).join()}) VALUES(${values.map(() => "?").join()})`,
					values,
				),
			);
		};
	}

	it("only moves an instance forward", async () => {
		const { current, registry } = await setup();
		const { selected } = await approve(current, registry, first);
		const other = await approve(current, registry, slack);
		const before = rows(current);
		const { operation_id: used } = current.native.store.read((sql) =>
			sql.get<{ operation_id: string }>(
				"SELECT operation_id FROM main.plugin_instances WHERE plugin_id=?",
				[first.id],
			),
		) ?? { operation_id: "" };
		for (const changes of [
			{},
			{ generation: 0 },
			{ epoch: -1, generation: 2 },
			{ generation: 2, operationId: used },
		])
			expect(write(current, (sql) => recordInstance(sql, approval(selected, changes)))).toThrow();
		for (const change of [
			`plugin_id='ai-messages-api'`,
			`registry_id='${other.selected.id}'`,
			`id='${newId()}'`,
		])
			expect(
				write(current, (sql) =>
					sql.run(
						`UPDATE main.plugin_instances SET ${change},generation=9,operation_id=? WHERE plugin_id=?`,
						[newId(), first.id],
					),
				),
			).toThrow("Plugin instances only move forward");
		expect(rows(current)).toEqual(before);
	});

	it("never goes back to an earlier epoch", async () => {
		const { current, registry } = await setup();
		await approve(current, registry, first);
		const move = (epoch: number, generation: number) =>
			write(current, (sql) =>
				sql.run("UPDATE main.plugin_instances SET epoch=?,generation=?,operation_id=?", [
					epoch,
					generation,
					newId(),
				]),
			);
		move(5, 2)();
		expect(move(4, 3)).toThrow("Plugin instances only move forward");
		move(5, 3)();
	});

	it("takes only whole rows of a known record", async () => {
		const { current, registry } = await setup();
		await approve(current, registry, first);
		const [used] = current.native.store.read((sql) =>
			sql.all<{ id: string }>("SELECT operation_id AS id FROM main.plugin_instances"),
		);
		const insert = await inserter(current, registry);
		const wrong: readonly Record<string, string | number>[] = [
			{ id: "short" },
			{ registry_id: newId() },
			{ epoch: -1 },
			{ epoch: 0.5 },
			{ activated_at: -1 },
			{ activated_at: 0.5 },
			{ operation_id: used?.id ?? "" },
		];
		for (const changes of wrong) expect(insert(changes), JSON.stringify(changes)).toThrow();
		expect(rows(current)).toHaveLength(1);
		insert({})();
		expect(rows(current)).toHaveLength(2);
	});

	it("takes every id that has a plugin's form, and no other", async () => {
		const { current, registry } = await setup();
		const insert = await inserter(current, registry);
		const valid = [...BUNDLED_PLUGIN_IDS, "channel-teams", "a", "7", "a-", "a--b", "x".repeat(64)];
		const invalid = [
			"",
			"-a",
			"A",
			"CHANNEL-GMAIL",
			"channel_gmail",
			"channel.gmail",
			"channel gmail",
			"@draftyak/channel-gmail",
			"channel-gmail\n",
			"channel-gmail\0",
			"channel-gmail\0A",
			"\0",
			"channel-gm\u00e4il",
			"[a]",
			"a^",
			"a*",
			"a?",
			"x".repeat(65),
		];
		expect([...valid, ...invalid].filter((id) => PLUGIN_ID.test(id))).toEqual(valid);
		for (const id of invalid)
			expect(insert({ plugin_id: id }), JSON.stringify(id)).toThrow("CHECK constraint failed");
		for (const id of valid) {
			insert({ plugin_id: id })();
			expect(rows(current)).toMatchObject([{ plugin_id: id }]);
			write(current, (sql) => sql.run("DELETE FROM main.plugin_instances"))();
		}
	});

	it("takes one row per plugin, for the bundled plugins and whole digests", async () => {
		const { current, registry } = await setup();
		const { selected } = await approve(current, registry, first);
		const candidate = await registry.reserveBundledCandidate(slack.id, "1.0.0", slack.archive, 0);
		const other = current.database.write((scope) => registry.selectCandidate(scope, candidate));
		const before = rows(current);
		for (const changes of [
			{ pluginId: "channel-teams" as BundledPluginId },
			{ pluginId: first.id },
			{ registryId: selected.id },
			{ versionId: newId() },
			{ artifactDigest: "A".repeat(64) },
			{ surfaceDigest: "b".repeat(63) },
			{ reviewDigest: "" },
			{ generation: 0 },
			{ operationId: "short" },
			{ at: -1 },
		])
			expect(write(current, (sql) => recordInstance(sql, approval(other, changes)))).toThrow();
		expect(rows(current)).toEqual(before);
		write(current, (sql) => recordInstance(sql, approval(other)))();
		expect(rows(current)).toHaveLength(2);
	});
});
