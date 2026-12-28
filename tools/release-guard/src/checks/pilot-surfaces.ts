import { createHash } from "node:crypto";
import { validateManifest } from "@draftyak/protocol/manifest";
import type { Finding } from "../guard.ts";
import { type FileRecord, object, strictJson } from "../integrity.ts";
import { nativeProblems, PREBUILDS } from "../native-build.ts";
import {
	RELEASE_INVENTORY,
	RELEASE_MANIFEST,
	RELEASE_SIGNATURE,
	type SignedRelease,
	signedInventory,
	signedRelease,
} from "../signed-release.ts";
import { unpack } from "../tar.ts";
import type { NodeSource } from "../trusted-node.ts";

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

/** The hub's own migrations for plugins, the only other files it keeps under plugins/. */
export const registryMigrations: readonly string[] = [
	"hub/plugins/activation/migrations/0001_instances.sql",
	"hub/plugins/registry/migrations/0001_registry.sql",
	"hub/plugins/registry/migrations/0002_candidates.sql",
];

/** The only file that the installed app starts in the bundled Node. */
const HUB_ENTRY = "hub/hub.mjs";

/** The release that the rest of the guard judges, which the signed one has to be. */
export interface JudgedRelease {
	readonly version: string;
	/** Undefined unless exactly one Node is recorded; its absence is a finding elsewhere. */
	readonly node:
		| { readonly path: string; readonly source: Pick<NodeSource, "platform" | "arch"> }
		| undefined;
	/** The files that lie beside the signed tree: what ships it, and the notices with their SBOM. */
	readonly installers: readonly string[];
	readonly notices: readonly string[];
}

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
const nativeAddon = /\.node(?:\.\d+)*$/i;
const sharedLibrary = /\.(?:dll|dylib|so)(?:\.\d+)*$/i;
const programName = /\.(?:deb|dmg|exe)$|(?:^|\/)(?:node|draftyak-node-[^/]+)$/i;
// Windows (MZ), Linux (ELF) and macOS (Mach-O, thin or universal) programs, whatever their name.
const programStart = /^(?:4d5a|7f454c46|feedfac[ef]|c[ef]faedfe|cafebab[ef]|b[ef]bafeca)/;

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
	return strictJson(read(file), file);
}

/** The result, or undefined if anything it reads is missing or malformed. */
function attempt<T>(action: () => T): T | undefined {
	try {
		return action();
	} catch {
		return undefined;
	}
}

const same = (a: FileRecord | undefined, b: FileRecord): boolean =>
	a !== undefined && a.sha256 === b.sha256 && a.bytes === b.bytes;

/** The signed release has to be the judged one, and to start the hub in the authenticated Node. */
function compareIdentity(release: SignedRelease, { version, node }: JudgedRelease, refuse: Refuse) {
	const differs = {
		version: release.version !== version,
		entry: release.entry !== HUB_ENTRY,
		...(node && {
			platform:
				release.platform !== (node.source.platform === "win" ? "win32" : node.source.platform),
			arch: release.arch !== node.source.arch,
			executable: release.executable !== node.path,
		}),
	};
	for (const [name, wrong] of Object.entries(differs))
		if (wrong)
			refuse("release", `signed ${name} differs from the judged release`, RELEASE_MANIFEST);
}

/** The hub admits a tree only if it holds the listed files, the manifest, the signature and no more. */
function compareTree(
	release: SignedRelease,
	{ installers, notices }: JudgedRelease,
	staged: ReadonlyMap<string, FileRecord>,
	refuse: Refuse,
): ReadonlySet<string> {
	const known = new Set([RELEASE_MANIFEST, RELEASE_SIGNATURE, ...installers, ...notices]);
	const changed = new Set<string>();
	for (const file of release.files) {
		known.add(file.path);
		if (installers.includes(file.path))
			refuse("release", "the signed release lists its own installer", file.path);
		if (same(staged.get(file.path), file)) continue;
		changed.add(file.path);
		refuse("release", "file is missing or differs from the signed release", file.path);
	}
	for (const file of staged.keys())
		if (!known.has(file)) refuse("release", "file is not in the signed release", file);
	return changed;
}

/** inventory.json describes every signed file except itself. */
function compareInventory(release: SignedRelease, read: Read, refuse: Refuse): void {
	const rows = attempt(() => signedInventory(read(RELEASE_INVENTORY)));
	if (!rows) {
		refuse("release", "inventory is missing or unreadable", RELEASE_INVENTORY);
		return;
	}
	const described = new Map(rows.map((file) => [file.path, file]));
	for (const file of release.files) {
		if (file.path === RELEASE_INVENTORY) continue;
		if (!same(described.get(file.path), file))
			refuse("release", "inventory does not describe the signed file", file.path);
		described.delete(file.path);
	}
	for (const file of described.keys()) refuse("release", "inventory describes an extra file", file);
}

/** Match the tree to its signed release and unpack the plugin archives that release names. */
function signedPlugins(
	staged: ReadonlyMap<string, FileRecord>,
	judged: JudgedRelease,
	read: Read,
	refuse: Refuse,
): SignedPlugins {
	const signed: SignedPlugins = { archives: new Set(), files: new Map(), copies: [] };
	// Presence only: the guard has no release key to verify the signature with.
	if (staged.get(RELEASE_SIGNATURE)?.bytes !== 64)
		refuse("release", "release signature is missing or not 64 bytes", RELEASE_SIGNATURE);
	const release = attempt(() => signedRelease(read(RELEASE_MANIFEST), Object.keys(pilotPlugins)));
	if (!release) {
		refuse("release", "release manifest is missing or unreadable", RELEASE_MANIFEST);
		return signed;
	}
	compareIdentity(release, judged, refuse);
	const changed = compareTree(release, judged, staged, refuse);
	compareInventory(release, read, refuse);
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

function isPackedProgram(file: string, content: Buffer | undefined): boolean {
	return (
		content !== undefined &&
		(programName.test(file) ||
			(programStart.test(content.toString("hex", 0, 4)) && !nativeAddon.test(file)))
	);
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
export function pilotSurfaces(
	files: readonly FileRecord[],
	read: Read,
	judged: JudgedRelease,
): Finding[] {
	const findings: Finding[] = [];
	const refuse: Refuse = (surface, reason, file) => {
		findings.push({ check: `pilot-surfaces:${surface}`, reason: `${reason}: ${file}` });
	};
	const staged = new Map(files.map((file) => [file.path, file]));
	const signed = signedPlugins(staged, judged, read, refuse);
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
		if (postponed.length) continue;
		if (archiveName.test(file) && !signed.archives.has(file))
			refuse("archives", "only the signed plugin archives are staged", file);
		else if (sharedLibrary.test(file)) refuse("native", "shared libraries are not released", file);
		else if (isPackedProgram(file, signed.files.get(file)))
			refuse("programs", "a plugin archive holds no programs", file);
	}

	const copies: readonly PluginCopy[] = [
		...Object.keys(pilotPlugins).map((id) => ({ id, folder: `hub/plugins/${id}` })),
		...signed.copies,
	];
	const manifests = new Set(copies.map(({ folder }) => `${folder}/draftyak.plugin.json`));
	const strangers = new Set<string>();
	for (const file of present) {
		if (registryMigrations.includes(file)) continue;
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

	const bundle = attempt(() => metadata(read, "bundle.json"));
	const { platform, arch } = attempt(() => object(bundle?.target)) ?? {};
	const native =
		typeof platform === "string" && typeof arch === "string"
			? pilotTargets[`${platform}-${arch}`]?.native
			: undefined;
	if (!native) {
		refuse("native", "no pilot target can be read", "bundle.json");
		return findings;
	}
	const problems = nativeProblems(bundle?.native, native, { files: [...staged.keys()], read });
	for (const { reason, file } of problems) refuse("native", reason, file);
	for (const file of present) {
		// LICENSE.node is the license text of the staged Node.
		if (!nativeAddon.test(file) || file === "LICENSE.node") continue;
		// The rules above judge the staged builds, but no file packed under such a name.
		if (staged.has(file) && file.startsWith(PREBUILDS)) continue;
		refuse("native", "native build other than the selected one", file);
	}
	return findings;
}
