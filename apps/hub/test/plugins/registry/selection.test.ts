import { afterEach, describe, expect, it } from "vitest";
import {
	type PluginCandidateRecord,
	type PluginRecord,
	type PluginRegistry,
	PluginRegistryError,
	type PluginRegistryErrorCode,
} from "../../../src/plugins/registry/index.ts";
import { auditActions } from "../../authz/native-fixture.ts";
import type { Bundle } from "../installer-fixtures.ts";
import { bundle, fixture, removeFixtures } from "./helpers.ts";

type Fixture = Awaited<ReturnType<typeof fixture>>;
const fixtures: Fixture[] = [];
const first = bundle();
const second = bundle("channel-gmail", { version: "1.0.1" });
const slack = bundle("channel-slack");

async function setup(): Promise<{ current: Fixture; registry: PluginRegistry }> {
	const current = await fixture(true, [first, second, slack]);
	fixtures.push(current);
	return { current, registry: await current.open() };
}
afterEach(async () => {
	for (const current of fixtures.splice(0)) await current.close();
	await removeFixtures();
});

const reserve = (
	registry: PluginRegistry,
	item: Bundle,
	generation: number,
): Promise<PluginCandidateRecord> =>
	registry.reserveBundledCandidate(item.id, item.lock.version, item.archive, generation);
const select = (
	{ database }: Fixture,
	registry: PluginRegistry,
	candidate: PluginCandidateRecord,
): PluginRecord => database.write((scope) => registry.selectCandidate(scope, candidate));

function refused(work: () => unknown): PluginRegistryErrorCode {
	try {
		work();
	} catch (error) {
		if (error instanceof PluginRegistryError) return error.code;
		throw error;
	}
	return expect.unreachable("The registry accepted it");
}
function stored({ native }: Fixture): unknown {
	return native.store.read((sql) => ({
		selections: sql.all("SELECT * FROM main.plugin_generations"),
		events: sql.get("SELECT count(*) AS n FROM main.events"),
		audit: sql.get("SELECT count(*) AS n FROM main.audit_events"),
	}));
}

describe("a reserved candidate", { concurrent: false }, () => {
	it("is found by its version, and only while it belongs to the current selection", async () => {
		const { current, registry } = await setup();
		expect(registry.findCandidate(first.id, "1.0.0")).toBeUndefined();
		const candidate = await reserve(registry, first, 0);
		expect(registry.findCandidate(first.id, "1.0.0")).toEqual(candidate);
		expect(registry.findCandidate(first.id, "1.0.1")).toBeUndefined();
		expect(registry.findCandidate(slack.id, "1.0.0")).toBeUndefined();
		expect((await current.reopen()).findCandidate(first.id, "1.0.0")).toEqual(candidate);
	});

	it("isn't found once another version was selected", async () => {
		const { current, registry } = await setup();
		await reserve(registry, first, 0);
		select(current, registry, await reserve(registry, second, 0));
		expect(registry.findCandidate(first.id, "1.0.0")).toBeUndefined();
	});

	it("refuses to look for a version the release doesn't have", async () => {
		const { registry } = await setup();
		for (const [id, version] of [
			[first.id, "9.9.9"],
			[first.id, ""],
			[first.id, undefined],
			["channel-teams", "1.0.0"],
			["__proto__", "1.0.0"],
		])
			expect(refused(() => registry.findCandidate(id as typeof first.id, version as string))).toBe(
				"input",
			);
	});

	it("becomes the selection at the next generation and keeps the plugin's own id", async () => {
		const { current, registry } = await setup();
		const candidate = await reserve(registry, first, 0);
		const installed = select(current, registry, candidate);
		expect(installed).toMatchObject({
			id: candidate.registryId,
			versionId: candidate.versionId,
			pluginId: first.id,
			version: "1.0.0",
			generation: 1,
			state: "staged",
			installed: candidate.installed,
		});
		const upgrade = await reserve(registry, second, 1);
		const upgraded = select(current, registry, upgrade);
		expect(upgraded).toMatchObject({ id: installed.id, version: "1.0.1", generation: 2 });
		expect(upgraded.versionId).toBe(upgrade.versionId);
		const reopened = await current.reopen();
		expect(reopened.get(first.id)).toEqual(upgraded);
		expect(reopened.get(slack.id)).toBeUndefined();
	});

	it("tells the audit log and the owner's devices about the selection", async () => {
		const { current, registry } = await setup();
		const before = auditActions(current.native).length;
		const { id, ownerUserId } = select(current, registry, await reserve(registry, first, 0));
		expect(auditActions(current.native).slice(before)).toEqual(["plugin.selected"]);
		const { events } = current.database.write((scope) =>
			current.events.page(scope, { userId: ownerUserId, afterSeq: 0 }),
		);
		expect(events.at(-1)).toMatchObject({ kind: "plugins.changed", ids: [id] });
	});

	it.each(["disable", "quarantine"] as const)(
		"brings the same version back after %s, at a generation of its own",
		async (tighten) => {
			const { current, registry } = await setup();
			const candidate = await reserve(registry, first, 0);
			const { id, versionId } = select(current, registry, candidate);
			const off = current.database.write((scope) => registry[tighten](scope, first.id, 1));
			expect(refused(() => select(current, registry, candidate))).toBe("conflict");
			const again = await reserve(registry, first, off.generation);
			expect(again.from).toMatchObject({ registryGeneration: 2, state: off.state });
			expect(select(current, registry, again)).toMatchObject({
				id,
				versionId,
				generation: 3,
				state: "staged",
			});
		},
	);
});

describe("selecting a candidate", { concurrent: false }, () => {
	it("refuses one that isn't the reserved one, and writes nothing", async () => {
		const { current, registry } = await setup();
		const candidate = await reserve(registry, first, 0);
		const other = await reserve(registry, slack, 0);
		const before = stored(current);
		for (const changes of [
			{ id: other.id },
			{ id: undefined },
			{ registryId: other.registryId },
			{ versionId: other.versionId },
			{ expectedGeneration: 1 },
			{ expectedGeneration: "0" },
		])
			expect([
				refused(() =>
					select(current, registry, { ...candidate, ...changes } as PluginCandidateRecord),
				),
				stored(current),
			]).toEqual([expect.stringMatching(/^(?:conflict|unavailable)$/), before]);
		expect(registry.get(first.id)).toBeUndefined();
	});

	it("takes one of two versions reserved from the same selection", async () => {
		const { current, registry } = await setup();
		const [one, two] = [await reserve(registry, first, 0), await reserve(registry, second, 0)];
		const selected = select(current, registry, two);
		expect(refused(() => select(current, registry, one))).toBe("conflict");
		expect(refused(() => select(current, registry, two))).toBe("conflict");
		expect(registry.get(first.id)).toEqual(selected);
	});

	it("is undone with the caller's transaction, even when the caller hides a failure", async () => {
		const { current, registry } = await setup();
		const candidate = await reserve(registry, first, 0);
		const before = stored(current);
		expect(() =>
			current.database.write((scope) => {
				registry.selectCandidate(scope, candidate);
				throw new Error("DYTEST later step");
			}),
		).toThrow("DYTEST later step");
		current.clock.failed = true;
		expect(() =>
			current.database.write((scope) => {
				try {
					registry.selectCandidate(scope, candidate);
				} catch {
					/* The transaction can't commit any more. */
				}
			}),
		).toThrow();
		current.clock.failed = false;
		expect(stored(current)).toEqual(before);
		expect(select(current, registry, candidate).generation).toBe(1);
	});

	it("needs a live transaction of its own database", async () => {
		const [{ current, registry }, other] = [await setup(), await setup()];
		const candidate = await reserve(registry, first, 0);
		const before = [stored(current), stored(other.current)];
		expect(
			refused(() =>
				other.current.database.write((scope) => registry.selectCandidate(scope, candidate)),
			),
		).toBe("unavailable");
		let late: Parameters<PluginRegistry["selectCandidate"]>[0] | undefined;
		current.database.write((scope) => {
			late = scope;
		});
		expect(refused(() => registry.selectCandidate(late as never, candidate))).toBe("unavailable");
		expect([stored(current), stored(other.current)]).toEqual(before);
	});
});
