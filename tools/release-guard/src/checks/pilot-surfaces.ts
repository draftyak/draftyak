import { createHash } from "node:crypto";
import { validateManifest } from "@draftyak/protocol/manifest";
import { HUB_MIGRATION_FILES } from "../../../bundle-hub/src/hub-migrations.ts";
import { jsonValue } from "../../../bundle-hub/src/inventory.ts";
import {
	type NativeAppReleaseManifest,
	parseNativeAppRelease,
} from "../../../native-app-release/src/manifest.ts";
import { MANIFEST_FILE, SIGNATURE_FILE } from "../../../native-app-release/src/paths.ts";
import type { Finding } from "../guard.ts";
import { type FileRecord, object } from "../integrity.ts";
import { unpack } from "../tar.ts";

/** The installer and the only native build each pilot target ships. */
export const pilotTargets: Readonly<
	Record<string, { readonly installer: string; readonly native: string }>
> = {
	"win-x64": { installer: ".exe", native: "win32-x64" },
	"darwin-arm64": { installer: ".dmg", native: "darwin-arm64" },
	"linux-x64": { installer: ".deb", native: "linux-x64" },
};

/** The bundled plugins, with the kind and network profiles the hub's install policy admits. */
export const pilotPlugins: Readonly<
	Record<string, { readonly kind: "channel" | "ai-provider"; readonly profiles: readonly string[] }>
> = {
	"channel-gmail": { kind: "channel", profiles: ["gmail-v1", "gmail-readonly-v1"] },
	"channel-slack": { kind: "channel", profiles: ["slack-v1"] },
	"ai-messages-api": { kind: "ai-provider", profiles: ["messages-api-v1"] },
	"ai-responses-api": { kind: "ai-provider", profiles: ["responses-api-v1"] },
	"ai-chat-completions": { kind: "ai-provider", profiles: ["chat-completions-v1"] },
};

// The hub stages its own registry migration under plugins/, beside the bundled plugins.
const hubMigrations: ReadonlySet<string> = new Set(
	HUB_MIGRATION_FILES.map((file) => `hub/${file}`),
);

interface Surface {
	readonly name: string;
	readonly reason: string;
	readonly file: RegExp;
	/** Tested against the name in every staged package.json. */
	readonly module?: RegExp;
}

const refused: readonly Surface[] = [
	{
		name: "python",
		reason: "Python runtimes, wheels and bytecode are postponed",
		file: /(?:^|\/)(?:__pycache__|(?:dist|site)-packages|python\.framework|pythonw?[\d.]*(?:\.exe)?|(?:lib)?python\d[\w.]*|python_stdlib\.zip|(?:pyodide|python-runtime|runtime-python)[\w.-]*)(?:\/|$)|\.(?:whl|py[cdiowz]?)$/i,
		module: /^(?:pyodide|@draftyak\/runtime-python)$/i,
	},
	{
		name: "tools",
		reason: "tool plugins and their runner are postponed",
		file: /(?:^|\/)@draftyak\/(?:lookup-core|tool-[^/]+)\//i,
		module: /^@draftyak\/(?:lookup-core|tool-.+)$/i,
	},
	{
		name: "ical",
		reason: "ical.js is postponed",
		file: /(?:^|\/)ical(?:[.-][\w.-]*)?\.[cm]?js(?:\/|$)/i,
		module: /^ical\.js$/i,
	},
	{ name: "mcpb", reason: "MCP bundles are postponed", file: /\.mcpb$/i },
	{
		name: "views",
		reason: "passive views are postponed",
		file: /(?:^|\/)(?:(?:draft|send-status)-v1\.html|views\.manifest\.json)$/i,
		module: /^@draftyak\/mcp-apps$/i,
	},
	{ name: "mobile", reason: "mobile packages are postponed", file: /\.(?:aab|apks?|ipa|xapk)$/i },
	{
		name: "installers",
		reason: "only .exe, .dmg and .deb installers are released",
		file: /\.(?:appimage|appx(?:bundle)?|flatpak|msi|msix(?:bundle)?|pkg|rpm|snap)$/i,
	},
	{
		name: "updater",
		reason: "the pilot has no updater",
		file: /(?:^|\/)(?:latest(?:[.-][\w.-]*)?\.(?:json|ya?ml)|app-update\.ya?ml|appcast\.xml)$|\.(?:blockmap|sig|zsync)$|\.(?:app|appimage)\.tar\.gz$|\.(?:msi|nsis)\.zip$/i,
	},
];

const archiveName = /\.(?:7z|rar|tar(?:\.\w+)?|t(?:bz2?|gz|xz|zst)|zip)$/i;

type Read = (file: string) => Buffer;
type Refuse = (surface: string, reason: string, file: string) => void;

/** One copy of a bundled plugin: its staged folder, or the package inside its signed archive. */
interface PluginCopy {
	readonly id: string;
	readonly folder: string;
	/** Set for the signed copy only, which is the one the hub installs. */
	readonly version?: string;
}

interface SignedPlugins {
	readonly archives: Set<string>;
	/** Every packed file, named as if its archive were a folder. */
	readonly files: Map<string, Buffer>;
	readonly copies: PluginCopy[];
}

function metadata(read: Read, file: string): Record<string, unknown> {
	return object(jsonValue(read(file).toString("utf8")));
}

function selectedNative(read: Read): string | undefined {
	try {
		const { platform, arch } = object(metadata(read, "bundle.json").target);
		return typeof platform === "string" && typeof arch === "string"
			? pilotTargets[`${platform}-${arch}`]?.native
			: undefined;
	} catch {
		return undefined;
	}
}

function signedRelease(read: Read): NativeAppReleaseManifest | undefined {
	try {
		return parseNativeAppRelease(read(MANIFEST_FILE));
	} catch {
		return undefined;
	}
}

/** Match the tree to its signed release and unpack the five plugin archives that release names. */
function signedPlugins(
	staged: ReadonlyMap<string, FileRecord>,
	read: Read,
	refuse: Refuse,
): SignedPlugins {
	const signed: SignedPlugins = { archives: new Set(), files: new Map(), copies: [] };
	// Presence only: the guard has no release key to verify the signature with.
	if (staged.get(SIGNATURE_FILE)?.bytes !== 64)
		refuse("release", "release signature is missing or not 64 bytes", SIGNATURE_FILE);
	const release = signedRelease(read);
	if (!release) {
		refuse("release", "release manifest is missing or unreadable", MANIFEST_FILE);
		return signed;
	}
	const changed = new Set<string>();
	for (const file of release.files) {
		const found = staged.get(file.path);
		if (found && found.sha256 === file.sha256 && found.bytes === file.bytes) continue;
		changed.add(file.path);
		refuse("release", "file is missing or differs from the signed release", file.path);
	}
	for (const { id, archive, package: pin } of release.bundles) {
		signed.archives.add(archive);
		if (changed.has(archive)) continue;
		try {
			const bytes = read(archive);
			const files = unpack(bytes);
			if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== pin.integrity)
				refuse("plugins", "plugin archive does not match its signed integrity", archive);
			if (!files.has(`package/${pin.entry}`))
				refuse("plugins", "plugin archive lacks its signed entry file", archive);
			for (const [file, content] of files) signed.files.set(`${archive}/${file}`, content);
			signed.copies.push({ id, folder: `${archive}/package`, version: pin.version });
		} catch {
			refuse("plugins", "plugin archive is unreadable", archive);
		}
	}
	return signed;
}

/** The hub's install policy for one bundled plugin. */
function pluginProblem(read: Read, { id, version }: PluginCopy, file: string): string | undefined {
	let bytes: Buffer;
	try {
		bytes = read(file);
	} catch {
		return "plugin manifest is unreadable";
	}
	const checked = validateManifest(bytes);
	if (!checked.ok) {
		const codes = new Set(checked.problems.map((problem) => problem.code));
		return `plugin manifest is refused (${[...codes].join(", ")})`;
	}
	const { manifest } = checked;
	if (manifest.kind === "tool") return "tool plugins are postponed";
	if (manifest.kind === "channel" && manifest.send?.render === "json-template")
		return "template sends are postponed";
	const plugin = pilotPlugins[id];
	const scoped = `@draftyak/${id}`;
	if (!plugin || manifest.kind !== plugin.kind || ![id, scoped].includes(manifest.id))
		return "plugin manifest names another plugin or kind";
	// The plugin sources declare the scoped package name, which the hub's installer refuses.
	if (version !== undefined && manifest.id === scoped)
		return "the hub installs only the unscoped plugin id";
	if (version !== undefined && manifest.version !== version)
		return "plugin version differs from the signed release";
	if (!("profile" in manifest.egress) || !plugin.profiles.includes(manifest.egress.profile))
		return "network access differs from the plugin's pilot profile";
	if (manifest.auth.kind === "url-secret" || manifest.credentials.urlSecrets.length > 0)
		return "secrets in URLs are refused";
	return undefined;
}

/**
 * Refuse everything the desktop pilot postponed from one staged target, and require the signed
 * release from which its hub installs the bundled plugins.
 * This sees file names and metadata, not code compiled into a bundle or an installer.
 */
export function pilotSurfaces(files: readonly FileRecord[], read: Read): Finding[] {
	const findings: Finding[] = [];
	const refuse: Refuse = (surface, reason, file) => {
		findings.push({ check: `pilot-surfaces:${surface}`, reason: `${reason}: ${file}` });
	};
	const staged = new Map(files.map((file) => [file.path, file]));
	const signed = signedPlugins(staged, read, refuse);
	const present = new Set([...staged.keys(), ...signed.files.keys()]);
	const open: Read = (file) => signed.files.get(file) ?? read(file);

	const packages = new Map<string, Record<string, unknown> | undefined>();
	for (const file of present) {
		if (/(?:^|\/)package\.json$/i.test(file)) {
			packages.set(file, undefined);
			try {
				packages.set(file, metadata(open, file));
			} catch {
				refuse("metadata", "package metadata is unreadable", file);
			}
		}
		const name = packages.get(file)?.name;
		const postponed = refused.filter(
			(surface) =>
				surface.file.test(file) || (typeof name === "string" && surface.module?.test(name)),
		);
		for (const surface of postponed) refuse(surface.name, surface.reason, file);
		if (!postponed.length && archiveName.test(file) && !signed.archives.has(file))
			refuse("archives", "only the five signed plugin archives are staged", file);
	}

	const copies: readonly PluginCopy[] = [
		...Object.keys(pilotPlugins).map((id) => ({ id, folder: `hub/plugins/${id}` })),
		...signed.copies,
	];
	const manifests = new Set(copies.map(({ folder }) => `${folder}/draftyak.plugin.json`));
	const strangers = new Set<string>();
	for (const file of present) {
		if (hubMigrations.has(file)) continue;
		const [hub = "", folder = "", id = "", ...rest] = file.split("/");
		if (
			`${hub}/${folder}`.toLowerCase() === "hub/plugins" &&
			!signed.archives.has(file) &&
			!signed.files.has(file) &&
			(`${hub}/${folder}` !== "hub/plugins" || !rest.length || !Object.hasOwn(pilotPlugins, id))
		)
			strangers.add([hub, folder, ...(id ? [id] : [])].join("/"));
		else if (/(?:^|\/)draftyak\.plugin\.[^/]*$/i.test(file) && !manifests.has(file))
			refuse("plugins", "plugin metadata belongs to no bundled plugin", file);
	}
	for (const file of strangers) refuse("plugins", "only the five bundled plugins are staged", file);
	for (const copy of copies) {
		const file = `${copy.folder}/draftyak.plugin.json`;
		if (!present.has(file)) {
			refuse("plugins", "bundled plugin is missing", file);
			continue;
		}
		const problem = pluginProblem(open, copy, file);
		if (problem) refuse("plugins", problem, file);
		const packageFile = `${copy.folder}/package.json`;
		const found = packages.get(packageFile);
		if (found ? found.name !== `@draftyak/${copy.id}` : !packages.has(packageFile))
			refuse("plugins", "package metadata is missing or does not name this plugin", packageFile);
		else if (found && copy.version !== undefined && found.version !== copy.version)
			refuse("plugins", "plugin version differs from the signed release", packageFile);
	}

	const native = selectedNative(read);
	if (!native) {
		refuse("native", "no pilot target can be read", "bundle.json");
		return findings;
	}
	const selected = `native/prebuilds/${native}.node`;
	if (!staged.has(selected)) refuse("native", "the target's native build is missing", selected);
	for (const file of present) {
		// LICENSE.node is the license text of the staged Node.
		if (/\.node$/i.test(file) && file !== "LICENSE.node" && file !== selected)
			refuse("native", "native build other than the selected one", file);
	}
	return findings;
}
