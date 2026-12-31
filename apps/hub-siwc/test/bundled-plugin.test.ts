import { readdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { HUB_COMPOSITION_RUNTIME } from "../../hub/src/index.ts";
import { loadComposition } from "../../hub/src/kernel/compositions.ts";
import { loadHubComposition } from "../../hub/src/lifecycle/composition-load.ts";
import { ownedSession } from "../../hub/test/lifecycle/module-plugin-helpers.ts";
import {
	refusal,
	type SessionFixture,
	sessionFixture,
} from "../../hub/test/lifecycle/session-helpers.ts";
import { finalName } from "../../hub/test/plugins/installer-fixtures.ts";
import adapter from "../src/compose.ts";
import { bundles, manifest, manifestText, plan, read } from "./support/plan-bundle.ts";

// The plan's plugin as the hub's installer meets it, with the plugin's own manifest.

let f: SessionFixture;
beforeEach(() => {
	f = sessionFixture();
});
afterEach(() => f.remove());

it("is named with the facts of its own manifest and package", () => {
	const { id, kind, egress } = manifest;
	expect(adapter(HUB_COMPOSITION_RUNTIME).plugins).toEqual([
		{ id, kind, profiles: [egress.profile] },
	]);
	expect(JSON.parse(read("package.json"))).toMatchObject({ name: plan.lock.name });
});

it("is installed in a session with the module", async () => {
	const composition = await loadHubComposition(loadComposition);
	const session = await ownedSession(f, { bundles, composition });
	const registry = await session.plugins();
	const { id, version } = manifest;
	expect(await registry.stageBundled(id, version, plan.archive, 0)).toMatchObject({
		pluginId: id,
		version,
		state: "staged",
		installed: { manifest: JSON.parse(manifestText) },
	});
	expect(readdirSync(path.join(f.folder, "plugins", finalName(plan)))).toContain(
		"draftyak.plugin.json",
	);
});

it("is refused in a session without the module", async () => {
	expect(await refusal(f.open({ bundles }))).toMatchObject({ code: "SESSION_OPTIONS" });
});
