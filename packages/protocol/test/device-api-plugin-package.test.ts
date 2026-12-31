import { describe, expect, it } from "vitest";
import {
	packagedInventory,
	packagedManifest,
	packageReview,
	packageValues,
} from "../scripts/vectors/device-api/plugin-package.ts";
import * as api from "../src/device-api.ts";
import { egressDigest, manifestDigest, sendTemplateDigest } from "../src/digests.ts";
import { jcsSha256 } from "../src/hash.ts";
import { canonicalize, parseStrict } from "../src/jcs.ts";
import { validateManifest } from "../src/manifest.ts";
import { toBase64Url } from "../src/scalars.ts";

describe("the package behind a plugin's review", () => {
	const answer = packageValues.PluginPackage as api.PluginPackage;
	const review = packageReview();
	const opened = (text: string): unknown => parseStrict(Buffer.from(text, "base64url"));
	it("is what the pins of a real manifest and its files stand for", () => {
		const checked = validateManifest(packagedManifest);
		if (!checked.ok || checked.manifest.kind !== "channel") throw new Error("fixture");
		expect(review.subject).toMatchObject({
			pluginId: checked.manifest.id,
			to: {
				version: checked.manifest.version,
				inventoryDigest: jcsSha256(packagedInventory),
				manifestDigest: manifestDigest(packagedManifest),
				egressDigest: egressDigest(checked.manifest.egress),
				sendDigest: sendTemplateDigest(checked.manifest.send),
			},
		});
		expect(api.checkPluginPackage(answer, review)).toBe(true);
		expect(opened(answer.manifest)).toEqual(packagedManifest);
		expect(opened(answer.inventory)).toEqual(packagedInventory);
	});
	it("holds both documents at their largest in one answer, and not a byte more of either", () => {
		const zeros = (bytes: number): string => toBase64Url(new Uint8Array(bytes));
		const largest = {
			...answer,
			manifest: zeros(api.PLUGIN_MANIFEST_MAX_BYTES),
			inventory: zeros(api.PLUGIN_INVENTORY_MAX_BYTES),
		};
		const received = (value: unknown): boolean =>
			api.checkRouteResponseBytes("plugin-package", Buffer.from(JSON.stringify(value)));
		expect(received(largest)).toBe(true);
		expect(received({ ...largest, manifest: zeros(api.PLUGIN_MANIFEST_MAX_BYTES + 1) })).toBe(
			false,
		);
		expect(received({ ...largest, inventory: zeros(api.PLUGIN_INVENTORY_MAX_BYTES + 1) })).toBe(
			false,
		);
	});
	it("lists 1,024 files with the longest paths and no file more", () => {
		const inventory = (count: number): api.PluginInventory => {
			const files = Array.from({ length: count }, (_, index) => ({
				path: `${index}`.padStart(200, "0"),
				bytes: api.PLUGIN_FILE_MAX_BYTES,
				sha256: "f".repeat(64),
			}));
			return {
				name: `@example/${"a".repeat(205)}`,
				version: "1".repeat(128),
				integrity: packagedInventory.integrity as string,
				entry: files[0]?.path ?? "",
				files,
			};
		};
		const largest = inventory(api.PLUGIN_FILES_MAX);
		expect(api.PluginInventory.safeParse(largest).success).toBe(true);
		expect(canonicalize(largest).length).toBeLessThan(api.PLUGIN_INVENTORY_MAX_BYTES);
		expect(api.PluginInventory.safeParse(inventory(api.PLUGIN_FILES_MAX + 1)).success).toBe(false);
	});
	it("answers false for hostile objects instead of running or throwing them", () => {
		const throwing = new Proxy(
			{},
			{
				get: () => {
					throw new Error("read");
				},
			},
		);
		expect(api.checkPluginPackage(throwing, review)).toBe(false);
		expect(api.checkPluginPackage(answer, throwing)).toBe(false);
	});
});
