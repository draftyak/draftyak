import { readFileSync } from "node:fs";
import path from "node:path";
import { pins } from "../../../hub/test/lifecycle/module-plugin-helpers.ts";
import { bundle } from "../../../hub/test/plugins/installer-fixtures.ts";

export const read = (name: string): string =>
	readFileSync(
		path.resolve(import.meta.dirname, "../../../../plugins/ai-responses-siwc", name),
		"utf8",
	);
export const manifestText = read("draftyak.plugin.json");
export const manifest = JSON.parse(manifestText) as {
	readonly id: string;
	readonly version: string;
	readonly kind: string;
	readonly egress: { readonly profile: string };
};
/** Its real manifest and package name around the helpers' entry file, which nothing runs. */
export const plan = bundle(manifest.id, { version: manifest.version, manifestText });
export const bundles = pins(plan);
