import type { Listing, lockfileProblems, PackageCheck, packageInputs } from "./listing.ts";
import type { PinnedLink } from "./pins.ts";
import type { Checkout, Kind } from "./safe-fs.ts";

// The script names pnpm runs on its own, shared by the proof (the wiring rule of reserved-only
// packages), the inputs the pre-install check (tools/verify/preinstall.ts) checks before an install
// can run any of them, and the workspace file's rule, which the input gate applies too. This file
// loads nothing at runtime, so the entries that load it after their start checks load no file beyond
// their checked sets.

// Scripts pnpm runs unasked: around install and prepare, before or after another script, and its
// own pnpm: hooks.
export const INSTALL_HOOKS: readonly string[] = Object.freeze([
	"preinstall",
	"install",
	"postinstall",
	"preprepare",
	"prepare",
	"postprepare",
	"dependencies",
]);

export function hookKey(key: string): boolean {
	return INSTALL_HOOKS.includes(key) || /^(?:pre|post)/.test(key) || key.startsWith("pnpm:");
}

// The scripts an install runs in an ordinary package: the install and prepare hooks and pnpm:
// hooks. A pre or post script runs only with the script it belongs to, so ordinary names such as
// preview and postcss pass.
export function ordinaryHookKey(key: string): boolean {
	return INSTALL_HOOKS.includes(key) || key.startsWith("pnpm:");
}

// The script names the allowed root's manifest must hold, no more and no fewer: the kit's own
// scripts for its typecheck and its test tiers, none of them a hook. The pre-install check compares
// the manifest's names with this set as sets, so a name missing, added or renamed is refused
// whatever their count, and neither set is ever printed.
export const ALLOWED_ROOT_SCRIPTS: readonly string[] = Object.freeze([
	"typecheck",
	"test",
	"test:heavy",
	"test:live",
]);

// The commands a gated route, a tool it starts or a launcher runs by name: pnpm links each bin a
// package gives into node_modules/.bin, which comes first on the PATH of every script it runs and
// of what that script starts, so a bin of one of these names would run in its place. Node and the
// package managers; the shells pnpm runs a script with (sh, and cmd.exe where ComSpec is unset);
// git; the commands scripts start and the tools those start in turn; and what the launchers look
// up on PATH.
export const BIN_COMMANDS: readonly string[] = Object.freeze([
	...["node", "pnpm", "pnpx", "npm", "npx", "corepack", "sh", "cmd", "git"],
	...["tsc", "vitest", "vite", "biome", "tsdown", "tauri", "turbo", "cargo", "rustc", "rustup"],
	...["uvx", "docker", "gpgv", "tasklist", "ps"],
]);
const COMMANDS: ReadonlySet<string> = new Set(BIN_COMMANDS);

export type InstallRule =
	| "workspace-file"
	| "workspace-files"
	| "no-npmrc"
	| "no-pnpmfile"
	| "no-binding-gyp"
	| "turbo-configs"
	| "tool-configs"
	| "package-manager"
	| "tool-pins"
	| "lockfile"
	| "manifests"
	| "no-pnpm-field"
	| "bin-names"
	| "ordinary-hooks"
	| "allowed-root-scripts"
	| "allowed-root-names";

// Every rule, in the order their lines print.
export const INSTALL_RULES: readonly InstallRule[] = Object.freeze([
	"workspace-file",
	"workspace-files",
	"no-npmrc",
	"no-pnpmfile",
	"no-binding-gyp",
	"turbo-configs",
	"tool-configs",
	"package-manager",
	"tool-pins",
	"lockfile",
	"manifests",
	"no-pnpm-field",
	"bin-names",
	"ordinary-hooks",
	"allowed-root-scripts",
	"allowed-root-names",
]);

export interface InstallDeps {
	// The workspace's package folders, and the <parent>/* children refused as package folders.
	readonly packageDirs: (
		checkout: Checkout,
		listing: Listing,
	) => {
		readonly dirs: readonly string[];
		readonly refused: readonly { rel: string; kind: Kind | "unlisted" | "unsupported" }[];
	};
	// lib/workspace-policy.ts's approved workspace grammar, passed in so this file loads nothing.
	readonly approvedWorkspace: (text: string) => boolean;
	// lib/listing.ts's regularListed: whether a path is a listed regular file, as the platform
	// compares paths.
	readonly listed: (listing: Listing) => (rel: string) => boolean;
	// lib/listing.ts's packageInputs: the files pnpm and the tools it starts load by name from the
	// root, a package folder or a folder between, which these rules refuse.
	readonly packageInputs: typeof packageInputs;
	// lib/workspace-policy.ts's repeatedKey: whether a JSON text holds a key twice in one object.
	readonly repeatedKey: (text: string) => boolean;
	// lib/listing.ts's lockfileProblems: the root lockfile's lines its rule refuses.
	readonly lockfileProblems: typeof lockfileProblems;
	// lib/pins.ts's judgePins, its links: the links to a reserved package the lockfile may hold.
	readonly pinnedLinks: (checkout: Checkout, listing: Listing) => readonly PinnedLink[];
	// lib/workspace-policy.ts's approvedManager: whether a root manifest's text pins the approved
	// pnpm once.
	readonly approvedManager: (text: string) => boolean;
	// lib/listing.ts's toolPin: the one spec the root manifest may give a dependency of a pinned
	// tool's name, null for a name spelled otherwise, which no spec passes, undefined for any other
	// dependency.
	readonly toolPin: (name: string) => string | null | undefined;
	// Whether a name holds a reserved word (reserved-tests.ts's reservedWord).
	readonly reservedName: (name: string) => boolean;
}

const SAY = "pre-install check:";
export const INSTALL_STOP_LINE: string = `${SAY} stopped before anything was installed; don't run the install, send this log's path to the reserved files' maintainer`;

const WORKSPACE = "pnpm-workspace.yaml";
const MANIFEST = "package.json";
const LOCKFILE = "pnpm-lock.yaml";

// Each rule's count line: `count` things found, in `files` manifests.
const COUNTED: Readonly<Record<InstallRule, (count: number, files: number) => string>> = {
	"workspace-file": () => "the workspace file isn't a listed regular file in the approved form",
	"workspace-files": (count) =>
		`${count} pnpm-workspace path(s) other than the root's workspace file, in the root, a package folder or a folder above one; pnpm started below one takes its settings`,
	"no-npmrc": (count) =>
		`${count} .npmrc path(s) in the root, a package folder or a folder above one; pnpm reads its settings from them`,
	"no-pnpmfile": (count) =>
		`${count} .pnpmfile path(s) in the root, a package folder or a folder above one; pnpm loads them on every command it runs, an install among them`,
	"no-binding-gyp": (count) =>
		`${count} binding.gyp path(s) in the root or a package folder; an install builds them`,
	"turbo-configs": (count) =>
		`${count} turbo config or cache path(s) in the root or a package folder aren't a listed regular turbo.json, or are another turbo config name or a listed path in the root's .turbo folder, which holds turbo's cache`,
	"tool-configs": (count) =>
		`${count} tsconfig, PostCSS, Babel, browserslist, Biome or node_modules path(s) in the root, a package folder or a folder above one aren't a listed regular file, or are a PostCSS, Babel or browserslist config or a node_modules entry in a folder above a package folder`,
	"package-manager": () =>
		"the root manifest doesn't pin the approved pnpm once, in packageManager and in devEngines.packageManager where set",
	"tool-pins": () =>
		"the root manifest gives turbo or @biomejs/biome a spec other than its reviewed registry version, or holds a dependency field that isn't an object; the launchers start the binaries those packages install",
	lockfile: (count) =>
		`${count} lockfile path(s) aren't a listed regular root lockfile in the form this check reads, link a dependency to a folder that isn't the workspace package of its name, give the root's turbo or Biome another version than the reviewed one, mark a package that isn't a reviewed one as having bins, install a required peer that isn't a reviewed one, or lie below the root`,
	manifests: (count) =>
		`${count} manifest(s) or package folder(s) aren't listed regular files whose script names can be read`,
	"no-pnpm-field": (count) =>
		`${count} manifest(s) have a pnpm field, whose settings can change what an install runs`,
	"bin-names": (count, files) =>
		`${count} bin name(s) in ${files} manifest(s) are named for a command a gated route or a tool it starts runs by name, which pnpm links ahead of it on the PATH of every script, or are given in a form this check doesn't read`,
	"ordinary-hooks": (count, files) => `${count} install hook script(s) in ${files} manifest(s)`,
	"allowed-root-scripts": (count, files) =>
		`${count} script name(s) in ${files} allowed root manifest(s) are install hooks, missing from its contract or not on it`,
	"allowed-root-names": (count) =>
		`${count} allowed root manifest(s) don't name their package with a reserved word, so an ordinary one could depend on it by a plain name`,
};

// The rule that counts what each of lib/listing.ts's PACKAGE_INPUTS checks refuses.
const PACKAGE_RULES: Readonly<Record<PackageCheck, InstallRule>> = {
	npmrc: "no-npmrc",
	pnpmfile: "no-pnpmfile",
	"workspace-files": "workspace-files",
	"turbo-configs": "turbo-configs",
	"tool-configs": "tool-configs",
	lockfile: "lockfile",
};

// Why the workspace file fails its rule: its kind, "unlisted", or "unapproved" for a text outside the
// approved form.
export type WorkspaceProblem = Kind | "unlisted" | "unapproved";

// The workspace file's rule, which the input gate and the pre-install check both apply: pnpm takes
// settings from it, nodeOptions and scriptShell among them, for everything it starts, so it must be
// a listed regular file (`listed`, lib/listing.ts's regularListed) whose text `approved` accepts.
// Only such a file is read. null when it passes.
export function workspaceProblem(
	checkout: Checkout,
	listed: (rel: string) => boolean,
	approved: (text: string) => boolean,
): WorkspaceProblem | null {
	return approvedProblem(checkout, listed, WORKSPACE, approved);
}

// The root manifest's rule, which the input gate and the pre-install check both apply: Corepack
// and pnpm start the package manager its packageManager names, so it must be a listed regular file
// whose text `approved` (lib/workspace-policy.ts's approvedManager) accepts. null when it passes.
export function managerProblem(
	checkout: Checkout,
	listed: (rel: string) => boolean,
	approved: (text: string) => boolean,
): WorkspaceProblem | null {
	return approvedProblem(checkout, listed, MANIFEST, approved);
}

function approvedProblem(
	checkout: Checkout,
	listed: (rel: string) => boolean,
	rel: string,
	approved: (text: string) => boolean,
): WorkspaceProblem | null {
	const kind = checkout.kindOf(rel);
	if (kind !== "file") return kind;
	if (!listed(rel)) return "unlisted";
	const text = checkout.readText(rel);
	if (text === "unreadable") return "unreadable";
	return approved(text) ? null : "unapproved";
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

interface Manifest {
	// "allowed" for an allowed root's own manifest: readText refuses it without opening it, and only
	// openAllowedManifest reads it.
	readonly via: "ordinary" | "allowed";
	readonly scripts: readonly string[];
	readonly pnpm: boolean;
	// An ordinary manifest's name, when it is a string; null for the allowed root's.
	readonly name: string | null;
	// Whether the allowed root's name is a string holding a reserved word; false for an ordinary one.
	readonly reservedName: boolean;
	// An ordinary manifest's bins (binsOf); none for the allowed root's, which only openAllowedManifest
	// reads, for its script names and that one answer about its name: the name itself isn't kept, so the
	// only lockfile link that reaches it is a pinned file's, to a package without bins (lib/pins.ts).
	readonly bins: Bins | null;
	// An ordinary manifest's dependencies and their specs (specsOf); none for the allowed root's.
	readonly specs: readonly (readonly [string, unknown])[] | null;
}

const DEPENDENCY_FIELDS = [
	"dependencies",
	"devDependencies",
	"optionalDependencies",
	"peerDependencies",
];

// Every entry of a manifest's dependency fields; null where one of them isn't an object.
function specsOf(value: Readonly<Record<string, unknown>>): (readonly [string, unknown])[] | null {
	const specs: (readonly [string, unknown])[] = [];
	for (const field of DEPENDENCY_FIELDS) {
		const entries = value[field];
		if (entries === undefined) continue;
		if (!isRecord(entries)) return null;
		specs.push(...Object.entries(entries));
	}
	return specs;
}

interface Bins {
	readonly names: readonly string[];
	// directories.bin as written: pnpm takes every file below it as a bin of the file's own name.
	readonly folder: string | null;
}

// The bin names a manifest gives, as pnpm 11.28.6 takes them: an object bin's keys, or a string
// bin's package name, and the folder directories.bin names. null for a form this check doesn't
// read: a bin that isn't a string or an object of strings, a string bin beside no string name, or a
// directories field that isn't an object, or whose bin isn't a string.
function binsOf(value: Readonly<Record<string, unknown>>): Bins | null {
	const { bin, directories } = value;
	let names: string[] = [];
	if (typeof bin === "string") {
		if (typeof value.name !== "string") return null;
		names = [value.name];
	} else if (isRecord(bin)) {
		if (!Object.values(bin).every((target) => typeof target === "string")) return null;
		names = Object.keys(bin);
	} else if (bin !== undefined) return null;
	if (directories === undefined) return { names, folder: null };
	if (!isRecord(directories)) return null;
	const folder = directories.bin;
	if (folder !== undefined && typeof folder !== "string") return null;
	return { names, folder: folder ?? null };
}

// Whether a bin of this name would run in place of one of BIN_COMMANDS: pnpm drops a leading
// @scope/ (any folder part is dropped here), Windows runs node.cmd for node, and a name is matched in
// any case.
export function shadowsCommand(name: string): boolean {
	const last = name.slice(Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\")) + 1);
	return [last, last.split(".")[0] ?? ""].some((word) =>
		COMMANDS.has(word.normalize("NFC").toUpperCase().toLowerCase()),
	);
}

// The folders whose content an install or git changes, by name in any case.
const UNWALKED: readonly string[] = ["node_modules", ".git"];

// Every bin name a package folder's manifest gives: its bins' names, and the name of each file below
// directories.bin, which must be a plain relative path to a folder inside the package folder. null
// where that folder can't be listed in full: a path that climbs, is absolute, holds a backslash or
// a colon, or runs through a folder named node_modules or .git in any case; a start that is
// missing, which an install could make, or isn't a folder; or an entry below it that is a link, a
// redirect, a special file, a folder that can't be listed, or a node_modules or .git folder, which
// the walk never enters.
function binNames(checkout: Checkout, dir: string, bins: Bins): string[] | null {
	if (bins.folder === null) return [...bins.names];
	if (/[\\:]/.test(bins.folder) || bins.folder.startsWith("/")) return null;
	const parts = dir === "" ? [] : dir.split("/");
	for (const part of bins.folder.split("/")) {
		const folded = part.normalize("NFC").toUpperCase().toLowerCase();
		if (part === ".." || UNWALKED.includes(folded)) return null;
		if (part !== "" && part !== ".") parts.push(part);
	}
	const names = [...bins.names];
	let whole = true;
	const kind = checkout.walk(parts.join("/"), (rel, found) => {
		const name = rel.slice(rel.lastIndexOf("/") + 1);
		if (found === "file" || found === "hardlink") names.push(name);
		else if (found !== "dir" || name === "node_modules" || name === ".git") whole = false;
	});
	return kind === "dir" && whole ? names : null;
}

// A listed manifest's script names, and whether it has a pnpm field; null unless it reads as a JSON
// object whose scripts, if it has any, are one, and holds no key twice in one object (`repeated`):
// JSON.parse keeps a repeated key's last value, where another reader could take the first. Script
// values are never looked at.
function readManifest(
	checkout: Checkout,
	rel: string,
	repeated: (text: string) => boolean,
	reserved: (name: string) => boolean,
): Manifest | null {
	let via: Manifest["via"] = "ordinary";
	let text = checkout.readText(rel);
	if (text === "unreadable") {
		via = "allowed";
		text = checkout.openAllowedManifest(rel);
	}
	if (text === "unreadable" || repeated(text)) return null;
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	if (!isRecord(value)) return null;
	const scripts = value.scripts === undefined ? {} : value.scripts;
	if (!isRecord(scripts)) return null;
	const name = via === "ordinary" && typeof value.name === "string" ? value.name : null;
	const bins = via === "ordinary" ? binsOf(value) : { names: [], folder: null };
	const specs = via === "ordinary" ? specsOf(value) : [];
	return {
		via,
		scripts: Object.keys(scripts),
		pnpm: Object.hasOwn(value, "pnpm"),
		name,
		reservedName: via === "allowed" && typeof value.name === "string" && reserved(value.name),
		bins,
		specs,
	};
}

interface Found {
	count: number;
	readonly items: string[];
}

// What an install reads or runs before any package code is checked: the workspace file, .npmrc, the
// pnpmfile, the other files pnpm and the tools it starts load by name (held as the gate holds
// them), binding.gyp, the manifests' script names and bins and the root lockfile. Names and kinds
// come from the Checkout; only listed regular files are read, and the allowed root's manifest only
// through openAllowedManifest. Lines are counts only; names adds paths and ordinary hook and bin
// names, never the allowed root's script names or its package's name.
export function checkInstallInputs(
	input: {
		readonly checkout: Checkout;
		readonly listing: Listing;
		readonly names?: boolean;
		readonly rules?: readonly InstallRule[];
	},
	deps: InstallDeps,
): { readonly ok: boolean; readonly lines: readonly string[] } {
	const { checkout, listing } = input;
	const rules = new Set(input.rules ?? INSTALL_RULES);
	// As the package scan compares paths: a folder spelled on disk in another case than the index
	// holds the same listed files.
	const listed = deps.listed(listing);
	const plain = (rel: string): boolean => listed(rel) && checkout.kindOf(rel) === "file";
	const found = new Map<InstallRule, Found>(
		INSTALL_RULES.map((rule) => [rule, { count: 0, items: [] }]),
	);
	const add = (rule: InstallRule, item: string, count = 1): void => {
		const entry = found.get(rule);
		if (entry === undefined || !rules.has(rule)) return;
		entry.count += count;
		entry.items.push(item);
	};
	const at = (dir: string, name: string): string => (dir === "" ? name : `${dir}/${name}`);

	let packages: ReturnType<InstallDeps["packageDirs"]> | null;
	try {
		packages = deps.packageDirs(checkout, listing);
	} catch {
		packages = null;
	}
	const dirs = [...new Set(packages?.dirs ?? [])].filter((dir) => dir !== "").toSorted();
	const folders = ["", ...dirs];

	if (rules.has("workspace-file")) {
		if (workspaceProblem(checkout, listed, deps.approvedWorkspace) !== null) {
			add("workspace-file", WORKSPACE);
		}
	}
	if (rules.has("package-manager")) {
		if (managerProblem(checkout, listed, deps.approvedManager) !== null) {
			add("package-manager", MANIFEST);
		}
	}
	// By name and kind only, in the root, each package folder and each folder between.
	const inputs = deps.packageInputs(checkout, listed, { dirs }, "preinstall");
	for (const [check, items] of inputs) for (const { rel } of items) add(PACKAGE_RULES[check], rel);
	// By name and kind only: anything there but a missing path is refused.
	const present = (rule: InstallRule, name: string, places: readonly string[]): void => {
		if (!rules.has(rule)) return;
		for (const rel of places.map((dir) => at(dir, name))) {
			if (checkout.kindOf(rel) !== "missing") add(rule, rel);
		}
	};
	present("no-binding-gyp", "binding.gyp", folders);

	if (packages === null) add("manifests", `the package folders of ${WORKSPACE}`);
	for (const { rel } of packages?.refused ?? []) add("manifests", rel);
	const manifests = folders.map((dir) => at(dir, MANIFEST));
	const names = new Map<string, string | null>();
	for (const [index, rel] of manifests.entries()) {
		const manifest = plain(rel)
			? readManifest(checkout, rel, deps.repeatedKey, deps.reservedName)
			: null;
		names.set(rel, manifest?.name ?? null);
		if (manifest === null) {
			add("manifests", rel);
			continue;
		}
		if (manifest.via === "allowed") {
			// Every name the manifest holds that is a hook or not in the contract, and every name of the
			// contract it lacks: a rename counts twice, so the same count of names never passes for it.
			const held = new Set(manifest.scripts);
			const contract = new Set(ALLOWED_ROOT_SCRIPTS);
			const differ =
				[...held].filter((key) => hookKey(key) || !contract.has(key)).length +
				[...contract].filter((key) => !held.has(key)).length;
			if (differ > 0) add("allowed-root-scripts", rel, differ);
			if (!manifest.reservedName) add("allowed-root-names", rel);
			continue;
		}
		if (manifest.pnpm) add("no-pnpm-field", rel);
		// The root's specs of the tools the launchers start, which an install puts where they look.
		if (rel === MANIFEST && rules.has("tool-pins")) {
			const pinned = manifest.specs?.every(([dependency, spec]) => {
				const pin = deps.toolPin(dependency);
				return pin === undefined || (pin !== null && spec === pin);
			});
			if (pinned !== true) add("tool-pins", MANIFEST);
		}
		// The bins an install links where every script finds them before PATH.
		if (rules.has("bin-names")) {
			const dir = folders[index] ?? "";
			const bins = manifest.bins === null ? null : binNames(checkout, dir, manifest.bins);
			const shadowing = bins?.filter(shadowsCommand) ?? [];
			if (bins === null) add("bin-names", rel);
			else if (shadowing.length > 0) {
				add("bin-names", `${rel} (${shadowing.join(", ")})`, shadowing.length);
			}
		}
		const hooks = manifest.scripts.filter(ordinaryHookKey);
		if (hooks.length > 0) add("ordinary-hooks", `${rel} (${hooks.join(", ")})`, hooks.length);
	}
	// The root lockfile, which a frozen install installs and links as it is: a listed regular file
	// in the form lockfileProblems reads, linking each dependency only to the workspace package of its
	// name, or to a reserved one as a pinned file allows.
	if (rules.has("lockfile") && checkout.kindOf(LOCKFILE) !== "missing") {
		const lock = plain(LOCKFILE) ? checkout.readText(LOCKFILE) : "unreadable";
		const named = dirs.map((dir) => ({ dir, name: names.get(at(dir, MANIFEST)) ?? null }));
		const links = deps.pinnedLinks(checkout, listing);
		if (lock === "unreadable" || deps.lockfileProblems(lock, named, links).length > 0) {
			add("lockfile", LOCKFILE);
		}
	}

	const lines: string[] = [];
	for (const rule of INSTALL_RULES) {
		const { count, items } = found.get(rule) ?? { count: 0, items: [] };
		if (items.length === 0) continue;
		const line = `${SAY} ${COUNTED[rule](count, items.length)}`;
		lines.push(input.names === true ? `${line}: ${items.join(", ")}` : line);
	}
	if (lines.length > 0) return { ok: false, lines: [...lines, INSTALL_STOP_LINE] };
	return {
		ok: true,
		lines: [
			`${SAY} ${manifests.length} manifest(s) and the workspace file checked; no install hook found`,
		],
	};
}
