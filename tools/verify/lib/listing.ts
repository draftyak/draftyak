import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import { workspaceGlobsOf } from "../../../reserved-tests.ts";
import type { IndexEntry } from "../reserved-tripwire.ts";
import { absolutePathOnly, gitChildEnv, searchPathOnly } from "./bootstrap.ts";
import type { PinnedLink } from "./pins.ts";
import { anyCase, type Checkout, fold, type Kind } from "./safe-fs.ts";

// One git listing of a checkout: the index and the untracked files git doesn't ignore, from git run
// without the variables that would make it list another repository, index or tree.

export { GIT_REPO_VARS, gitChildEnv } from "./bootstrap.ts";

export type GitRunner = (
	args: readonly string[],
	options: { cwd: string; env: NodeJS.ProcessEnv },
) => Promise<{ code: number; stdout: string }>;

export interface Listing {
	readonly root: string;
	readonly entries: readonly IndexEntry[];
	readonly untracked: readonly string[];
}

export type ListingProblem =
	| { kind: "git"; code: number }
	| { kind: "toplevel" }
	| { kind: "unmerged"; paths: readonly string[] }
	| { kind: "nested"; paths: readonly string[] }
	| { kind: "folded"; paths: readonly string[] };

export type ListingCheck = "toplevel" | "unmerged" | "nested" | "folded";

export const LISTING_CHECKS: readonly ListingCheck[] = Object.freeze([
	"toplevel",
	"unmerged",
	"nested",
	"folded",
]);

// git with stdin closed and its error output captured and dropped: only the exit code and the
// listing leave here. A git that can't start exits 127. git is looked up on PATH's absolute entries
// outside the folder it runs in, the checkout's root, only (searchPathOnly, absolutePathOnly).
const runGit: GitRunner = (args, { cwd, env }) =>
	new Promise((resolve) => {
		searchPathOnly();
		let settled = false;
		const done = (code: number, stdout: string): void => {
			if (!settled) resolve({ code, stdout });
			settled = true;
		};
		const chunks: Buffer[] = [];
		try {
			const child = spawn("git", [...args], {
				cwd,
				env: absolutePathOnly(env, undefined, cwd),
				stdio: ["ignore", "pipe", "pipe"],
				shell: false,
				windowsHide: true,
			});
			child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
			child.stderr.resume();
			child.once("error", () => done(127, ""));
			child.once("close", (code) => done(code ?? 1, Buffer.concat(chunks).toString("utf8")));
		} catch {
			done(127, "");
		}
	});

const real = (dir: string): string => {
	try {
		return realpathSync.native(dir);
	} catch {
		return dir;
	}
};

// Whether git's toplevel is this folder, as the platform compares paths.
const sameFolder = (toplevel: string, root: string): boolean =>
	fold(path.resolve(toplevel)) === fold(root) || fold(real(path.resolve(toplevel))) === fold(root);

// The checkout's one listing. root is resolved to its real folder, which the listing carries.
// git runs with childEnv's environment (gitChildEnv's by default) and without fsmonitor; checks
// leaves out listing checks for the mutation tests.
export async function listCheckout(
	root: string,
	options: {
		env?: NodeJS.ProcessEnv;
		git?: GitRunner;
		childEnv?: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
		checks?: readonly ListingCheck[];
	} = {},
): Promise<{ listing: Listing | null; problems: readonly ListingProblem[] }> {
	const at = real(path.resolve(root));
	const env = (options.childEnv ?? gitChildEnv)(options.env ?? process.env);
	const git = options.git ?? runGit;
	const checks = new Set(options.checks ?? LISTING_CHECKS);
	const run = (args: readonly string[]) =>
		git(["-c", "core.fsmonitor=false", ...args], { cwd: at, env });
	const refused = (problem: ListingProblem) => ({ listing: null, problems: [problem] });

	const top = await run(["rev-parse", "--show-toplevel"]);
	if (top.code !== 0) return refused({ kind: "git", code: top.code });
	if (checks.has("toplevel") && !sameFolder(top.stdout.replace(/\r?\n$/, ""), at)) {
		return refused({ kind: "toplevel" });
	}
	const index = await run(["ls-files", "-s", "-z"]);
	if (index.code !== 0) return refused({ kind: "git", code: index.code });
	const others = await run(["ls-files", "-o", "--exclude-standard", "-z"]);
	if (others.code !== 0) return refused({ kind: "git", code: others.code });

	const entries: IndexEntry[] = [];
	const unmerged = new Set<string>();
	for (const record of index.stdout.split("\0")) {
		const tab = record.indexOf("\t");
		if (tab < 0) continue;
		const [mode = "", , stage = ""] = record.slice(0, tab).split(" ");
		const file = record.slice(tab + 1);
		if (stage !== "0") unmerged.add(file);
		entries.push({ mode, path: file });
	}
	const untracked: string[] = [];
	const nested: string[] = [];
	for (const file of others.stdout.split("\0")) {
		if (file === "") continue;
		// git lists a repository of its own below the root as its folder, and never looks inside.
		if (file.endsWith("/")) nested.push(file.slice(0, -1));
		else untracked.push(file);
	}

	// Listed paths the platform reads as one path: a case-sensitive folder can hold both.
	const spellings = new Map<string, Set<string>>();
	for (const file of [...entries.map((entry) => entry.path), ...untracked]) {
		const key = fold(file);
		spellings.set(key, (spellings.get(key) ?? new Set<string>()).add(file));
	}
	const folded = [...spellings.values()]
		.filter((names) => names.size > 1)
		.flatMap((names) => [...names]);

	const problems: ListingProblem[] = [];
	if (checks.has("unmerged") && unmerged.size > 0) {
		problems.push({ kind: "unmerged", paths: [...unmerged].toSorted() });
	}
	if (checks.has("nested") && nested.length > 0) {
		problems.push({ kind: "nested", paths: nested.toSorted() });
	}
	if (checks.has("folded") && folded.length > 0) {
		problems.push({ kind: "folded", paths: folded.toSorted() });
	}
	if (problems.length > 0) return { listing: null, problems };
	return { listing: { root: at, entries, untracked }, problems };
}

const TRIPWIRE = "reserved tripwire:";

// One line per problem; the caller adds the stop line once. names adds the paths, for the reserved
// files' maintainer.
export function listingLines(problems: readonly ListingProblem[], names = false): string[] {
	return problems.map((problem) => {
		if (problem.kind === "git")
			return `${TRIPWIRE} git exited ${problem.code}; nothing was checked`;
		if (problem.kind === "toplevel") {
			return `${TRIPWIRE} git listed another checkout than this one; nothing was checked`;
		}
		const count = problem.paths.length;
		const line =
			problem.kind === "unmerged"
				? `${TRIPWIRE} ${count} unmerged index entry(ies); nothing was checked`
				: problem.kind === "nested"
					? `${TRIPWIRE} ${count} nested repository(ies) that git doesn't list into; nothing was checked`
					: `${TRIPWIRE} ${count} listed path(s) differ only in letter case from another, which this platform reads as one; nothing was checked`;
		return names ? `${line}: ${problem.paths.join(", ")}` : line;
	});
}

const WORKSPACE = "pnpm-workspace.yaml";
// The manifests pnpm reads in a package folder that these checks read: a listed regular one, spelled
// so in the folder's own listing, makes a folder a package folder. pnpm's search compares that
// spelling exactly on every platform, where Windows and macOS would open another for it.
const MANIFESTS = ["package.json"];
// The manifest forms pnpm also reads, which no check here reads: refused whatever they are.
const UNREAD_MANIFESTS: ReadonlySet<string> = new Set(["package.yaml", "package.json5"]);
// The glob children pnpm 11's package search always leaves out, by that spelling alone, as it leaves
// out dot folders.
const UNSEARCHED: ReadonlySet<string> = new Set(["node_modules", "bower_components"]);

// The listed paths of a listing, folded as the platform compares paths.
export function listedSet(listing: Listing): ReadonlySet<string> {
	return new Set(
		[...listing.entries.map((entry) => entry.path), ...listing.untracked].map((rel) => fold(rel)),
	);
}

const REGULAR = new Set(["100644", "100755"]);

// Whether a path is a listed regular file, as the platform compares paths: an index entry with a
// regular file's mode (a symlink git checked out as a file keeps its own), or an untracked file git
// doesn't ignore. The pre-install check's listedness, and the workspace file's at the gate.
export function regularListed(listing: Listing): (rel: string) => boolean {
	const regular = listing.entries.filter((entry) => REGULAR.has(entry.mode));
	const paths = [...regular.map((entry) => entry.path), ...listing.untracked];
	const listed = new Set(paths.map((rel) => fold(rel)));
	return (rel) => listed.has(fold(rel));
}

// The workspace's package folders, from pnpm-workspace.yaml, and what is refused on the way: the
// workspace file itself when it is unlisted, not a regular file or unparsable; a folder a glob names
// that is a link, junction or redirect, or can't be listed; a manifest in a package folder that
// isn't a regular, listed file; and a package.yaml or package.json5 there in any case, or a name
// that reads as package.json only in another case, as unsupported. pnpm and turbo follow links, so
// a refused folder is never looked into. Names and kinds only: the workspace file is the one file
// read.
export function packageDirs(
	checkout: Checkout,
	listing: Listing,
): {
	readonly dirs: readonly string[];
	readonly refused: readonly { rel: string; kind: Kind | "unlisted" | "unsupported" }[];
} {
	const listed = listedSet(listing);
	// Each folder and refusal once, as the platform compares paths, in the spelling first found.
	const dirs = new Map<string, string>();
	const refused: { rel: string; kind: Kind | "unlisted" | "unsupported" }[] = [];
	const refuse = (rel: string, kind: Kind | "unlisted" | "unsupported"): void => {
		if (!refused.some((item) => fold(item.rel) === fold(rel))) refused.push({ rel, kind });
	};
	const plain = (rel: string): boolean | null => {
		const kind = checkout.kindOf(rel);
		if (kind === "missing") return null;
		if (kind === "file" && listed.has(fold(rel))) return true;
		refuse(rel, kind === "file" ? "unlisted" : kind);
		return false;
	};
	if (plain(WORKSPACE) !== true) return { dirs: [], refused };
	const text = checkout.readText(WORKSPACE);
	let globs: string[];
	try {
		if (text === "unreadable") throw new Error(text);
		globs = workspaceGlobsOf(text);
	} catch {
		refuse(WORKSPACE, "unreadable");
		return { dirs: [], refused };
	}
	const consider = (dir: string): void => {
		const spelled = new Set<string>();
		const walked = checkout.walk(dir, (rel) => {
			const name = path.posix.basename(rel);
			if (UNREAD_MANIFESTS.has(anyCase(name))) refuse(rel, "unsupported");
			else if (MANIFESTS.includes(name)) spelled.add(name);
			else if (MANIFESTS.includes(anyCase(name))) refuse(rel, "unsupported");
			return false;
		});
		// A folder that can't be listed gives its manifest's kind.
		const found = MANIFESTS.filter((name) => walked !== "dir" || spelled.has(name)).map((name) =>
			plain(`${dir}/${name}`),
		);
		if (found.includes(true) && !dirs.has(fold(dir))) dirs.set(fold(dir), dir);
	};
	for (const glob of globs) {
		if (!glob.endsWith("/*")) {
			const kind = checkout.kindOf(glob);
			if (kind === "dir") consider(glob);
			else if (kind !== "missing" && kind !== "file" && kind !== "hardlink") refuse(glob, kind);
			continue;
		}
		const parent = glob.slice(0, -2);
		const children: { rel: string; kind: Kind }[] = [];
		const kind = checkout.walk(parent, (rel, found) => {
			children.push({ rel, kind: found });
			return false;
		});
		if (kind === "missing") continue;
		if (kind !== "dir") {
			refuse(parent, kind);
			continue;
		}
		for (const child of children) {
			// pnpm's glob leaves out dot folders, node_modules and bower_components, by that spelling
			// alone: on every platform it takes a folder named Node_Modules as a package folder.
			const name = path.posix.basename(child.rel);
			if (name.startsWith(".") || UNSEARCHED.has(name)) continue;
			if (child.kind === "dir") consider(child.rel);
			else if (child.kind === "link" || child.kind === "redirect" || child.kind === "unreadable") {
				refuse(child.rel, child.kind);
			}
		}
	}
	return { dirs: [...dirs.values()].toSorted(), refused };
}

// The folders pnpm reads its own inputs from: the root (""), each package folder and each folder
// between the root and one, each once as the platform compares paths, the root first.
export function pnpmFolders(dirs: readonly string[]): string[] {
	const folders = new Map<string, string>();
	for (const dir of dirs) {
		const parts = dir.split("/");
		for (let end = 1; end <= parts.length; end++) {
			const folder = parts.slice(0, end).join("/");
			if (folder !== "" && !folders.has(fold(folder))) folders.set(fold(folder), folder);
		}
	}
	return ["", ...[...folders.values()].toSorted()];
}

// Where a PACKAGE_INPUTS row looks: the root, the folders between it and the package folders, the
// package folders themselves, and the folders of the runner configs the gate gives with each folder
// above one, which a search upward from there reads (the root left out, and folders in or below a
// package folder, whose files scan-vitest's walk covers).
export type PackagePlace = "root" | "between" | "packages" | "runners";

// The gate check whose line counts what a row refuses; the pre-install check counts it under a rule
// of its own (lib/hooks.ts).
export type PackageCheck =
	| "npmrc"
	| "pnpmfile"
	| "workspace-files"
	| "turbo-configs"
	| "tool-configs"
	| "lockfile";

export interface PackageInput {
	readonly check: PackageCheck;
	// Whether an entry's name, as anyCase reads it, is one the row holds.
	readonly name: (name: string) => boolean;
	readonly folders: readonly PackagePlace[];
	// "refuse": every such entry, whatever its kind; "listed": every one but a listed regular file;
	// "within": every listed path the entry is or holds at any depth, whatever its kind.
	readonly hold: "refuse" | "listed" | "within";
	// Which checks apply the row: the gate, the pre-install check, or both.
	readonly entries: "gate" | "preinstall" | "both";
	// The root entry another check reads by content, matched as the platform matches names.
	readonly root?: string;
	// Paths a tool asks each folder for, looked up by kindOf too: the file system answers for a
	// folder that isn't a real one, which the folder's own listing can't.
	readonly lookup?: readonly string[];
}

const EVERY: readonly PackagePlace[] = Object.freeze(["root", "between", "packages"]);
const EVERY_AND_RUNNERS: readonly PackagePlace[] = Object.freeze([
	"root",
	"between",
	"packages",
	"runners",
]);
const ROOT_AND_PACKAGES: readonly PackagePlace[] = Object.freeze(["root", "packages"]);
const ROOT_ONLY: readonly PackagePlace[] = Object.freeze(["root"]);
const BETWEEN: readonly PackagePlace[] = Object.freeze(["between"]);
const PACKAGES: readonly PackagePlace[] = Object.freeze(["packages"]);
const BETWEEN_AND_RUNNERS: readonly PackagePlace[] = Object.freeze(["between", "runners"]);
const BELOW_ROOT: readonly PackagePlace[] = Object.freeze(["between", "packages", "runners"]);
const row = (input: PackageInput): PackageInput => Object.freeze({ ...input });

// The names tsc and Vite read compiler options from.
export const TSCONFIGS: ReadonlySet<string> = new Set(["tsconfig.json", "jsconfig.json"]);

// A PostCSS config's name, as postcss-load-config searches for one: .postcssrc with any extension or
// none, or postcss.config with any extension. That holds every name the pinned one searches each
// folder for: vite 8.3.4 bundles postcss-load-config 6.0.1 (dist/node/chunks/node.js), whose
// lilconfig searchPlaces are package.json, for its postcss field, then .postcssrc, .postcssrc.json,
// .yaml, .yml, .ts, .cts, .mts, .js, .cjs and .mjs, and postcss.config.ts, .cts, .mts, .js, .cjs
// and .mjs.
export const POSTCSS_CONFIG = (name: string): boolean =>
	name.startsWith("postcss.config.") || name.startsWith(".postcssrc");

// A name Babel takes options from (babel.config with any extension, .babelrc with any extension or
// none, .babelignore), or browserslist its targets (.browserslistrc, browserslist).
export const BABEL_CONFIG = (name: string): boolean =>
	name.startsWith("babel.config.") ||
	name.startsWith(".babelrc") ||
	name === ".babelignore" ||
	name === ".browserslistrc" ||
	name === "browserslist";

// A name Vite reads env values from: .env, .env.local, .env.<mode> and .env.<mode>.local, the list
// vite 8.3.4's loadEnv takes from getEnvFilesForMode (dist/node/chunks/node.js), for any mode but an
// empty one, which Vite never runs with. It joins each onto envDir with path.join, so a mode with a
// slash, such as x/vars, reads a file inside a folder of such a name, .env.x/vars (envFolders). No
// check here reads a mode, so one that climbs out with .. to a file of any name is a boundary here.
export const ENV_FILE = (name: string): boolean =>
	name === ".env" || (name.startsWith(".env.") && name !== ".env.");

// The one .env file in the root the gate passes, by its exact name and the sha256 of its bytes: the
// tracked example of the .env.live the main checkout keeps ignored. It lists names with no values
// (workspace-policy.test.ts), none of them a variable that loads code, so a config whose envDir is
// the root takes nothing from it that runs. Any other content is refused, read only to hash it, so
// changing the file edits this hash.
export const REVIEWED_ENV: Readonly<{ name: string; sha256: string }> = Object.freeze({
	name: ".env.live.example",
	sha256: "8b60e802bd8f124e39d1851274128eb5b302f59994376182503d6411e1c95815",
});

// The listed paths whose name, in any case, is an .env file's, the root's among them, or a PostCSS
// config's below the root: Vite takes them by name from folders no check here works out, the root
// among them for a config whose envDir is the root, so the gate refuses each wherever it lies
// (lib/gate.ts), but the root's reviewed .env.live.example (REVIEWED_ENV). The root's PostCSS
// configs are the PACKAGE_INPUTS rows'.
export function viteFiles(paths: readonly string[]): string[] {
	return paths.filter((rel) => {
		const cut = rel.lastIndexOf("/");
		const name = anyCase(rel.slice(cut + 1));
		return ENV_FILE(name) || (cut >= 0 && POSTCSS_CONFIG(name));
	});
}

// Each folder that holds a listed path and whose name, in any case, is .env or starts with .env., at
// any depth, one in the root among them: a mode with a slash has Vite read a file inside one, .env.x
// for x/vars and .env. for /vars, a folder Linux can hold (on Windows nothing is read there, since
// Node keeps the trailing dot), so the gate refuses each by its name wherever it lies (lib/gate.ts).
// A folder named .env is refused too, though no mode without .. reaches one.
export function envFolders(paths: readonly string[]): string[] {
	const found = new Map<string, string>();
	for (const rel of paths) {
		const parts = rel.split("/");
		for (let end = 1; end < parts.length; end++) {
			const folder = parts.slice(0, end).join("/");
			const name = anyCase(parts[end - 1] ?? "");
			const named = name === ".env" || name.startsWith(".env.");
			if (named && !found.has(fold(folder))) found.set(fold(folder), folder);
		}
	}
	return [...found.values()];
}

// Every name Biome takes a config from, in the root or a nested folder.
export const BIOME_CONFIGS: ReadonlySet<string> = new Set([
	"biome.json",
	"biome.jsonc",
	".biome.json",
	".biome.jsonc",
]);

// The files pnpm and the tools it starts load by name from the root, a package folder or a folder
// between, as the pinned tools load them. An entry is matched by its name in any case, so Linux
// refuses what Windows and macOS would open by a tool's exact name.
export const PACKAGE_INPUTS: readonly PackageInput[] = Object.freeze([
	// pnpm and npm take settings, node-options among them, from the .npmrc of the folder they start
	// in and of the workspace root. Which folders npm's prefix search stops on isn't known here, so
	// the folders between count too.
	row({
		check: "npmrc",
		name: (name) => name === ".npmrc",
		folders: EVERY,
		hold: "refuse",
		entries: "both",
		lookup: Object.freeze([".npmrc"]),
	}),
	// pnpm loads a pnpmfile on every command it runs, an install among them. CommonJS resolution
	// tries .pnpmfile.cjs.js, .cjs.json and .cjs.node when .pnpmfile.cjs is missing, so every name
	// with the prefix counts.
	row({
		check: "pnpmfile",
		name: (name) => name.startsWith(".pnpmfile."),
		folders: EVERY,
		hold: "refuse",
		entries: "both",
	}),
	// pnpm takes its workspace root, and with it nodeOptions and scriptShell, from the nearest
	// workspace file above the folder it starts in. Which spellings it stops on isn't known here, so
	// every name with the prefix counts; the root's own is the workspace-file check's.
	row({
		check: "workspace-files",
		name: (name) => name.startsWith("pnpm-workspace"),
		folders: EVERY,
		hold: "refuse",
		entries: "both",
		root: WORKSPACE,
	}),
	// turbo reads turbo.json, or turbo.jsonc in its place, from the root and each package folder for
	// every task it runs. The tree rules read a listed turbo.json by content; which other spellings
	// turbo takes isn't known here, so every other name with the prefix counts.
	row({
		check: "turbo-configs",
		name: (name) => name === "turbo.json",
		folders: ROOT_AND_PACKAGES,
		hold: "listed",
		entries: "both",
	}),
	row({
		check: "turbo-configs",
		name: (name) => name.startsWith("turbo.json") && name !== "turbo.json",
		folders: ROOT_AND_PACKAGES,
		hold: "refuse",
		entries: "both",
	}),
	// turbo keeps the repository's own config at .turbo/config.json in the root, which it asks for
	// by that path; what it takes from it isn't known here.
	row({
		check: "turbo-configs",
		name: () => false,
		folders: ROOT_ONLY,
		hold: "refuse",
		entries: "both",
		lookup: Object.freeze([".turbo/config.json"]),
	}),
	// turbo keeps its cache in the root's .turbo/cache, the one cacheDir the gate lets the root's
	// turbo.json give, and on a hit restores a task's logs and outputs from the entry of the task's
	// hash in place of running the task. So every listed path in the root's .turbo counts, whatever
	// it is; what git ignores there is turbo's own state and passes.
	row({
		check: "turbo-configs",
		name: (name) => name === ".turbo",
		folders: ROOT_ONLY,
		hold: "within",
		entries: "both",
	}),
	// tsc -b builds a package folder's tsconfig.json, and Vite's transform takes compiler options from
	// the tsconfig.json nearest a file it loads: the root's, or one above a package folder that has
	// none. The tsc checks read a listed one by content.
	row({
		check: "tool-configs",
		name: (name) => TSCONFIGS.has(name),
		folders: EVERY,
		hold: "listed",
		entries: "both",
	}),
	// Vite loads a PostCSS config by name from its root, where a run starts, a runner config sits or a
	// project a runner config names is rooted, or from the folder its css.postcss names, and from
	// each folder above it: up to the workspace root on Linux, and on Windows, where the search never
	// meets the stop folder Vite gives it, on past the checkout to the drive root. No check here holds
	// a folder above the checkout, so that is a boundary, as browserslist's search above it is: a
	// Windows job that runs a gated route in a checkout nested inside another tree needs the stop,
	// css: { postcss: {} } in the configs that route loads, since the search would climb into the
	// outer tree. No check here follows the plugins one names, so every one counts, listed or not, in
	// the folders this row holds, where a run starts or a runner config sits. Below a package folder,
	// where a listed module may set the root, they are scan-vitest's. No check here reads the folder a
	// config's value names, so the gate refuses a listed one anywhere else below the root (viteFiles).
	row({
		check: "tool-configs",
		name: POSTCSS_CONFIG,
		folders: EVERY_AND_RUNNERS,
		hold: "refuse",
		entries: "both",
	}),
	// That search reads the postcss key of each folder's package.json first, and Corepack takes
	// packageManager from the nearest one. refs-config reads a listed one, refusing both keys outside
	// the root; a package folder's own is the package scan's, and the root's is the pin's. An install
	// reads none there.
	row({
		check: "tool-configs",
		name: (name) => name === "package.json",
		folders: BETWEEN_AND_RUNNERS,
		hold: "listed",
		entries: "gate",
	}),
	// A Vite plugin may run Babel on the modules a run or a build loads. Babel takes options from a
	// babel.config file in its root, which may be Vite's, where a run starts or a runner config sits,
	// and from .babelrc and .babelignore files in a module's folder or one above it, and browserslist,
	// which a plugin may ask for targets, reads .browserslistrc or browserslist from there up. No check
	// here reads them, so every one counts, listed or not, there and in each folder above. Below a
	// package folder they are scan-vitest's, and in the other folders Biome scans scan-biome's.
	row({
		check: "tool-configs",
		name: BABEL_CONFIG,
		folders: EVERY_AND_RUNNERS,
		hold: "refuse",
		entries: "both",
	}),
	// Biome reads a config from every folder it scans; refs-config reads a listed one by content. The
	// gate leaves the root's to biome-root, and those in and below a package folder to scan-vitest's
	// walk.
	row({
		check: "tool-configs",
		name: (name) => BIOME_CONFIGS.has(name),
		folders: BETWEEN,
		hold: "listed",
		entries: "both",
	}),
	row({
		check: "tool-configs",
		name: (name) => BIOME_CONFIGS.has(name),
		folders: PACKAGES,
		hold: "listed",
		entries: "preinstall",
	}),
	row({
		check: "tool-configs",
		name: (name) => BIOME_CONFIGS.has(name),
		folders: ROOT_ONLY,
		hold: "listed",
		entries: "preinstall",
	}),
	// Vite reads .env, .env.local, .env.<mode> and .env.<mode>.local from its envDir, its root unless
	// a config turns that off. No check here computes a config's envDir, a project's root or a run's
	// mode, so each such name counts, listed or not and of any kind, wherever a run could start or a
	// config sits, and the gate refuses a listed one anywhere else below the root (viteFiles), and a
	// folder of such a name that holds a listed path anywhere (envFolders). The root's are left out
	// here: its config throws before Vite reads anything, and the main checkout keeps an ignored
	// .env.live there. A config below can still set envDir to the root, so the gate refuses a listed
	// one there too, but the reviewed .env.live.example (viteFiles, REVIEWED_ENV). An install starts no
	// Vite. Below a package folder they are scan-vitest's.
	row({
		check: "tool-configs",
		name: ENV_FILE,
		folders: BELOW_ROOT,
		hold: "refuse",
		entries: "gate",
	}),
	// Node and Vite resolve a package name through the node_modules folder of the importing file's
	// folder and of each folder above it. The install makes one in the root and in each package
	// folder only, so one in a folder between, or in or above a runner config's folder, would be
	// taken before the install's: refused whatever it is. Below a package folder it is scan-vitest's,
	// and elsewhere scan-biome's.
	row({
		check: "tool-configs",
		name: (name) => name === "node_modules",
		folders: BETWEEN_AND_RUNNERS,
		hold: "refuse",
		entries: "both",
	}),
	// pnpm reads a lockfile beside the workspace file it starts from: the root's is read by content
	// (lockfileProblems); any other matters only under a nested workspace file, and is refused.
	row({
		check: "lockfile",
		name: (name) => name === "pnpm-lock.yaml",
		folders: EVERY,
		hold: "refuse",
		entries: "both",
		root: "pnpm-lock.yaml",
	}),
]);

export interface PackageRefusal {
	readonly rel: string;
	readonly kind: Kind | "unlisted";
}

const byPath = (a: PackageRefusal, b: PackageRefusal): number =>
	a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;

// What PACKAGE_INPUTS refuses, by check: each row's names in each of its folders, from that folder's
// own listing (checkout.walk, names and kinds only; nothing is read), each folder listed once, and
// for a row held "within", every folder below such an entry walked too. `entry` applies the rows of
// that check and of both. `listed` says whether a path is listed, for a row held "listed" or
// "within". A folder that isn't a real one lists nothing here: packageDirs refuses a link, and
// scan-vitest and the pre-install check's manifests rule a package folder they can't read.
export function packageInputs(
	checkout: Checkout,
	listed: (rel: string) => boolean,
	places: { readonly dirs: readonly string[]; readonly runners?: readonly string[] },
	entry: "gate" | "preinstall",
): ReadonlyMap<PackageCheck, readonly PackageRefusal[]> {
	const packages = places.dirs.filter((dir) => dir !== "");
	const own = new Set(packages.map((dir) => fold(dir)));
	const folders: Readonly<Record<PackagePlace, readonly string[]>> = {
		root: [""],
		between: pnpmFolders(packages).filter((dir) => dir !== "" && !own.has(fold(dir))),
		packages,
		runners: pnpmFolders(places.runners ?? []).filter(
			(dir) => dir !== "" && !pnpmFolders([dir]).some((folder) => own.has(fold(folder))),
		),
	};
	const listings = new Map<string, readonly { rel: string; kind: Kind }[]>();
	const entriesOf = (folder: string): readonly { rel: string; kind: Kind }[] => {
		const known = listings.get(fold(folder));
		if (known !== undefined) return known;
		const entries: { rel: string; kind: Kind }[] = [];
		checkout.walk(folder, (rel, kind) => {
			entries.push({ rel, kind });
			return false;
		});
		listings.set(fold(folder), entries);
		return entries;
	};
	const found = new Map<PackageCheck, PackageRefusal[]>();
	for (const input of PACKAGE_INPUTS) {
		if (input.entries !== "both" && input.entries !== entry) continue;
		const refused = found.get(input.check) ?? [];
		found.set(input.check, refused);
		const refuse = (rel: string, kind: Kind | "unlisted"): void => {
			if (!refused.some((item) => fold(item.rel) === fold(rel))) refused.push({ rel, kind });
		};
		const judge = (rel: string, kind: Kind): void => {
			if (input.hold === "within") {
				if (listed(rel)) refuse(rel, kind);
				checkout.walk(rel, (below, found) => {
					if (listed(below)) refuse(below, found);
				});
			} else if (input.hold === "listed" && kind === "file") {
				if (!listed(rel)) refuse(rel, "unlisted");
			} else refuse(rel, kind);
		};
		const seen = new Set<string>();
		for (const folder of input.folders.flatMap((place) => folders[place])) {
			if (seen.has(fold(folder))) continue;
			seen.add(fold(folder));
			for (const { rel, kind } of entriesOf(folder)) {
				const name = rel.slice(rel.lastIndexOf("/") + 1);
				if (!input.name(anyCase(name))) continue;
				if (folder === "" && input.root !== undefined && fold(name) === fold(input.root)) continue;
				judge(rel, kind);
			}
			for (const name of input.lookup ?? []) {
				const rel = folder === "" ? name : `${folder}/${name}`;
				const kind = checkout.kindOf(rel);
				if (kind !== "missing") judge(rel, kind);
			}
		}
	}
	for (const [check, items] of found) found.set(check, items.toSorted(byPath));
	return found;
}

// The root lockfile, which a frozen install installs and links as it is.
export const LOCKFILE = "pnpm-lock.yaml";

// A workspace package folder and its manifest's name (null where none is known), for the links the
// lockfile makes.
export interface LockPackage {
	readonly dir: string;
	readonly name: string | null;
}

// A key as pnpm writes one: plain, or in single quotes ('' for a quote), then a colon and its value
// after one space, if any.
const KEY_LINE = /^( *)(?:'((?:[^']|'')*)'|([A-Za-z0-9._~/()+-][A-Za-z0-9._~/@()+-]*)):(?: (.*))?$/;
const SEMVER = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/y;
const PEER = /\((?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+@/y;
const NAMED = /^((?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+)@(.+)$/;
const INTEGRITY = /^\{integrity: sha512-[A-Za-z0-9+/]+={0,2}\}$/;
const QUOTED = /^'(?:[^']|'')*'$/;
// A plain scalar YAML reads as a string: no indicator first, no ": " or " #" inside.
const PLAIN = /^(?![-?:,[\]{}#&*!|>'"%@`])(?:(?!: | #)[^\t])+$/;
const WORD = /^[A-Za-z0-9._!-]+$/;

// Where a registry version as pnpm writes it ends: semver, then each peer suffix, (<name>@<version>)
// with suffixes of its own; -1 where none starts at `at`.
function versionEnd(text: string, at: number, depth = 0): number {
	SEMVER.lastIndex = at;
	if (depth > 32 || !SEMVER.test(text)) return -1;
	let end = SEMVER.lastIndex;
	while (text[end] === "(") {
		PEER.lastIndex = end;
		if (!PEER.test(text)) return -1;
		const inner = versionEnd(text, PEER.lastIndex, depth + 1);
		if (inner < 0 || text[inner] !== ")") return -1;
		end = inner + 1;
	}
	return end;
}
const registryVersion = (text: string, peers: boolean): boolean =>
	versionEnd(text, 0) === text.length && (peers || !text.includes("("));
const scalar = (text: string | undefined): boolean =>
	text !== undefined && (QUOTED.test(text) || PLAIN.test(text));
// A flow sequence of words or quoted strings, as pnpm writes cpu, os, libc and bundled names.
const flowList = (text: string | undefined): boolean =>
	text !== undefined &&
	/^\[.*\]$/.test(text) &&
	text
		.slice(1, -1)
		.split(", ")
		.every((item) => WORD.test(item) || QUOTED.test(item));
// A flow mapping of words to scalars, as pnpm writes engines.
const flowMap = (text: string | undefined): boolean =>
	text !== undefined &&
	/^\{.*\}$/.test(text) &&
	text
		.slice(1, -1)
		.split(", ")
		.every((item) => {
			const cut = item.indexOf(": ");
			return cut > 0 && WORD.test(item.slice(0, cut)) && scalar(item.slice(cut + 2));
		});

// The fields of a package entry that pnpm writes for a registry package, and what each holds.
const PACKAGE_FIELDS: ReadonlyMap<string, (value: string | undefined) => boolean> = new Map<
	string,
	(value: string | undefined) => boolean
>([
	["resolution", (value) => value !== undefined && INTEGRITY.test(value)],
	["engines", flowMap],
	["cpu", flowList],
	["os", flowList],
	["libc", flowList],
	["hasBin", (value) => value === "true"],
	["deprecated", scalar],
	["bundledDependencies", flowList],
	["peerDependencies", (value) => value === undefined],
	["peerDependenciesMeta", (value) => value === undefined],
]);
const IMPORTER_FIELDS = new Set(["dependencies", "devDependencies", "optionalDependencies"]);
const SNAPSHOT_FIELDS = new Set(["dependencies", "optionalDependencies"]);
const SETTINGS = ["autoInstallPeers: true", "excludeLinksFromLockfile: false"];

// The packages the launchers start a binary of, looked up from the root (lib/tools.ts), and the one
// registry version each is reviewed at (ADR 0001's pins): the root manifest and the lockfile's root
// importer hold each to it, so no install puts another package, a workspace one among them, in its
// place.
export const TOOL_PINS: ReadonlyMap<string, string> = new Map([
	["turbo", "2.11.8"],
	["@biomejs/biome", "2.5.15"],
]);

// The version the root may give a dependency of a pinned tool's name in any case: the tool's own;
// null, which no spec passes, for a name spelled otherwise; undefined for any other dependency.
export function toolPin(name: string): string | null | undefined {
	for (const [tool, version] of TOOL_PINS) {
		if (anyCase(tool) === anyCase(name)) return name === tool ? version : null;
	}
	return undefined;
}

// The registry packages, by the key the lockfile gives each, whose bins an install may link: a
// frozen install links into node_modules/.bin, where every script finds them before PATH, the bins
// of each package the lockfile marks hasBin, and those of each dependency's required peers, which
// it reads from the peers' own manifests whatever the lockfile marks. So each package it marks must
// be on this list, and each required peer it installs on this list or REVIEWED_PEERS. Each was
// reviewed for the names its bins take, and none takes a command a gated route starts but the
// tool's own (tsc, vite, vitest, biome, tsdown, tauri and turbo), so no dependency brings a bin
// named node, sh or git. Bumping one of them edits this list.
export const REVIEWED_BINS: ReadonlySet<string> = new Set([
	"@anthropic-ai/sdk@0.135.0",
	"@babel/parser@7.29.13",
	"@biomejs/biome@2.5.15",
	"@modelcontextprotocol/conformance@0.2.0-alpha.12",
	"@playwright/test@1.64.1",
	"@tauri-apps/cli@2.12.3",
	"acorn@8.19.2",
	"am-i-vibing@0.5.0",
	"astring@1.9.0",
	"astro@7.4.0",
	"baseline-browser-mapping@2.11.35",
	"browserslist@4.29.5",
	"direction@2.0.1",
	"is-docker@4.0.0",
	"js-yaml@4.3.2",
	"jsesc@3.1.0",
	"json5@2.2.3",
	"lz-string@1.5.0",
	"nanoid@3.3.20",
	"openapi-typescript@7.13.0",
	"pagefind@1.6.0",
	"playwright-core@1.64.1",
	"playwright@1.64.1",
	"rolldown@1.2.14",
	"semver@6.3.2",
	"semver@7.8.6",
	"sitemap@10.0.0",
	"svgo@4.1.0",
	"tldts@7.4.22",
	"tree-kill@1.2.2",
	"tsdown@0.23.1",
	"turbo@2.11.8",
	"typescript@5.9.3",
	"typescript@7.0.2",
	"update-browserslist-db@1.3.4",
	"vite@8.3.4",
	"vitest@5.0.5",
	"which@2.0.2",
	"why-is-node-running@3.2.1",
	"yaml@2.9.1",
]);

// The registry packages, by the key the lockfile gives each, that a dependency may install as a
// required peer though REVIEWED_BINS doesn't hold them: each was reviewed as declaring no bin.
// Bumping one of them edits this list.
export const REVIEWED_PEERS: ReadonlySet<string> = new Set([
	"@astrojs/markdown-satteri@0.4.10",
	"@babel/core@7.29.7",
	"@emnapi/core@1.11.1",
	"@emnapi/core@1.11.3",
	"@emnapi/runtime@1.11.1",
	"@emnapi/runtime@1.11.3",
	"@modelcontextprotocol/client@2.3.1",
	"@modelcontextprotocol/core@2.3.1",
	"@octokit/core@7.0.8",
	"@testing-library/dom@10.4.2",
	"@types/react@19.3.0",
	"express@5.3.0",
	"hono@4.13.13",
	"postcss@8.5.30",
	"react-dom@19.3.1",
	"react@19.3.1",
	"seroval@1.8.1",
	"zod@4.6.7",
]);

// A version or snapshot key as written, without its peer suffixes: the package entry's key part.
const withoutPeers = (text: string): string =>
	text.includes("(") ? text.slice(0, text.indexOf("(")) : text;

// The line numbers (from 1) of the root lockfile's lines this check refuses, as pnpm 11 writes a
// lockfile of version 9.0 for this workspace: lockfileVersion '9.0'; settings holding exactly
// autoInstallPeers true and excludeLinksFromLockfile false; importers keyed by "." or a workspace
// package folder (`packages`, compared as the platform compares paths), whose dependency fields give
// each dependency a specifier (inert: pnpm checks it against the manifests) and a version that is a
// registry version, peer suffixes and all, both of them the pin for a TOOL_PINS name in the root's
// importer, or link:<path>, which must resolve from its importer to
// the workspace package folder whose name is the dependency's own, exactly, or be one of `links`, a
// pinned file's (lib/pins.ts), as workspace:* under dependencies: a frozen install links
// node_modules/<name> to it; packages keyed <name>@<version>, holding only an integrity resolution
// and the fields pnpm writes for a registry package, hasBin only for one REVIEWED_BINS holds; and
// snapshots keyed <name>@<version>, peer suffixes and all, holding registry versions, the names of
// transitive peers and optional, where a dependency that the package entry names as a peer and
// doesn't mark optional is one REVIEWED_BINS or REVIEWED_PEERS holds. Every other line, a key or
// section this check doesn't know among them, is refused, and so is a settings section that lacks a
// setting.
export function lockfileProblems(
	text: string,
	packages: readonly LockPackage[],
	links: readonly PinnedLink[] = [],
): number[] {
	const refused: number[] = [];
	const top = new Set<string>();
	const settings = new Set<string>();
	let settingsLine = 0;
	let section = "";
	// The importer's folder ("" for the root's; null for a refused key), the package entry's key, and
	// the keys of the entry each indent is in.
	let importer: string | null = null;
	let pkg: string | null = null;
	let field: string | null = null;
	let entry: string | null = null;
	let specifier = "";
	// Each package entry's peers, with the ones it marks optional, and each snapshot's dependencies,
	// by name, version and line.
	const peers: { key: string; names: Set<string>; optional: Set<string> }[] = [];
	const installs: { key: string; dependencies: [string, string, number][] }[] = [];
	const folders = new Map(packages.map((item) => [fold(item.dir), item]));
	const pinned = (name: string, link: string): boolean =>
		field === "dependencies" &&
		specifier === "workspace:*" &&
		links.some((item) => item.importer === importer && item.name === name && item.link === link);
	const lines = text.split("\n");
	for (const [index, raw] of lines.entries()) {
		const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
		const number = index + 1;
		if (line === "") continue;
		const refuse = (): void => {
			refused.push(number);
		};
		const match = KEY_LINE.exec(line);
		const indent = match?.[1]?.length ?? -1;
		const key = match?.[2]?.replaceAll("''", "'") ?? match?.[3];
		const value = match?.[4];
		if (match === null || key === undefined) {
			const item = /^ {6}- (.+)$/.exec(line)?.[1];
			const peer = section === "snapshots" && field === "transitivePeerDependencies";
			if (!(peer && item !== undefined && scalar(item))) refuse();
			continue;
		}
		if (indent === 0) {
			section = key;
			field = null;
			entry = null;
			const known =
				(key === "lockfileVersion" && value === "'9.0'") ||
				(key === "settings" && value === undefined) ||
				(["importers", "packages", "snapshots"].includes(key) &&
					(value === undefined || value === "{}"));
			if (!known || top.has(key)) refuse();
			top.add(key);
			if (key === "settings") settingsLine = number;
			continue;
		}
		if (section === "settings") {
			const setting = `${key}: ${value ?? ""}`;
			if (indent === 2 && SETTINGS.includes(setting) && !settings.has(setting))
				settings.add(setting);
			else refuse();
		} else if (section === "importers") {
			if (indent === 2) {
				const own = key === "." ? "" : folders.has(fold(key)) ? key : null;
				importer = own;
				field = null;
				if (own === null || (value !== undefined && value !== "{}")) refuse();
			} else if (indent === 4) {
				field = IMPORTER_FIELDS.has(key) && value === undefined ? key : null;
				entry = null;
				if (field === null) refuse();
			} else if (indent === 6) {
				entry = field !== null && value === undefined ? key : null;
				specifier = "";
				if (entry === null) refuse();
			} else if (indent === 8 && entry !== null && key === "specifier" && value !== undefined) {
				specifier = value;
				// Inert but for a pinned tool's: pnpm compares it with the manifest, which refs-config reads.
				const pin = importer === "" ? toolPin(entry) : undefined;
				if (pin !== undefined && value !== pin) refuse();
			} else if (indent === 8 && entry !== null && key === "version" && value !== undefined) {
				const pin = importer === "" ? toolPin(entry) : undefined;
				if (pin !== undefined && value !== pin) refuse();
				else if (!value.startsWith("link:")) {
					if (!registryVersion(value, true)) refuse();
				} else if (
					!linksOwnPackage(importer, value.slice(5), entry, folders) &&
					!pinned(entry, value.slice(5))
				) {
					refuse();
				}
			} else refuse();
		} else if (section === "packages") {
			if (indent === 2) {
				const named = NAMED.exec(key);
				field = null;
				pkg = key;
				peers.push({ key, names: new Set(), optional: new Set() });
				if (named === null || !registryVersion(named[2] ?? "", false) || value !== undefined) {
					refuse();
				}
			} else if (indent === 4) {
				const known = PACKAGE_FIELDS.get(key);
				field = known?.(value) ? key : null;
				entry = null;
				if (field === null || (key === "hasBin" && !REVIEWED_BINS.has(pkg ?? ""))) refuse();
			} else if (indent === 6 && field === "peerDependencies") {
				peers.at(-1)?.names.add(key);
				if (!scalar(value)) refuse();
			} else if (indent === 6 && field === "peerDependenciesMeta") {
				entry = value === undefined ? key : null;
				if (entry === null) refuse();
			} else if (indent === 8 && field === "peerDependenciesMeta" && entry !== null) {
				if (`${key}: ${value ?? ""}` !== "optional: true") refuse();
				else peers.at(-1)?.optional.add(entry);
			} else refuse();
		} else if (section === "snapshots") {
			if (indent === 2) {
				const named = NAMED.exec(key);
				field = null;
				installs.push({ key, dependencies: [] });
				if (named === null || !registryVersion(named[2] ?? "", true)) refuse();
				else if (value !== undefined && value !== "{}") refuse();
			} else if (indent === 4) {
				const known =
					(SNAPSHOT_FIELDS.has(key) || key === "transitivePeerDependencies") && value === undefined;
				field = known ? key : null;
				if (!known && `${key}: ${value ?? ""}` !== "optional: true") refuse();
			} else if (indent === 6 && field !== null && SNAPSHOT_FIELDS.has(field)) {
				if (value === undefined || !registryVersion(value, true)) refuse();
				else installs.at(-1)?.dependencies.push([key, value, number]);
			} else refuse();
		} else refuse();
	}
	if (settings.size < SETTINGS.length) refused.push(settingsLine === 0 ? 1 : settingsLine);
	// A frozen install links the bins of each dependency's required peers from the peers' own
	// manifests, whatever the lockfile marks: each peer a package entry names and doesn't mark
	// optional, wherever its snapshots install it.
	const required = new Map<string, Set<string>>();
	for (const { key, names, optional } of peers) {
		const own = required.get(key) ?? new Set<string>();
		for (const name of names) if (!optional.has(name)) own.add(name);
		required.set(key, own);
	}
	for (const { key, dependencies } of installs) {
		const own = required.get(withoutPeers(key));
		for (const [name, version, number] of dependencies) {
			const peer = `${name}@${withoutPeers(version)}`;
			if (own?.has(name) && !REVIEWED_BINS.has(peer) && !REVIEWED_PEERS.has(peer)) {
				refused.push(number);
			}
		}
	}
	return [...new Set(refused)].toSorted((a, b) => a - b);
}

// Whether link:<path> from an importer's folder names the workspace package folder whose package
// name is the dependency's own, exactly: no other folder, and no package under another name.
function linksOwnPackage(
	importer: string | null,
	link: string,
	name: string,
	folders: ReadonlyMap<string, LockPackage>,
): boolean {
	if (importer === null || link === "" || /[\\:]/.test(link) || link.startsWith("/")) return false;
	const parts: string[] = importer === "" ? [] : importer.split("/");
	for (const part of link.split("/")) {
		if (part === "" || part === ".") continue;
		if (part !== "..") parts.push(part);
		else if (parts.pop() === undefined) return false;
	}
	return folders.get(fold(parts.join("/")))?.name === name;
}
