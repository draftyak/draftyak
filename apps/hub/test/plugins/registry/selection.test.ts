import {
	appendFileSync,
	chmodSync,
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type PluginCandidateRecord,
	type PluginRecord,
	type PluginRegistry,
	PluginRegistryError,
	type PluginRegistryErrorCode,
} from "../../../src/plugins/registry/index.ts";
import { auditActions } from "../../authz/native-fixture.ts";
import { type Bundle, helperBody, removeUnpacked } from "../installer-fixtures.ts";
import { bundle, fixture, installerFixture, removeFixtures, restore } from "./helpers.ts";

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
		candidates: sql.all("SELECT * FROM main.plugin_candidates"),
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

	it("tells the owner's devices that it is ready, and leaves the audit log alone", async () => {
		const { current, registry } = await setup();
		const before = auditActions(current.native);
		const { ownerUserId, registryId } = await reserve(registry, first, 0);
		const { events } = current.database.write((scope) =>
			current.events.page(scope, { userId: ownerUserId, afterSeq: 0 }),
		);
		expect(events).toMatchObject([{ kind: "plugins.changed", ids: [registryId] }]);
		expect(auditActions(current.native)).toEqual(before);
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

describe("unpacking a reserved candidate again", { concurrent: false }, () => {
	it("brings back a folder that is gone and leaves one that is there alone", async () => {
		const { current, registry } = await setup();
		const candidate = await reserve(registry, first, 0);
		const { directory } = candidate.installed.bundle;
		const before = stored(current);
		removeUnpacked(directory);
		expect(await registry.unpackCandidate(candidate, first.archive)).toEqual(candidate);
		expect(readFileSync(path.join(directory, "lib", "helper.mjs"), "utf8")).toBe(helperBody);
		const { ino } = lstatSync(directory, { bigint: true });
		expect(await registry.unpackCandidate(candidate, first.archive)).toEqual(candidate);
		expect(lstatSync(directory, { bigint: true }).ino).toBe(ino);
		expect(stored(current)).toEqual(before);
	});

	const changed = `${helperBody}// DYTEST changed\n`;
	function change({ installed: { bundle } }: PluginCandidateRecord): string {
		const file = path.join(bundle.directory, "lib", "helper.mjs");
		chmodSync(file, 0o600);
		appendFileSync(file, "// DYTEST changed\n");
		return file;
	}

	it("sets a folder aside that has changed, and tells the two apart", async () => {
		const { current, registry } = await setup();
		const candidate = await reserve(registry, first, 0);
		const before = stored(current);
		expect(await registry.isUnpacked(candidate)).toBe(true);
		const file = change(candidate);
		expect(await registry.isUnpacked(candidate)).toBe(false);
		expect(await registry.unpackCandidate(candidate, first.archive)).toEqual(candidate);
		expect(await registry.isUnpacked(candidate)).toBe(true);
		expect(readFileSync(file, "utf8")).toBe(helperBody);
		const { root } = current.files;
		const [aside = "", ...others] = readdirSync(root).filter((name) =>
			name.startsWith(".damaged-"),
		);
		expect(others).toEqual([]);
		expect(readFileSync(path.join(root, aside, "lib", "helper.mjs"), "utf8")).toBe(changed);
		expect(stored(current)).toEqual(before);
	});

	it("does so for a recorded version that is reserved anew", async () => {
		const { current, registry } = await setup();
		const candidate = await reserve(registry, first, 0);
		select(current, registry, await reserve(registry, second, 0));
		const file = change(candidate);
		await expect(registry.isUnpacked(candidate)).rejects.toMatchObject({ code: "conflict" });
		const { versionId } = await reserve(registry, first, 1);
		expect(versionId).toBe(candidate.versionId);
		expect(readFileSync(file, "utf8")).toBe(helperBody);
	});

	it("never replaces the selected version's files", async () => {
		const { current, registry } = await setup();
		select(current, registry, await reserve(registry, first, 0));
		const again = await reserve(registry, first, 1);
		const file = change(again);
		await expect(registry.unpackCandidate(again, first.archive)).rejects.toMatchObject({
			code: "install",
		});
		current.database.write((scope) => registry.disable(scope, first.id, 1));
		await expect(reserve(registry, first, 2)).rejects.toMatchObject({ code: "install" });
		expect(readFileSync(file, "utf8")).toBe(changed);
	});

	it("takes only the candidate of the current selection and its own package", async () => {
		const { current, registry } = await setup();
		const candidate = await reserve(registry, first, 0);
		const other = await reserve(registry, second, 0);
		const { directory } = candidate.installed.bundle;
		removeUnpacked(directory);
		for (const [changes, archive, code] of [
			[{}, second.archive, "install"],
			[{ id: other.id }, first.archive, "conflict"],
			[{ versionId: other.versionId }, second.archive, "conflict"],
			[{ expectedGeneration: 1 }, first.archive, "conflict"],
		] as const)
			await expect(
				registry.unpackCandidate({ ...candidate, ...changes }, archive),
			).rejects.toMatchObject({ code });
		select(current, registry, other);
		await expect(registry.unpackCandidate(candidate, first.archive)).rejects.toMatchObject({
			code: "conflict",
		});
		expect(existsSync(directory)).toBe(false);
	});
});

describe("a selection this hub can't run any more", { concurrent: false }, () => {
	it.each(["disable", "quarantine"] as const)("allows %s after a restore", async (tighten) => {
		const { current, registry } = await setup();
		const { installed, ...before } = select(current, registry, await reserve(registry, first, 0));
		restore(current.native);
		expect(refused(() => registry.get(first.id))).toBe("data");
		expect(registry.selection(first.id)).toEqual(before);
		const off = current.database.write((scope) => registry[tighten](scope, first.id, 1));
		expect(off).toEqual({
			...before,
			epoch: before.epoch + 1,
			generation: 2,
			state: `${tighten}d`,
		});
		expect(registry.get(first.id)).toEqual({ ...off, installed });
	});

	it("gives way to a version that is selected after a restore", async () => {
		const { current, registry } = await setup();
		const before = select(current, registry, await reserve(registry, first, 0));
		const waiting = await reserve(registry, second, 1);
		restore(current.native);
		expect(registry.findCandidate(second.id, "1.0.1")).toEqual({ ...waiting, epoch: 1 });
		const again = await reserve(registry, first, 1);
		expect(again).toMatchObject({
			registryId: before.id,
			versionId: before.versionId,
			epoch: 1,
			from: { versionId: before.versionId, registryGeneration: 1, state: "staged" },
		});
		const selected = select(current, registry, again);
		expect(selected).toEqual({ ...before, epoch: 1, generation: 2 });
		expect(registry.get(first.id)).toEqual(selected);
	});

	it.each(["disabled", "replaced"] as const)(
		"can be %s when the app release no longer has its version",
		async (how) => {
			const { current, registry } = await setup();
			const { installed, ...before } = select(current, registry, await reserve(registry, first, 0));
			const later = await current.reopen([second, slack]);
			expect(refused(() => later.get(first.id))).toBe("release");
			expect(later.selection(first.id)).toEqual(before);
			if (how === "disabled") {
				const off = current.database.write((scope) => later.disable(scope, first.id, 1));
				expect(off).toEqual({ ...before, generation: 2, state: "disabled" });
				return;
			}
			const upgrade = await reserve(later, second, 1);
			expect(upgrade.from).toMatchObject({ version: installed.bundle.inventory.version });
			expect(select(current, later, upgrade)).toMatchObject({
				id: before.id,
				version: "1.0.1",
				generation: 2,
				state: "staged",
			});
		},
	);

	it("still isn't read when its epoch hasn't come yet", async () => {
		const { current, registry } = await setup();
		select(current, registry, await reserve(registry, first, 0));
		current.native.store.write((sql) =>
			sql.run("UPDATE main.plugin_generations SET epoch=epoch+1"),
		);
		expect(refused(() => registry.selection(first.id))).toBe("data");
		expect(
			refused(() => current.database.write((scope) => registry.disable(scope, first.id, 1))),
		).toBe("data");
	});

	it("is read with the folder of the computer it was restored on", async () => {
		const { current, registry } = await setup();
		const before = select(current, registry, await reserve(registry, first, 0));
		const { bundle: unpacked } = before.installed;
		const elsewhere = installerFixture();
		const directory = path.join(elsewhere.root, path.basename(unpacked.directory));
		const moved = await current.reopen(undefined, elsewhere);
		const installed = { ...before.installed, bundle: { ...unpacked, directory } };
		expect(moved.get(first.id)).toEqual({ ...before, installed });
		expect(existsSync(directory)).toBe(false);
		expect((await reserve(moved, first, 1)).installed).toEqual(installed);
		expect(existsSync(directory)).toBe(true);
	});
});
