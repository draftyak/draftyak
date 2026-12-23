import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type OverlayInput, overlay } from "../src/overlay.ts";
import { hostTarget, INSTALLER_TARGETS } from "../src/targets.ts";

const WINDOWS: OverlayInput = {
	target: hostTarget("win32", "x64"),
	stage: "C:\\out\\.installers-1\\hub-runtime",
	app: "C:\\repo\\apps\\app\\src-tauri",
	templates: "C:\\repo\\tools\\installers\\templates",
};
const MAC: OverlayInput = {
	target: hostTarget("darwin", "arm64"),
	stage: "/out/.installers-1/hub-runtime",
	app: "/repo/apps/app/src-tauri",
	templates: "/repo/tools/installers/templates",
};
const LINUX: OverlayInput = { ...MAC, target: hostTarget("linux", "x64") };

describe("installer targets", () => {
	it("are Windows, Apple-silicon macOS and Linux, and cannot be changed", () => {
		expect(INSTALLER_TARGETS).toEqual([
			{
				platform: "win",
				arch: "x64",
				bundle: "nsis",
				triple: "x86_64-pc-windows-msvc",
				extension: ".exe",
				node: "node.exe",
			},
			{
				platform: "darwin",
				arch: "arm64",
				bundle: "dmg",
				triple: "aarch64-apple-darwin",
				extension: ".dmg",
				node: "node",
			},
			{
				platform: "linux",
				arch: "x64",
				bundle: "deb",
				triple: "x86_64-unknown-linux-gnu",
				extension: ".deb",
				node: "node",
			},
		]);
		expect([INSTALLER_TARGETS, ...INSTALLER_TARGETS].every(Object.isFrozen)).toBe(true);
	});

	it.each([
		["win32", "arm64"],
		["darwin", "x64"],
		["linux", "arm64"],
		["freebsd", "x64"],
	])("leave out %s %s", (platform, arch) => {
		expect(() => hostTarget(platform, arch)).toThrow("installers are built on");
	});
});

describe("the Tauri overlay", () => {
	it("installs for the current Windows user, with the hook file and no WebView2 download", () => {
		expect(overlay(WINDOWS)).toStrictEqual({
			bundle: {
				active: true,
				targets: ["nsis"],
				createUpdaterArtifacts: false,
				resources: { "C:\\out\\.installers-1\\hub-runtime": "hub-runtime" },
				windows: {
					webviewInstallMode: { type: "skip" },
					nsis: {
						installMode: "currentUser",
						installerHooks: "C:\\repo\\tools\\installers\\templates\\hooks.nsh",
					},
				},
			},
		});
	});

	it("signs the macOS app ad hoc and keeps the app beside its DMG", () => {
		expect(overlay(MAC)).toStrictEqual({
			bundle: {
				active: true,
				targets: ["app", "dmg"],
				createUpdaterArtifacts: false,
				resources: { "/out/.installers-1/hub-runtime": "hub-runtime" },
				macOS: { signingIdentity: "-" },
			},
		});
	});

	it("names the Linux packages and the three maintainer scripts", () => {
		expect(overlay(LINUX)).toStrictEqual({
			bundle: {
				active: true,
				targets: ["deb"],
				createUpdaterArtifacts: false,
				resources: { "/out/.installers-1/hub-runtime": "hub-runtime" },
				linux: {
					deb: {
						depends: [
							"libwebkit2gtk-4.1-0",
							"libayatana-appindicator3-1",
							"gnome-keyring | libkf5wallet-bin",
						],
						preInstallScript: "/repo/tools/installers/templates/deb-preinst.sh",
						postInstallScript: "/repo/tools/installers/templates/deb-postinst.sh",
						preRemoveScript: "/repo/tools/installers/templates/deb-prerm.sh",
					},
				},
			},
		});
	});

	it.each([WINDOWS, MAC, LINUX])(
		"holds no credential, updater or address for $target.platform",
		(input) => {
			const text = JSON.stringify(overlay(input)).replace('"createUpdaterArtifacts":false', "");
			expect(text).not.toMatch(/https?:|updater|pubkey|endpoint|certificate|password|signCommand/i);
			expect(text).not.toMatch(/timestamp|notari|entitlements|provider/i);
		},
	);

	it("uses only settings that the pinned Tauri CLI knows", () => {
		const cli = path.dirname(
			createRequire(import.meta.url).resolve("@tauri-apps/cli/package.json"),
		);
		const schema = JSON.parse(readFileSync(path.join(cli, "config.schema.json"), "utf8")) as Schema;
		for (const input of [WINDOWS, MAC, LINUX])
			expect(unknownKeys(overlay(input), schema, schema)).toEqual([]);
		expect(unknownKeys({ bundle: { linux: { deb: { needs: [] } } } }, schema, schema)).toEqual([
			"$.bundle.linux.deb.needs",
		]);
	});

	it("refuses folders that the bundler would read as something else", () => {
		expect(() => overlay({ ...LINUX, stage: "out/hub-runtime" })).toThrow("must be absolute");
		expect(() => overlay({ ...LINUX, stage: "/out/*/hub-runtime" })).toThrow("as a pattern");
		expect(() => overlay({ ...WINDOWS, stage: "D:\\out\\hub-runtime" })).toThrow("drive letters");
		expect(overlay({ ...WINDOWS, stage: "c:\\out\\hub-runtime" })).toMatchObject({
			bundle: { resources: { "c:\\out\\hub-runtime": "hub-runtime" } },
		});
	});
});

interface Schema {
	readonly $ref?: string;
	readonly properties?: Readonly<Record<string, Schema>>;
	readonly additionalProperties?: Schema | boolean;
	readonly allOf?: readonly Schema[];
	readonly anyOf?: readonly Schema[];
	readonly oneOf?: readonly Schema[];
	readonly definitions?: Readonly<Record<string, Schema>>;
}

// The JSON paths of keys that no schema for their object declares, following $ref and *Of.
function unknownKeys(value: unknown, schema: Schema, root: Schema, at = "$"): string[] {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
	const expand = (node: Schema): Schema[] => {
		const ref = node.$ref?.replace("#/definitions/", "");
		if (ref !== undefined) return expand(root.definitions?.[ref] ?? {});
		const alternatives = [...(node.allOf ?? []), ...(node.anyOf ?? []), ...(node.oneOf ?? [])];
		return [node, ...alternatives.flatMap(expand)];
	};
	const nodes = expand(schema);
	const known: Record<string, Schema> = Object.assign(
		{},
		...nodes.map((node) => node.properties ?? {}),
	);
	const free = nodes.some((node) => typeof node.additionalProperties === "object");
	return Object.entries(value).flatMap(([key, item]) => {
		const child = known[key];
		if (child) return unknownKeys(item, child, root, `${at}.${key}`);
		return free ? [] : [`${at}.${key}`];
	});
}
