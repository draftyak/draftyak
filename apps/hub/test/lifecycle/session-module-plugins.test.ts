import { readdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HubComposition, HubCompositionPlugin } from "../../src/kernel/composition.ts";
import { nativePluginInputs } from "../../src/lifecycle/native-session-context.ts";
import type { BundledPluginPin } from "../../src/plugins/installer/index.ts";
import {
	artifactNames,
	type Bundle,
	bundle,
	EXECUTED,
	finalName,
	manifest,
} from "../plugins/installer-fixtures.ts";
import { noteModule } from "./composition-helpers.ts";
import { MODULE_PLUGIN, moduleBundle, ownedSession, pins } from "./module-plugin-helpers.ts";
import { refusal, type SessionFixture, sessionFixture } from "./session-helpers.ts";

const ID = MODULE_PLUGIN.id;
let f: SessionFixture;
beforeEach(() => {
	f = sessionFixture();
});
afterEach(() => f.remove());

const bringing = (plugins?: readonly HubCompositionPlugin[]): HubComposition =>
	noteModule(f, plugins && { plugins }).composition;

describe("a plugin that the session's module brings", () => {
	it("is installed and recorded beside the hub's own, and never run", async () => {
		const plan = moduleBundle("1.0.0"),
			next = moduleBundle("1.1.0"),
			own = bundle("ai-responses-api");
		const session = await ownedSession(f, {
			composition: bringing([MODULE_PLUGIN]),
			bundles: pins(plan, next, own),
		});
		const registry = await session.plugins();
		expect(registry.get(ID)).toBeUndefined();
		const staged = await registry.stageBundled(ID, "1.0.0", plan.archive, 0);
		expect(staged).toMatchObject({
			pluginId: ID,
			version: "1.0.0",
			generation: 1,
			state: "staged",
			installed: { manifest: plan.manifest },
		});
		expect(await registry.stageBundled(own.id, "1.0.0", own.archive, 0)).toMatchObject({
			pluginId: own.id,
			state: "staged",
		});
		const root = path.join(f.folder, "plugins");
		expect(artifactNames(root).toSorted()).toEqual([finalName(plan), finalName(own)].toSorted());
		expect(readdirSync(path.join(root, finalName(plan)))).toContain("index.mjs");
		expect(registry.get(ID)).toEqual(staged);

		const candidate = await registry.reserveBundledCandidate(ID, "1.1.0", next.archive, 1);
		expect(registry.getCandidate(candidate.registryId, candidate.versionId)).toEqual(candidate);
		nativePluginInputs(session).database.write((scope) => {
			expect(registry.getInTransaction(scope, ID)).toEqual(staged);
			expect(registry.disable(scope, ID, 1)).toMatchObject({ generation: 2, state: "disabled" });
		});
		expect((globalThis as Record<symbol, unknown>)[EXECUTED]).toBeUndefined();
	});

	it("is refused without the module, and with a module that brings none", async () => {
		const bundles = pins(moduleBundle("1.0.0"));
		for (const options of [
			{ bundles },
			{ bundles, composition: bringing() },
			{ bundles, composition: bringing([]) },
		])
			expect(await refusal(f.open(options))).toMatchObject({ code: "SESSION_OPTIONS" });
		const session = await ownedSession(f, { bundles: pins(bundle()) });
		const registry = await session.plugins();
		expect(registry.get("channel-gmail")).toBeUndefined();
		expect(() => registry.get(ID)).toThrow(expect.objectContaining({ code: "input" }));
	});

	it("meets every check of the hub's own packages and manifests", async () => {
		const refused: Record<string, (version: string) => Bundle> = {
			"another package's bytes": (version) => ({
				...moduleBundle(version),
				archive: moduleBundle(version, { extras: [{ name: "package/a.txt", body: "a" }] }).archive,
			}),
			"no manifest": (version) => moduleBundle(version, { missingManifest: true }),
			"a manifest of another version": (version) =>
				moduleBundle(version, { manifest: moduleBundle("9.0.0").manifest }),
			"a manifest of another plugin": (version) =>
				moduleBundle(version, { manifest: { ...moduleBundle(version).manifest, id: "ai-other" } }),
			"a channel's manifest": (version) =>
				moduleBundle(version, { manifest: { ...manifest("channel-gmail", version), id: ID } }),
			"a profile of the hub's own": (version) =>
				moduleBundle(version, { manifest: { ...manifest("ai-responses-api", version), id: ID } }),
			"a native member": (version) =>
				moduleBundle(version, { extras: [{ name: "package/addon.node", body: "DYTEST" }] }),
			"an install script": (version) =>
				moduleBundle(version, { metadata: { scripts: { postinstall: "node index.mjs" } } }),
			"a dependency": (version) =>
				moduleBundle(version, { metadata: { dependencies: { zod: "4.6.7" } } }),
		};
		const items = Object.entries(refused).map(
			([name, make], index) => [name, make(`1.0.${index}`)] as const,
		);
		const session = await ownedSession(f, {
			composition: bringing([MODULE_PLUGIN]),
			bundles: pins(...items.map(([, item]) => item)),
		});
		const registry = await session.plugins();
		for (const [name, item] of items)
			await expect(
				registry.stageBundled(ID, item.lock.version, item.archive, 0),
				name,
			).rejects.toMatchObject({ code: "install" });
		expect(registry.get(ID)).toBeUndefined();
		expect(readdirSync(path.join(f.folder, "plugins"))).toEqual([]);
	});

	it("needs its own package name and a module as its entry", async () => {
		const composition = bringing([MODULE_PLUGIN]);
		const [pin] = pins(moduleBundle("1.0.0")) as [BundledPluginPin];
		const renamed = { ...pin, package: { ...pin.package, name: "@draftyak/ai-other" } };
		expect(await refusal(f.open({ composition, bundles: [renamed] }))).toMatchObject({
			code: "SESSION_OPTIONS",
		});
		const session = await ownedSession(f, {
			composition,
			bundles: pins(moduleBundle("1.0.0", { entry: "index.json" })),
		});
		expect(await refusal(session.plugins())).toMatchObject({ code: "PLUGINS_UNAVAILABLE" });
	});
});
