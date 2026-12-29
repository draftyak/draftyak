import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { canonicalize } from "@draftyak/protocol/jcs";
import { validateManifest } from "@draftyak/protocol/manifest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pilotPlugins, pilotSurfaces, registryMigrations } from "../src/checks/pilot-surfaces.ts";
import type { Finding } from "../src/guard.ts";
import { hash, inventory, read } from "../src/integrity.ts";
import {
	buildDesktopStage,
	type DesktopTarget,
	desktopTargets,
	noticeFiles,
	pluginArchive,
	pluginIds,
	pluginManifest,
	releaseManifest,
	releaseSignature,
	signAgain,
	signedData,
	stageInventory,
	version,
} from "./helpers/desktop-stage.ts";

const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "draftyak-pilot-surfaces-")));
const trees = new Map<DesktopTarget, ReadonlyMap<string, Buffer>>();
beforeAll(async () => {
	for (const target of desktopTargets) {
		const root = path.join(base, target.platform);
		mkdirSync(root);
		const { stage } = await buildDesktopStage(root, target);
		trees.set(target, new Map(inventory(stage).map((file) => [file.path, read(stage, file.path)])));
	}
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** An accepted tree after replacing files, or deleting those set to undefined. */
function changedTree(
	changes: Readonly<Record<string, unknown>>,
	target: DesktopTarget = desktopTargets[0],
): Map<string, Buffer> {
	const files = new Map(trees.get(target));
	for (const [file, content] of Object.entries(changes)) {
		if (content === undefined) files.delete(file);
		else if (content instanceof Uint8Array) files.set(file, Buffer.from(content));
		else
			files.set(file, Buffer.from(typeof content === "string" ? content : JSON.stringify(content)));
	}
	return files;
}

function judge(
	files: ReadonlyMap<string, Buffer>,
	target: DesktopTarget = desktopTargets[0],
	unreadable = "",
): Finding[] {
	const { platform, arch, installer } = target;
	return pilotSurfaces(
		[...files].map(([file, bytes]) => ({ path: file, sha256: hash(bytes), bytes: bytes.length })),
		(file) => {
			const bytes = files.get(file);
			if (!bytes || file === unreadable) throw new Error(`cannot open C:/private/${file}`);
			return bytes;
		},
		{
			version,
			node: { path: platform === "win" ? "node.exe" : "node", source: { platform, arch } },
			installers: [installer],
			notices: noticeFiles,
		},
	);
}

/**
 * Judge a changed tree. It is described and signed again unless the case brings its own release
 * manifest, so it breaks only its own rule.
 */
function inspect(
	changes: Readonly<Record<string, unknown>> = {},
	target?: DesktopTarget,
	unreadable?: string,
): Finding[] {
	const files = changedTree(changes, target);
	if (!Object.hasOwn(changes, releaseManifest)) signAgain(files);
	return judge(files, target, unreadable);
}

const refusal = (surface: string, file: string, reason = ""): Finding[] => [
	{
		check: `pilot-surfaces:${surface}`,
		reason: reason ? `${reason}: ${file}` : expect.stringMatching(/^[^:]+: /),
	},
];
const windows = desktopTargets[0];
const gmail = "hub/plugins/channel-gmail/draftyak.plugin.json";
const gmailArchive = "plugins/channel-gmail.tgz";
const signedManifest = () => trees.get(windows)?.get(releaseManifest) ?? Buffer.alloc(0);

describe("accepted desktop stages", () => {
	it.each(desktopTargets)("accepts the tree the stager writes for $platform-$arch", (target) => {
		const tree = trees.get(target);
		for (const file of [
			"LICENSE.node",
			"cli/package.json",
			"hub/plugins/registry/migrations/0001_registry.sql",
			"native/lib/linux-arm64.js",
			gmailArchive,
			releaseManifest,
			"release.signature",
			target.installer,
		])
			expect(tree?.has(file), file).toBe(true);
		const signed = { [releaseManifest]: tree?.get(releaseManifest) };
		expect(inspect(signed, target)).toEqual([]);
	});

	it.each(["bundles", "hub/plugins"])("accepts the signed archives under %s", (folder) => {
		const files = changedTree({});
		const bundles = signedData(files).bundles.map((bundle) => {
			const archive = bundle.archive.replace(/^plugins\//, `${folder}/`);
			files.set(archive, files.get(bundle.archive) ?? Buffer.alloc(0));
			files.delete(bundle.archive);
			return { ...bundle, archive };
		});
		signAgain(files, { change: { bundles } });
		expect(judge(files)).toEqual([]);
	});

	it("keeps ordinary files whose names only resemble a postponed surface", () => {
		expect(
			inspect({
				"hub/chunks/icalendar.mjs": "",
				"hub/chunks/physical.mjs": "",
				"hub/spa/assets/latest-mail.js": "",
				"hub/spa/assets/python-logo.svg": "",
				"hub/spa/views/draft.html": "",
				"hub/plugins/channel-slack/node_modules/ical-helper/package.json": { name: "ical-helper" },
			}),
		).toEqual([]);
	});
});

describe("postponed files", () => {
	it.each([
		["python", "hub/python/start.txt"],
		["python", "hub/bin/python3.14"],
		["python", "hub/bin/PYTHONW.EXE"],
		["python", "hub/lib/libpython3.14.so.1.0"],
		["python", "hub/lib/python314.dll"],
		["python", "hub/python_stdlib.zip"],
		["python", "hub/pyodide/pyodide.asm.wasm"],
		["python", "hub/pyodide-lock.json"],
		["python", "hub/runtime-python/shim.mjs"],
		["python", "hub/lib/site-packages/example/METADATA"],
		["python", "hub/lib/__pycache__/example"],
		["python", "hub/example.pyc"],
		["python", "hub/example.py"],
		["python", "hub/example-1.0.0-py3-none-any.whl"],
		["tools", "hub/node_modules/@draftyak/lookup-core/dist/index.mjs"],
		["tools", "hub/node_modules/@draftyak/tool-hello/dist/index.mjs"],
		["ical", "hub/node_modules/ical.js/README"],
		["ical", "hub/vendor/ical.min.js"],
		["ical", "hub/chunks/ical-B3xYz1.mjs"],
		["mcpb", "draftyak.mcpb"],
		["mcpb", "hub/DRAFTYAK.MCPB"],
		["views", "hub/views/draft-v1.html"],
		["views", "hub/views/send-status-v1.html"],
		["views", "hub/views/views.manifest.json"],
		["mobile", "draftyak.aab"],
		["mobile", "draftyak.apk"],
		["mobile", "draftyak.apks"],
		["mobile", "draftyak.ipa"],
		["mobile", "draftyak.xapk"],
		["installers", "draftyak.msi"],
		["installers", "draftyak.msix"],
		["installers", "draftyak.msixbundle"],
		["installers", "draftyak.appx"],
		["installers", "draftyak.AppImage"],
		["installers", "draftyak.flatpak"],
		["installers", "draftyak.pkg"],
		["installers", "draftyak.rpm"],
		["installers", "draftyak.snap"],
		["updater", "latest.json"],
		["updater", "latest-mac.yml"],
		["updater", "app-update.yml"],
		["updater", "appcast.xml"],
		["updater", "draftyak.exe.blockmap"],
		["updater", "draftyak.exe.sig"],
		["updater", "draftyak.AppImage.zsync"],
		["updater", "draftyak.app.tar.gz"],
		["updater", "draftyak.AppImage.tar.gz"],
		["updater", "draftyak.nsis.zip"],
		["updater", "draftyak.msi.zip"],
		["native", "hub/lib/helper.dll"],
		["native", "hub/lib/HELPER.DYLIB"],
		["native", "hub/lib/helper.so"],
		["native", "hub/lib/helper.so.1.2"],
	])("refuses %s in %s", (surface, file) => {
		const findings = inspect({ [file]: "inert" });
		expect(findings).toEqual(refusal(surface, file));
		expect(findings[0]?.reason.endsWith(`: ${file}`)).toBe(true);
	});

	it.each([
		["ical", "ical.js", "ical.js is postponed"],
		["python", "pyodide", "Python runtimes, wheels and bytecode are postponed"],
		["python", "@draftyak/runtime-python", "Python runtimes, wheels and bytecode are postponed"],
		["tools", "@draftyak/tool-calendar-ics", "tool plugins and their runner are postponed"],
		["tools", "@draftyak/lookup-core", "tool plugins and their runner are postponed"],
		["views", "@draftyak/mcp-apps", "passive views are postponed"],
	])("refuses %s staged as %s under another folder name", (surface, name, reason) => {
		const file = "hub/plugins/channel-gmail/node_modules/renamed/package.json";
		expect(inspect({ [file]: { name, version: "1.0.0" } })).toEqual(refusal(surface, file, reason));
	});

	it.each([
		"sdk.tgz",
		"plugins/tool-hello.TGZ",
		"plugins/tool-hello.tar.gz",
		"plugins/tool-hello.tar.zst",
		"plugins/tool-hello.tar",
		"plugins/tool-hello.txz",
		"hub/assets.zip",
		"hub/assets.7z",
		"hub/assets.rar",
	])("refuses the archive %s", (file) => {
		expect(inspect({ [file]: "inert" })).toEqual(
			refusal("archives", file, "only the signed plugin archives are staged"),
		);
	});

	it.each([
		["python", "dist/example.py", "inert", "Python runtimes, wheels and bytecode are postponed"],
		["ical", "node_modules/renamed/package.json", '{"name":"ical.js"}', "ical.js is postponed"],
		["archives", "dist/nested.tgz", "inert", "only the signed plugin archives are staged"],
		["native", "dist/addon.node", "inert", "native build other than the selected one"],
		["native", "dist/addon.node", "MZ", "native build other than the selected one"],
		["native", "dist/addon.node.1", "inert", "native build other than the selected one"],
		["native", "dist/helper.dll", "MZ", "shared libraries are not released"],
		["native", "dist/helper.dylib", "inert", "shared libraries are not released"],
		["native", "dist/helper.so", "inert", "shared libraries are not released"],
		["native", "dist/helper.so.1", "inert", "shared libraries are not released"],
		["programs", "setup.exe", "inert", "a plugin archive holds no programs"],
		["programs", "node.exe", "inert", "a plugin archive holds no programs"],
		["programs", "bin/node", "inert", "a plugin archive holds no programs"],
		["programs", "bin/draftyak-node-linux", "inert", "a plugin archive holds no programs"],
		["programs", "DraftYak.DMG", "inert", "a plugin archive holds no programs"],
		["programs", "draftyak.deb", "inert", "a plugin archive holds no programs"],
		["programs", "dist/windows", "MZ and more", "a plugin archive holds no programs"],
		["programs", "dist/linux", "\x7fELF and more", "a plugin archive holds no programs"],
		[
			"programs",
			"dist/macos",
			Buffer.from("cffaedfe0c000001", "hex"),
			"a plugin archive holds no programs",
		],
		[
			"programs",
			"dist/universal",
			Buffer.from("cafebabe00000002", "hex"),
			"a plugin archive holds no programs",
		],
		[
			"programs",
			"dist/universal-64",
			Buffer.from("cafebabf00000002", "hex"),
			"a plugin archive holds no programs",
		],
		[
			"programs",
			"dist/universal-64-swapped",
			Buffer.from("bfbafeca02000000", "hex"),
			"a plugin archive holds no programs",
		],
		[
			"plugins",
			"nested/draftyak.plugin.json",
			"inert",
			"plugin metadata belongs to no bundled plugin",
		],
	])("refuses %s packed in a signed archive at %s", (surface, file, content, reason) => {
		const archive = pluginArchive("channel-gmail", { [file]: content });
		expect(inspect({ [gmailArchive]: archive })).toEqual(
			refusal(surface, `${gmailArchive}/package/${file}`, reason),
		);
	});
});

it("judges a native build packed in an archive that lies among the prebuilds", () => {
	const linux = desktopTargets[2];
	const archive = "native/prebuilds/linux-x64.node";
	const files = changedTree(
		{
			[gmailArchive]: undefined,
			[archive]: pluginArchive("channel-gmail", { "dist/addon.node": "inert" }),
		},
		linux,
	);
	const bundles = signedData(files).bundles.map((bundle) =>
		bundle.id === "channel-gmail" ? { ...bundle, archive } : bundle,
	);
	signAgain(files, { change: { bundles } });
	expect(judge(files, linux)).toEqual(
		refusal(
			"native",
			`${archive}/package/dist/addon.node`,
			"native build other than the selected one",
		),
	);
});

describe("signed release", () => {
	/** The release manifest with a changed pin for the Gmail archive. */
	const pinned = (change: Readonly<Record<string, string>>): Buffer => {
		const release = signedData(changedTree({}));
		const bundles = release.bundles.map((bundle) =>
			bundle.id === "channel-gmail"
				? { ...bundle, package: { ...bundle.package, ...change } }
				: bundle,
		);
		return Buffer.from(canonicalize({ ...release, bundles }));
	};

	it.each([
		["version", { version: "0.1.1" }],
		["platform", { platform: "linux" }],
		["arch", { arch: "arm64" }],
		["executable", { executable: "draftyak.mjs" }],
		["entry", { entry: "cli/main.mjs" }],
	])("refuses a release signed for another %s", (field, change) => {
		const files = changedTree({});
		signAgain(files, { change });
		expect(judge(files)).toEqual(
			refusal("release", releaseManifest, `signed ${field} differs from the judged release`),
		);
	});

	it.each([
		"README.txt",
		"hub/extra.mjs",
		"native/lib/extra.js",
		"other/THIRD_PARTY_NOTICES",
		`other/${desktopTargets[0].installer}`,
		"release.signature.bak",
	])("refuses the staged file %s that the release does not list", (file) => {
		expect(inspect({ [file]: "inert", [releaseManifest]: signedManifest() })).toEqual(
			refusal("release", file, "file is not in the signed release"),
		);
	});

	it("needs an inventory that the release lists", () => {
		const files = changedTree({});
		signAgain(files, { beside: [windows.installer, ...noticeFiles, stageInventory] });
		expect(judge(files)).toEqual(
			refusal("release", stageInventory, "file is not in the signed release"),
		);
	});

	it("refuses a release that lists its own installer", () => {
		const files = changedTree({});
		signAgain(files, { beside: noticeFiles });
		expect(judge(files)).toEqual(
			refusal("release", windows.installer, "the signed release lists its own installer"),
		);
	});

	it("lets the release list the notices, because an installer may carry them", () => {
		const files = changedTree({});
		signAgain(files, { beside: [windows.installer] });
		expect(judge(files)).toEqual([]);
	});

	describe("inventory", () => {
		type Row = { path: string; sha256: string; bytes: number };
		/** Judge a tree whose inventory the case writes, signed as it is. */
		const described = (content: string | undefined): Finding[] => {
			const files = changedTree({ [stageInventory]: content });
			signAgain(files, { describe: false });
			return judge(files);
		};
		const rows = (): Row[] =>
			JSON.parse(String(trees.get(windows)?.get(stageInventory))).files as Row[];
		const inventoryOf = (files: readonly Row[]) => JSON.stringify({ schemaVersion: 1, files });

		it.each([
			["missing", () => undefined],
			["broken", () => "{"],
			["of another format", () => JSON.stringify({ schemaVersion: 2, files: rows() })],
			[
				"with empty folders, which no installer carries",
				() => JSON.stringify({ schemaVersion: 1, files: rows(), emptyDirectories: ["hub/empty"] }),
			],
			["with a repeated name", () => inventoryOf(rows()).replace("{", '{"schemaVersion":1,')],
			["with unsorted rows", () => inventoryOf(rows().reverse())],
		])("refuses an inventory %s", (_name, content) => {
			expect(described(content())).toEqual(
				refusal("release", stageInventory, "inventory is missing or unreadable"),
			);
		});

		it.each([
			["leaves out", (files: Row[]) => files.filter((row) => row.path !== "hub/hub.mjs")],
			[
				"has an old digest for",
				(files: Row[]) =>
					files.map((row) =>
						row.path === "hub/hub.mjs" ? { ...row, sha256: hash(Buffer.alloc(0)) } : row,
					),
			],
			[
				"has an old size for",
				(files: Row[]) =>
					files.map((row) => (row.path === "hub/hub.mjs" ? { ...row, bytes: 1 } : row)),
			],
		])("refuses an inventory that %s a signed file", (_name, change) => {
			expect(described(inventoryOf(change(rows())))).toEqual(
				refusal("release", "hub/hub.mjs", "inventory does not describe the signed file"),
			);
		});

		it.each([
			["a file the release leaves out", releaseManifest],
			["itself", stageInventory],
		])("refuses an inventory that describes %s", (_name, name) => {
			const added = { path: name, sha256: hash(Buffer.alloc(0)), bytes: 0 };
			const files = [...rows(), added].sort((a, b) => (a.path < b.path ? -1 : 1));
			expect(described(inventoryOf(files))).toEqual(
				refusal("release", name, "inventory describes an extra file"),
			);
		});
	});

	describe("with candidates", () => {
		/** Sign the tree in the hub's second format, with a newer Gmail archive as a candidate. */
		const second = (candidate: Buffer, packageVersion = "0.0.1"): Finding[] => {
			const archive = "candidates/channel-gmail.tgz";
			const files = changedTree({ [archive]: candidate });
			const expectedSurfaceDigest = "0".repeat(64);
			const { bundles } = signedData(files);
			const change = {
				v: 2,
				bundles: bundles.map((bundle) => ({ ...bundle, expectedSurfaceDigest })),
				candidates: bundles.slice(0, 1).map((bundle) => ({
					...bundle,
					archive,
					expectedSurfaceDigest,
					package: {
						...bundle.package,
						version: packageVersion,
						integrity: `sha512-${createHash("sha512").update(candidate).digest("base64")}`,
					},
				})),
			};
			signAgain(files, { change });
			return judge(files);
		};
		const newer = (changes: Readonly<Record<string, string>> = {}): Buffer =>
			pluginArchive("channel-gmail", {
				"package.json": JSON.stringify({ name: "@draftyak/channel-gmail", version: "0.0.1" }),
				"draftyak.plugin.json": JSON.stringify({ ...manifest, version: "0.0.1" }),
				...changes,
			});

		it("accepts a candidate that meets the same rules", () => {
			expect(second(newer())).toEqual([]);
		});

		it("judges the files packed in a candidate", () => {
			expect(second(newer({ "setup.exe": "inert" }))).toEqual(
				refusal("programs", "candidates/channel-gmail.tgz/package/setup.exe"),
			);
		});

		it("refuses a candidate with the version already selected", () => {
			expect(second(pluginArchive("channel-gmail"), "0.0.0")).toContainEqual(
				refusal("release", releaseManifest, "release manifest is missing or unreadable")[0],
			);
		});
	});

	it.each([
		["a changed archive", gmailArchive, pluginArchive("channel-gmail", { "README.md": "new" })],
		["a missing archive", gmailArchive, undefined],
		["a changed hub", "hub/hub.mjs", "export default 1;\n"],
		["a missing library", "native/lib/util.js", undefined],
	])("refuses %s", (_name, file, content) => {
		expect(inspect({ [file]: content, [releaseManifest]: signedManifest() })).toEqual(
			refusal("release", file, "file is missing or differs from the signed release"),
		);
	});

	it.each([
		["missing", undefined],
		["broken", "{"],
		["incomplete", { v: 1, application: "draftyak" }],
	])("requires a release manifest: %s", (_name, content) => {
		expect(inspect({ [releaseManifest]: content })).toEqual([
			...refusal("release", releaseManifest, "release manifest is missing or unreadable"),
			...[...pluginIds]
				.sort()
				.flatMap((id) =>
					refusal("archives", `plugins/${id}.tgz`, "only the signed plugin archives are staged"),
				),
		]);
	});

	it.each([
		["missing", undefined],
		["short", Buffer.alloc(63)],
	])("requires a signature: %s", (_name, content) => {
		expect(inspect({ [releaseSignature]: content })).toEqual(
			refusal("release", releaseSignature, "release signature is missing or not 64 bytes"),
		);
	});

	it.each([
		[
			"integrity",
			{ integrity: `sha512-${Buffer.alloc(64).toString("base64")}` },
			"plugin archive does not match its signed integrity",
		],
		["entry", { entry: "dist/other.mjs" }, "plugin archive lacks its signed entry file"],
	])("compares each archive with its signed %s", (_name, change, reason) => {
		expect(inspect({ [releaseManifest]: pinned(change) })).toEqual(
			refusal("plugins", gmailArchive, reason),
		);
	});

	it("compares each packed version with the signed one", () => {
		const reason = "plugin version differs from the signed release";
		expect(inspect({ [releaseManifest]: pinned({ version: "0.1.0" }) })).toEqual([
			...refusal("plugins", `${gmailArchive}/package/draftyak.plugin.json`, reason),
			...refusal("plugins", `${gmailArchive}/package/package.json`, reason),
		]);
	});

	it("reports an archive it cannot open or unpack instead of skipping it", () => {
		const unreadable = refusal("plugins", gmailArchive, "plugin archive is unreadable");
		expect(inspect({}, windows, gmailArchive)).toEqual(unreadable);
		expect(inspect({ [gmailArchive]: "not an archive" })).toEqual(unreadable);
	});
});

describe("bundled plugins", () => {
	it("follow the hub's install policy", () => {
		const policy = readFileSync(
			path.resolve(import.meta.dirname, "../../../apps/hub/src/plugins/installer/policy.ts"),
			"utf8",
		);
		const quoted = (text = "") => Array.from(text.matchAll(/"([^"]+)"/g), (match) => match[1]);
		expect(quoted(/\bBUNDLED_PLUGIN_IDS = \[([^\]]*)\]/.exec(policy)?.[1])).toEqual(pluginIds);
		const bindings = policy.matchAll(
			/"([^"]+)":\s*\{\s*kind:\s*"([^"]+)",\s*profiles:\s*\[([^\]]*)\],?\s*\}/g,
		);
		expect(
			Object.fromEntries(
				Array.from(bindings, ([, id, kind, profiles]) => [
					id,
					{ kind, profiles: quoted(profiles) },
				]),
			),
		).toEqual(pilotPlugins);
	});

	it.each(pluginIds)("requires %s", (id) => {
		const folder = `hub/plugins/${id}`;
		expect(
			inspect({
				[`${folder}/draftyak.plugin.json`]: undefined,
				[`${folder}/package.json`]: undefined,
				[`${folder}/dist/index.mjs`]: undefined,
			}),
		).toEqual(refusal("plugins", `${folder}/draftyak.plugin.json`, "bundled plugin is missing"));
	});

	it("knows the hub's own migrations for plugins", () => {
		const folder = path.resolve(import.meta.dirname, "../../../apps/hub/src/plugins");
		const files = readdirSync(folder, { encoding: "utf8", recursive: true })
			.filter((file) => file.endsWith(".sql"))
			.map((file) => `hub/plugins/${file.replaceAll(path.sep, "/")}`);
		expect(files.sort()).toEqual(registryMigrations);
	});

	it.each([
		["hub/plugins/channel-hello/draftyak.plugin.json", "hub/plugins/channel-hello"],
		["hub/plugins/tool-hello/dist/index.mjs", "hub/plugins/tool-hello"],
		["hub/plugins/constructor/index.mjs", "hub/plugins/constructor"],
		["hub/plugins/activation/index.mjs", "hub/plugins/activation"],
		["hub/plugins/registry/index.mjs", "hub/plugins/registry"],
		["hub/plugins/registry/migrations/9999_added.sql", "hub/plugins/registry"],
		["hub/plugins/index.mjs", "hub/plugins/index.mjs"],
	])("refuses %s beside the five", (file, reported) => {
		expect(inspect({ [file]: "inert" })).toEqual(
			refusal("plugins", reported, "only the five bundled plugins are staged"),
		);
	});

	// No signed release can list two paths that differ only in case.
	it.each([
		[
			"hub/plugins/Channel-Gmail/index.mjs",
			"hub/plugins/Channel-Gmail",
			"only the five bundled plugins are staged",
		],
		[
			"hub/Plugins/channel-gmail/index.mjs",
			"hub/Plugins/channel-gmail",
			"only the five bundled plugins are staged",
		],
		[
			"hub/plugins/channel-gmail/DraftYak.Plugin.json",
			"hub/plugins/channel-gmail/DraftYak.Plugin.json",
			"plugin metadata belongs to no bundled plugin",
		],
	])("refuses %s, which differs from a bundled plugin only in case", (file, reported, reason) => {
		expect(inspect({ [file]: "inert", [releaseManifest]: signedManifest() })).toEqual([
			...refusal("release", file, "file is not in the signed release"),
			...refusal("plugins", reported, reason),
		]);
	});

	it.each([
		"draftyak.plugin.json",
		"cli/draftyak.plugin.json",
		"hub/plugins/channel-gmail/nested/draftyak.plugin.json",
		"hub/plugins/channel-gmail/draftyak.plugin.yaml",
	])("refuses plugin metadata at %s", (file) => {
		expect(inspect({ [file]: pluginManifest("channel-gmail") })).toEqual(
			refusal("plugins", file, "plugin metadata belongs to no bundled plugin"),
		);
	});

	it("reports a manifest it cannot open instead of skipping it", () => {
		expect(inspect({}, windows, gmail)).toEqual(
			refusal("plugins", gmail, "plugin manifest is unreadable"),
		);
	});

	it("keeps an AI provider to its own network profile", () => {
		const file = "hub/plugins/ai-messages-api/draftyak.plugin.json";
		const content = { ...pluginManifest("ai-chat-completions"), id: "ai-messages-api" };
		expect(validateManifest(JSON.stringify(content)).ok).toBe(true);
		expect(inspect({ [file]: content })).toEqual(
			refusal("plugins", file, "network access differs from the plugin's pilot profile"),
		);
	});
});

const manifest = { ...pluginManifest("channel-gmail"), id: "channel-gmail" };
const hello = {
	...JSON.parse(
		readFileSync(
			path.resolve(import.meta.dirname, "../../../plugins/channel-hello/draftyak.plugin.json"),
			"utf8",
		),
	),
	id: manifest.id,
};
const tool = {
	...manifest,
	kind: "tool",
	contract: { extension: "io.github.draftyak/tool", version: 1 },
	auth: { kind: "none", scopes: [], requiredGrantedScopes: [] },
	dataClasses: ["tool.kb.lookup"],
	egress: { rules: [] },
	send: undefined,
	tool: {
		kinds: [
			{
				kind: "kb.lookup",
				inputs: ["topic"],
				output: { dataClass: "tool.kb.lookup", maxBytes: 1024 },
			},
		],
	},
};

describe.each([
	["staged folder", "hub/plugins/channel-gmail"],
	["signed archive", `${gmailArchive}/package`],
])("the %s of a bundled plugin", (_copy, folder) => {
	const packed = folder.startsWith(gmailArchive);
	const file = `${folder}/draftyak.plugin.json`;
	const metadata = `${folder}/package.json`;
	/** Inspect a tree after replacing one file of this copy, or leaving it out if undefined. */
	const change = (name: string, content: unknown): Finding[] => {
		const data =
			content === undefined || typeof content === "string" ? content : JSON.stringify(content);
		return inspect(
			packed
				? { [gmailArchive]: pluginArchive("channel-gmail", { [name]: data }) }
				: { [`${folder}/${name}`]: data },
		);
	};

	it.each([
		["a tool plugin", tool, "tool plugins are postponed"],
		["a template send", hello, "template sends are postponed"],
		[
			"another bundled plugin's manifest",
			{ ...pluginManifest("channel-slack"), id: "channel-slack" },
			"plugin manifest names another plugin or kind",
		],
		[
			"another kind under the same id",
			{ ...pluginManifest("ai-messages-api"), id: manifest.id },
			"plugin manifest names another plugin or kind",
		],
		[
			"network rules of its own",
			{ ...hello, send: undefined },
			"network access differs from the plugin's pilot profile",
		],
		[
			"another plugin's network profile",
			{ ...pluginManifest("channel-slack"), id: manifest.id },
			"network access differs from the plugin's pilot profile",
		],
		[
			"a URL as its credential",
			{ ...manifest, auth: { kind: "url-secret", scopes: [], requiredGrantedScopes: [] } },
			"secrets in URLs are refused",
		],
		[
			"a declared secret URL",
			{
				...manifest,
				credentials: {
					mode: "brokered",
					urlSecrets: [{ name: "feed", label: "Feed", help: "Paste the feed address" }],
				},
			},
			"secrets in URLs are refused",
		],
	])("refuses %s even when its manifest is valid", (_name, content, reason) => {
		expect(validateManifest(JSON.stringify(content)).ok).toBe(true);
		expect(change("draftyak.plugin.json", content)).toEqual(refusal("plugins", file, reason));
	});

	it.each([
		["another runtime", { ...manifest, runtime: "python" }, "RUNTIME_UNSUPPORTED"],
		["an unknown field", { ...manifest, added: true }, "MANIFEST_INVALID"],
		["broken JSON", "{", "MANIFEST_INVALID"],
	])("refuses a manifest with %s", (_name, content, code) => {
		expect(change("draftyak.plugin.json", content)).toEqual(
			refusal("plugins", file, `plugin manifest is refused (${code})`),
		);
	});

	it("needs a manifest", () => {
		expect(change("draftyak.plugin.json", undefined)).toEqual(
			refusal("plugins", file, "bundled plugin is missing"),
		);
	});

	it.each([
		["no package.json", undefined],
		["an unnamed package", {}],
		["a package name that is not text", { name: 1 }],
		["another package", { name: "@draftyak/channel-discord" }],
	])("refuses %s", (_name, content) => {
		expect(change("package.json", content)).toEqual(
			refusal("plugins", metadata, "package metadata is missing or does not name this plugin"),
		);
	});

	it.each(["not JSON", "[]", '{"name":"first","name":"second"}'])(
		"refuses package metadata it cannot read: %s",
		(content) => {
			expect(change("package.json", content)).toEqual(
				refusal("metadata", metadata, "package metadata is unreadable"),
			);
		},
	);

	it("may use the read-only Gmail profile", () => {
		const readonly = { ...manifest, egress: { profile: "gmail-readonly-v1" }, send: undefined };
		expect(change("draftyak.plugin.json", readonly)).toEqual([]);
	});

	it.each([
		[
			"a scoped id",
			"draftyak.plugin.json",
			pluginManifest("channel-gmail"),
			"the hub installs only the unscoped plugin id",
		],
		[
			"another manifest version",
			"draftyak.plugin.json",
			{ ...manifest, version: "0.1.0" },
			"plugin version differs from the signed release",
		],
		[
			"another package version",
			"package.json",
			{ name: "@draftyak/channel-gmail", version: "0.1.0" },
			"plugin version differs from the signed release",
		],
	])(`${packed ? "refuses" : "accepts"} %s`, (_name, name, content, reason) => {
		expect(change(name, content)).toEqual(
			packed ? refusal("plugins", `${folder}/${name}`, reason) : [],
		);
	});
});

describe("native builds", () => {
	const native = {
		name: "better-sqlite3-multiple-ciphers",
		version: "13.0.3",
		main: "lib/index.js",
	};
	const selected = "native/prebuilds/win32-x64.node";
	const missing = "the target's native build is missing or empty";
	const entry = "native entry file is missing or empty";
	const metadata = "native package metadata is unreadable or names another package";
	const recipe = "native package is not built for N-API 10";

	it.each([
		["an empty native build", selected, "", missing],
		["an empty native entry", "native/lib/index.js", "", entry],
		["no native entry", "native/lib/index.js", undefined, entry],
		["no native package.json", "native/package.json", undefined, metadata],
		["another native package", "native/package.json", { ...native, name: "other" }, metadata],
		["another native version", "native/package.json", { ...native, version: "13.0.2" }, metadata],
		["another native entry", "native/package.json", { ...native, main: "index.js" }, metadata],
		[
			"an install script",
			"native/package.json",
			{ ...native, scripts: { install: "node-gyp rebuild" } },
			"native package runs an install script",
		],
		["another N-API version", "native/binding.gyp", "NAPI_VERSION=9", recipe],
		["no build recipe", "native/binding.gyp", undefined, recipe],
	])("refuses %s in the staged tree", (_name, file, content, reason) => {
		expect(inspect({ [file]: content })).toEqual(refusal("native", file, reason));
	});

	it.each([
		["no native package", () => undefined, 2],
		["another native package", (row: object) => ({ ...row, version: "13.0.2" }), 1],
		["another integrity", (row: object) => ({ ...row, integrity: "sha512-short" }), 1],
		["an unknown field", (row: object) => ({ ...row, added: true }), 1],
	])("refuses a bundle.json that declares %s", (_name, change, count) => {
		const bundle = JSON.parse(String(trees.get(windows)?.get("bundle.json")));
		const findings = inspect({ "bundle.json": { ...bundle, native: change(bundle.native) } });
		expect(findings).toHaveLength(count);
		expect(findings[0]).toEqual(
			refusal("native", "bundle.json", "native package is not the reviewed one")[0],
		);
	});

	it.each([
		["no build", {}],
		["another target", { "linux-x64": "native/prebuilds/linux-x64.node" }],
		["another file", { "win32-x64": "native/prebuilds/linux-x64.node" }],
		["a second build", { "win32-x64": selected, "linux-x64": "native/prebuilds/linux-x64.node" }],
	])("refuses a bundle.json that binds %s", (_name, bindings) => {
		const bundle = JSON.parse(String(trees.get(windows)?.get("bundle.json")));
		const native = { ...bundle.native, bindings };
		expect(inspect({ "bundle.json": { ...bundle, native } })).toEqual(
			refusal("native", "bundle.json", "native binding is not the selected target's"),
		);
	});

	it.each([
		"native/prebuilds/README.md",
		"native/prebuilds/linux-x64.node",
		"native/prebuilds/win32-arm64.node",
		"hub/native/win32-x64.node",
		"cli/LICENSE.node",
		"hub/addon.NODE",
	])("refuses %s in the win-x64 stage", (file) => {
		expect(inspect({ [file]: "inert" })).toEqual(
			refusal("native", file, "native build other than the selected one"),
		);
	});

	it.each(desktopTargets)("requires the $platform-$arch build itself", (target) => {
		const platform = target.platform === "win" ? "win32" : target.platform;
		const file = `native/prebuilds/${platform}-${target.arch}.node`;
		expect(inspect({ [file]: undefined }, target)).toEqual(refusal("native", file, missing));
	});

	it.each([
		["missing metadata", undefined],
		["broken metadata", "{"],
		["no target", {}],
		["a target that is not text", { target: { platform: ["win"], arch: "x64" } }],
		["a target outside the pilot", { target: { platform: "win", arch: "arm64" } }],
	])("refuses a bundle with %s", (_name, content) => {
		expect(inspect({ "bundle.json": content })).toEqual(
			refusal("native", "bundle.json", "no pilot target can be read"),
		);
	});
});

it("never repeats file content in a finding", () => {
	const marker = "private-marker";
	const findings = inspect({
		"bundle.json": { target: { platform: marker, arch: marker } },
		"hub/plugins/channel-gmail/package.json": `{"name":"${marker}"`,
		[gmail]: { ...pluginManifest("channel-gmail"), runtime: marker },
		"hub/plugins/channel-slack/draftyak.plugin.json": marker,
		"hub/plugins/ai-messages-api/draftyak.plugin.json": {
			...pluginManifest("ai-messages-api"),
			id: marker,
		},
		[gmailArchive]: pluginArchive("channel-gmail", {
			"package.json": `{"name":"${marker}"`,
			"draftyak.plugin.json": marker,
		}),
		"plugins/channel-slack.tgz": marker,
	});
	expect(findings.map((finding) => finding.check)).toEqual([
		"pilot-surfaces:plugins",
		"pilot-surfaces:metadata",
		"pilot-surfaces:metadata",
		"pilot-surfaces:plugins",
		"pilot-surfaces:plugins",
		"pilot-surfaces:plugins",
		"pilot-surfaces:plugins",
		"pilot-surfaces:native",
	]);
	expect(JSON.stringify(findings)).not.toContain(marker);
});
