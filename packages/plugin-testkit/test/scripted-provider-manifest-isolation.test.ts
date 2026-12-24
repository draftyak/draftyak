import type { PluginManifestV1 } from "@draftyak/protocol/manifest";
import { expect, it } from "vitest";
import { aiFixture, manifest, plugin } from "./fixtures/ai-fixture/plugin.ts";

it("keeps a scripted provider's nested manifest data separate from other fixtures", () => {
	const first = aiFixture().manifest as PluginManifestV1;
	const second = aiFixture().manifest as PluginManifestV1;
	const defaultManifest = plugin.manifest as PluginManifestV1;

	expect(first).toEqual(manifest);
	expect(first).not.toBe(second);
	expect(first.auth.scopes).not.toBe(second.auth.scopes);
	first.auth.scopes.push("dytest:scope");

	expect(second.auth.scopes).toEqual([]);
	expect(defaultManifest.auth.scopes).toEqual([]);
	expect(manifest.auth.scopes).toEqual([]);
	expect((aiFixture().manifest as PluginManifestV1).auth.scopes).toEqual([]);
});
