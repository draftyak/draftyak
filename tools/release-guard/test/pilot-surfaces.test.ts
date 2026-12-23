import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { validateManifest } from "@draftyak/protocol/manifest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type NativeAppReleasePackage,
	nativeAppReleaseBytes,
	parseNativeAppRelease,
} from "../../native-app-release/src/index.ts";
import { pilotPlugins, pilotSurfaces } from "../src/checks/pilot-surfaces.ts";
import type { Finding } from "../src/guard.ts";
import { hash, inventory, read } from "../src/integrity.ts";
import {
	buildDesktopStage,
	type DesktopTarget,
	desktopTargets,
	pluginArchive,
	pluginIds,
	pluginManifest,
	releaseManifest,
	signedAgain,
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

/**
 * Inspect one accepted tree after replacing files, or deleting those set to undefined. The tree
 * is signed again unless the case brings its own release manifest, so it breaks only its own rule.
 */
function inspect(
	changes: Readonly<Record<string, unknown>> = {},
	target: DesktopTarget = desktopTargets[0],
	unreadable = "",
): Finding[] {
	const files = new Map(trees.get(target));
	for (const [file, content] of Object.entries(changes)) {
		if (content === undefined) files.delete(file);
		else if (content instanceof Uint8Array) files.set(file, Buffer.from(content));
		else
			files.set(file, Buffer.from(typeof content === "string" ? content : JSON.stringify(content)));
	}
	if (!Object.hasOwn(changes, releaseManifest))
		files.set(releaseManifest, Buffer.from(signedAgain((file) => files.get(file))));
	return pilotSurfaces(
		[...files].map(([file, bytes]) => ({ path: file, sha256: hash(bytes), bytes: bytes.length })),
		(file) => {
			const bytes = files.get(file);
			if (!bytes || file === unreadable) throw new Error(`cannot open C:/private/${file}`);
			return bytes;
		},
	);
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
		const release = parseNativeAppRelease(signedManifest());
		const moved = (file: string) => file.replace(/^plugins\//, `${folder}/`);
		const changes: Record<string, unknown> = {
			[releaseManifest]: nativeAppReleaseBytes({
				...release,
				bundles: release.bundles.map((bundle) => ({ ...bundle, archive: moved(bundle.archive) })),
				files: release.files
					.map((file) => ({ ...file, path: moved(file.path) }))
					.sort((a, b) => (a.path < b.path ? -1 : 1)),
			}),
		};
		for (const { archive } of release.bundles) {
			changes[archive] = undefined;
			changes[moved(archive)] = trees.get(windows)?.get(archive);
		}
		expect(inspect(changes)).toEqual([]);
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
			refusal("archives", file, "only the five signed plugin archives are staged"),
		);
	});

	it.each([
		["python", "dist/example.py", "inert", "Python runtimes, wheels and bytecode are postponed"],
		["ical", "node_modules/renamed/package.json", '{"name":"ical.js"}', "ical.js is postponed"],
		["archives", "dist/nested.tgz", "inert", "only the five signed plugin archives are staged"],
		["native", "dist/addon.node", "inert", "native build other than the selected one"],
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

describe("signed release", () => {
	/** The release manifest with a changed pin for the Gmail archive. */
	const pinned = (change: Partial<NativeAppReleasePackage>): Uint8Array => {
		const release = parseNativeAppRelease(signedManifest());
		return nativeAppReleaseBytes({
			...release,
			bundles: release.bundles.map((bundle) =>
				bundle.id === "channel-gmail"
					? { ...bundle, package: { ...bundle.package, ...change } }
					: bundle,
			),
		});
	};

	it.each([
		["a changed archive", gmailArchive, pluginArchive("channel-gmail", { "README.md": "new" })],
		["a missing archive", gmailArchive, undefined],
		["a changed hub", "hub/hub.mjs", "export default 1;\n"],
		["a missing library", "native/lib/index.js", undefined],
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
					refusal(
						"archives",
						`plugins/${id}.tgz`,
						"only the five signed plugin archives are staged",
					),
				),
		]);
	});

	it.each([
		["missing", undefined],
		["short", Buffer.alloc(63)],
	])("requires a signature: %s", (_name, content) => {
		expect(inspect({ "release.signature": content })).toEqual(
			refusal("release", "release.signature", "release signature is missing or not 64 bytes"),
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

	it.each([
		["hub/plugins/channel-hello/draftyak.plugin.json", "hub/plugins/channel-hello"],
		["hub/plugins/tool-hello/dist/index.mjs", "hub/plugins/tool-hello"],
		["hub/plugins/constructor/index.mjs", "hub/plugins/constructor"],
		["hub/plugins/Channel-Gmail/index.mjs", "hub/plugins/Channel-Gmail"],
		["hub/Plugins/channel-gmail/index.mjs", "hub/Plugins/channel-gmail"],
		["hub/plugins/registry/index.mjs", "hub/plugins/registry"],
		["hub/plugins/index.mjs", "hub/plugins/index.mjs"],
	])("refuses %s beside the five", (file, reported) => {
		expect(inspect({ [file]: "inert" })).toEqual(
			refusal("plugins", reported, "only the five bundled plugins are staged"),
		);
	});

	it.each([
		"draftyak.plugin.json",
		"cli/draftyak.plugin.json",
		"hub/plugins/channel-gmail/nested/draftyak.plugin.json",
		"hub/plugins/channel-gmail/DraftYak.Plugin.json",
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
	it.each([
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
		expect(inspect({ [file]: undefined }, target)).toEqual(
			refusal("native", file, "the target's native build is missing"),
		);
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
