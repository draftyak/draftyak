import path from "node:path";
import { lowerCaseReserved, reservedWord } from "../../reserved-tests.ts";
import type { ReservedCrate } from "./lib/allowed.ts";
import {
	lineEnd as jsLineEnd,
	moduleOptions,
	type Page,
	page,
	type ScannedModule,
	scanModule,
	specifierAnchor,
	stylesheet,
} from "./lib/imports.ts";
import type { PinnedLink, Pins } from "./lib/pins.ts";
import {
	isTable,
	parseToml,
	readRust,
	type Toml,
	type TomlTable,
	tableAt,
} from "./lib/rust-source.ts";
import { anyCase, inCrate } from "./lib/safe-fs.ts";

export { ALLOWED_DOCS, ALLOWED_ROOTS, PINNED_FILES } from "./lib/allowed.ts";

// The tree rules G1 to G7, G8a, G9, G10a and G10b, each path and config anchored where its tool
// reads it. tripwire() is pure: the gate (lib/gate.ts) hands it the index, the untracked files git
// doesn't ignore and a reader for the ordinary files it has kind-checked, a reserved crate's among
// them. It never asks for another reserved-named file or anything in an allowed root, and never reads
// DRAFTYAK_RESERVED_TESTS, so opting in never relaxes it. Its lines name no path or reserved word
// unless names is set.

const posix = path.posix;

export interface IndexEntry {
	readonly mode: string;
	// Below the repository root, with / separators.
	readonly path: string;
}

// A git listing that exited non-zero: nothing is checked.
export interface GitFailure {
	readonly gitExit: number;
}

export interface TreeInput {
	// git ls-files -s.
	readonly entries: readonly IndexEntry[] | GitFailure;
	// git ls-files -o --exclude-standard.
	readonly untracked: readonly string[] | GitFailure;
	readonly text: (rel: string) => string | "unreadable" | "absent";
	readonly allowedRoots: readonly string[];
	readonly allowedDocs: readonly string[];
	// How a listed path is spelled on disk, where that is known (the gate's Checkout.spelling); null
	// where it isn't.
	readonly spelling?: (rel: string) => string | null;
	// The reserved crates (lib/allowed.ts); none unless set.
	readonly crates?: readonly ReservedCrate[];
	// The pinned files that are as pinned (lib/pins.ts), for rules 5, 6 and 9; none unless set.
	readonly pins?: Pick<Pins, "held" | "links"> & Partial<Pick<Pins, "sources">>;
	// The rules to run, for the mutation tests; every rule unless set.
	readonly rules?: readonly TripwireKind[];
}

export type TripwireKind = "G1" | "G2" | "G3" | "G4" | "G5" | "G6" | "G7" | "G8a" | "G9" | "G10a";

export interface TripwireCounts {
	readonly paths: number;
	readonly untracked: number;
	readonly cargo: number;
	readonly rust: number;
	readonly modules: number;
}

export interface CheckCounts extends TripwireCounts {
	readonly folders: number;
}

export interface Problems {
	// What each rule found, sorted: paths, and lockfile lines as <file>:<line>.
	readonly found: Readonly<Record<TripwireKind, readonly string[]>>;
	readonly gitExit: number | null;
	readonly checked: TripwireCounts;
}

// Every rule, in the order their lines print.
export const TRIPWIRE_RULES: readonly TripwireKind[] = Object.freeze([
	"G1",
	"G2",
	"G3",
	"G4",
	"G5",
	"G6",
	"G7",
	"G8a",
	"G9",
	"G10a",
]);
const TRIPWIRE = "reserved tripwire:";
const COUNTED: Readonly<Record<TripwireKind, string>> = {
	G1: "path(s) name a reserved word outside the allowed reserved roots, or spell it in upper case",
	G2: "Rust or Cargo file(s) have a reserved name outside the allowed reserved crates; no other reserved Rust may land, in an allowed root or elsewhere",
	G3: 'Cargo file(s) contain "reserved"; no Cargo feature whose name contains it may be defined or enabled',
	G4: 'Rust source(s) use a cfg named "reserved" or by a reserved word, or one this check can\'t name',
	G5: "ordinary Rust or Cargo file(s) name a reserved word in a string, a name or a Cargo value",
	G6: "ordinary file(s) point at a reserved path or into an allowed reserved root",
	G7: "allowed reserved root(s), crate(s) or document(s) fail the integrity check",
	G8a: "tracked symlink(s) or submodule(s); none may be tracked",
	G9: "lockfile line(s) link a reserved package into an ordinary one",
	G10a: "file(s) or folder(s) couldn't be read; nothing about them was checked",
};
export const STOP_LINE: string = `${TRIPWIRE} stopped before anything was built or tested. Reserved code may sit only in the allowed reserved roots, and no Rust or Cargo may use a reserved name or feature, until that code has its own reviewed gating design; every listed file, every file one of them names and every file a tool would pick up from a folder it scans must be a regular, listed file of this checkout, inside real folders. Don't open the files or follow the links: send this log's path to the reserved files' maintainer.`;

// One count line per rule that found something, in rule order, then the stop line once; nothing for
// a clean tree. names appends what each rule found, for the reserved files' maintainer.
export function tripwireLines(problems: Problems, names: boolean): string[] {
	const lines: string[] = [];
	for (const kind of TRIPWIRE_RULES) {
		const found = problems.found[kind];
		if (found.length === 0) continue;
		const line = `${TRIPWIRE} ${found.length} ${COUNTED[kind]}`;
		lines.push(names ? `${line}: ${found.join(", ")}` : line);
	}
	if (problems.gitExit !== null) {
		lines.push(`${TRIPWIRE} git exited ${problems.gitExit}; nothing was checked`);
	}
	if (lines.length > 0) lines.push(STOP_LINE);
	return lines;
}

// The gate's success line; the folders come from its own walks.
export function checkLine(counts: CheckCounts): string {
	return `reserved check: ${counts.paths} path(s), ${counts.untracked} untracked file(s), ${counts.folders} folder(s), ${counts.cargo} Cargo file(s), ${counts.rust} Rust source(s) and ${counts.modules} module(s) and config(s) checked, with their folders, references and scanned folders; no problem found in them`;
}

const REGULAR = new Set(["100644", "100755"]);
const LINKS = new Set(["120000", "160000"]);
const WORKSPACE = "pnpm-workspace.yaml";
const ROOT_LOCKFILE = "pnpm-lock.yaml";
// The list of pinned files, which names each reserved package they connect.
const PINNED_LIST = "tools/verify/lib/allowed.ts";

// A path compared with an allowed root's, in lower case, for which files the content rules read. One
// that meets a root only through anyCase is read: where names don't fold so it is a folder of its
// own, and where they do, the checkout gives it a kind other than a file's before any read.
const fold = (text: string): string => text.toLowerCase();
const dirOf = (file: string): string => {
	const dir = posix.dirname(file);
	return dir === "." ? "" : dir;
};
const dotted = (file: string): boolean =>
	file.split("/").some((part) => part === "." || part === "..");

export type FileKind =
	| "cargo"
	| "cargo-lock"
	| "rust"
	| "config"
	| "manifest"
	| "tsconfig"
	| "turbo"
	| "lockfile"
	| "html"
	| "css"
	| "module";

// A Vitest or Vite config's name as anyCase reads it, with any extension.
export const RUNNER_CONFIG: RegExp = /^(?:vitest\.config|vite\.config|vitest\.workspace)\.[^/]+$/;
const TSCONFIG = /^(?:tsconfig[^/]*|jsconfig)\.json$/;
const MODULE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

// The rules that read a file, by its name in any case (anyCase). rustup follows a toolchain file's
// path, so its text gets the Cargo text rules.
export function fileKind(file: string): FileKind | null {
	const name = anyCase(posix.basename(file));
	const folder = anyCase(posix.basename(posix.dirname(file)));
	if (name === "cargo.toml" || name === "deny.toml") return "cargo";
	if (folder === ".cargo" && (name === "config" || name === "config.toml")) return "cargo";
	if (name === "rust-toolchain" || name === "rust-toolchain.toml") return "cargo";
	if (name === "cargo.lock") return "cargo-lock";
	if (name.endsWith(".rs")) return "rust";
	if (RUNNER_CONFIG.test(name)) return "config";
	if (name === "package.json") return "manifest";
	if (TSCONFIG.test(name)) return "tsconfig";
	if (name === "turbo.json") return "turbo";
	if (name === ROOT_LOCKFILE) return "lockfile";
	if (/\.html?$/.test(name)) return "html";
	if (name.endsWith(".css")) return "css";
	if (MODULE.test(name)) return "module";
	return null;
}

// Rule 2's file kinds, in any case (anyCase): Windows checkouts read cargo.toml too.
function rustNamed(file: string): boolean {
	const parts = anyCase(file).split("/");
	const name = parts.at(-1) ?? "";
	return (
		name.endsWith(".rs") ||
		name === "cargo.toml" ||
		name === "cargo.lock" ||
		name.startsWith("rust-toolchain") ||
		parts.slice(0, -1).includes(".cargo")
	);
}

function byKind<T>(make: (kind: TripwireKind) => T): Record<TripwireKind, T> {
	return {
		G1: make("G1"),
		G2: make("G2"),
		G3: make("G3"),
		G4: make("G4"),
		G5: make("G5"),
		G6: make("G6"),
		G7: make("G7"),
		G8a: make("G8a"),
		G9: make("G9"),
		G10a: make("G10a"),
	};
}

export function tripwire(input: TreeInput): Problems {
	const { entries, untracked, allowedRoots, allowedDocs, crates = [] } = input;
	const { held: pinned, links, sources = [] } = input.pins ?? { held: [], links: [] };
	const found = byKind(() => new Set<string>());
	const checked = { paths: 0, untracked: 0, cargo: 0, rust: 0, modules: 0 };
	const result = (gitExit: number | null): Problems => ({
		found: byKind((kind) => [...found[kind]].toSorted()),
		gitExit,
		checked: { ...checked },
	});
	if ("gitExit" in entries) return result(entries.gitExit);
	if ("gitExit" in untracked) return result(untracked.gitExit);
	const enabled = new Set(input.rules ?? TRIPWIRE_RULES);
	// What G10a found, whether it runs or not: G7 leaves an unreadable workspace file to it.
	const unread = new Set<string>();
	const add = (kind: TripwireKind, item: string): void => {
		if (kind === "G10a") unread.add(item);
		if (enabled.has(kind)) found[kind].add(item);
	};

	const modes = new Map<string, string>();
	for (const entry of entries) if (!modes.has(entry.path)) modes.set(entry.path, entry.mode);
	const loose = [...new Set(untracked)].filter((file) => !modes.has(file));
	const paths = [...modes.keys(), ...loose];
	checked.paths = modes.size;
	checked.untracked = loose.length;

	// Rules 1, 2 and 8: names and modes only. Rule 1 also reads a reserved path's spelling on disk,
	// which Biome's negations match where it differs from the index's.
	for (const file of paths) {
		if (anyCase(posix.basename(file)) === "turbo.jsonc") add("G6", file);
		if (!reservedWord.test(file)) continue;
		const crate = inCrate(crates, file);
		const permitted =
			crate ||
			allowedRoots.some((root) => root.endsWith("/") && file.startsWith(root)) ||
			allowedDocs.includes(file);
		const disk = input.spelling?.(file) ?? null;
		const lower = lowerCaseReserved(file) && (disk === null || lowerCaseReserved(disk));
		if (!permitted || !lower) add("G1", file);
		if (!crate && rustNamed(file)) add("G2", file);
	}
	for (const [file, mode] of modes) {
		if (LINKS.has(mode)) add("G8a", file);
		else if (!REGULAR.has(mode)) add("G10a", file);
	}

	// Content: only regular, ordinary files, each read at most once.
	const roots = allowedRoots.map((root) => (root.endsWith("/") ? root : `${root}/`));
	const ordinary = (file: string): boolean =>
		inCrate(crates, file) ||
		(!reservedWord.test(file) && !roots.some((root) => fold(file).startsWith(fold(root))));
	const readable = new Set(
		paths.filter((file) => ordinary(file) && REGULAR.has(modes.get(file) ?? "100644")),
	);
	const texts = new Map<string, string | null>();
	const read = (file: string): string | null => {
		const known = texts.get(file);
		if (known !== undefined) return known;
		let text: string | null = null;
		if (readable.has(file)) {
			const got = input.text(file);
			if (got === "unreadable") add("G10a", file);
			else if (got !== "absent") {
				text = got;
				const kind = fileKind(file);
				if (kind === "cargo" || kind === "cargo-lock") checked.cargo++;
				else if (kind === "rust") checked.rust++;
				else checked.modules++;
			}
		}
		texts.set(file, text);
		return text;
	};
	const objects = new Map<string, JsonObject | null>();
	const object = (file: string): JsonObject | null => {
		const known = objects.get(file);
		if (known !== undefined) return known;
		const text = read(file);
		const json = text === null ? undefined : parseJson(text);
		const value = isObject(json) ? json : null;
		if (text !== null && value === null) add("G10a", file);
		objects.set(file, value);
		return value;
	};

	// Rule 7: the allowed set against the workspace.
	const workspace = read(WORKSPACE);
	const globs = workspace === null ? null : packageGlobs(workspace);
	if (globs === null && !unread.has(WORKSPACE)) add("G7", WORKSPACE);
	for (const root of allowedRoots) {
		if (!rootIntact(root, globs, paths, modes)) add("G7", root);
	}
	for (const crate of crates) if (!crateIntact(crate, paths, modes, read)) add("G7", crate.root);
	for (const doc of allowedDocs) {
		if (!/^docs\/(?:[\w.-]+\/)*[\w.-]+\.md$/.test(doc) || dotted(doc)) add("G7", doc);
	}

	// The crates that are here, each with the packages that hold a pinned file for it: only one that is
	// here may be named, each in its places (withoutCrate).
	const here = crates
		.filter(({ root }) => modes.has(`${root}Cargo.toml`))
		.map((crate): [ReservedCrate, readonly Holder[]] => [
			crate,
			sources
				.filter(({ root }) => root === crate.root)
				.map(({ manifest }) => {
					const toml = parseToml(read(manifest) ?? "");
					return { manifest, name: tableAt(toml, "package")?.name };
				}),
		]);
	const unnamed = (file: string, text: string): string =>
		here.reduce((rest, [crate, holders]) => withoutCrate(rest, file, crate, holders), text);

	// Ordinary workspace packages by name, for turbo's pkg#task references.
	const packages = new Map<string, string>();
	const packageDirs: string[] = [];
	const rootName = nameOf(readable.has("package.json") ? object("package.json") : null);
	if (rootName !== null) packages.set(rootName, "");
	for (const file of readable) {
		const dir = dirOf(file);
		if (posix.basename(file) !== "package.json" || globs === null || !inWorkspace(dir, globs)) {
			continue;
		}
		packageDirs.push(dir);
		const name = nameOf(object(file));
		if (name !== null && !packages.has(name)) packages.set(name, dir);
	}

	// tsc's projects, each with the configs it reads through an extends string that starts with ./ or
	// ../ and names a readable tsconfig-named file; any other form ends the chain there.
	const follow: TsconfigFollow = (config, value) => {
		if (typeof value !== "string" || !/^\.\.?\//.test(value)) return [];
		const target = posix.join(dirOf(config), value);
		return readable.has(target) && fileKind(target) === "tsconfig" ? [target] : [];
	};
	const projects = tsconfigProjects([...readable], object).map((project) => ({
		project,
		layers: tsconfigLayers(project, object, follow).layers,
	}));
	// The configs that are a layer of some project, a project's own among them.
	const layered = new Set(projects.flatMap(({ layers }) => layers.map(({ file }) => file)));

	const reach: Reach = (value, anchor) => reaches(value, anchor, roots);
	// Once a pinned file connects a reserved package, other ordinary code takes such a package's name
	// from a pinned file alone, so a string of its own that holds a reserved package's folder name
	// counts as a pointer, and so does a reserved crate's name once that crate is here. A spike's
	// doesn't: no other code loads one, and tools name its files.
	const packaged = pinned.length === 0 ? [] : roots.filter((root) => !root.startsWith("spikes/"));
	const folders = [...packaged, ...here.map(([{ root }]) => root)].map((root) =>
		anyCase(posix.basename(root)),
	);
	const names = ({ literals }: ScannedModule): boolean =>
		folders.length > 0 &&
		literals.some(({ value }) => folders.some((name) => anyCase(value).includes(name)));
	for (const file of readable) {
		const kind = fileKind(file);
		const dir = dirOf(file);
		if (kind === "cargo" || kind === "cargo-lock") {
			const text = read(file);
			if (text === null) continue;
			if (kind === "cargo" && cargoWords(text).some((value) => RESERVED_AT_START.test(value))) {
				add("G3", file);
			}
			// As it stands, and as Cargo reads its keys and strings: an escape may spell a name too.
			const rest = unnamed(file, text);
			if ([rest, ...cargoWords(rest)].some((value) => reservedWord.test(value))) add("G5", file);
		} else if (kind === "rust") {
			const text = read(file);
			if (text === null) continue;
			const reading = readRust(text);
			const named = (name: string): boolean =>
				RESERVED_AT_START.test(name) || reservedWord.test(name);
			if (reading.cfgUnknown > 0 || reading.cfgNames.some(named)) add("G4", file);
			// A crate's own sources name what is reserved, and so may the one file pinned for it.
			const own = inCrate(crates, file) || sources.some((item) => item.file === file);
			const words = own ? [] : [...reading.strings, ...reading.names];
			if (words.some((value) => reservedWord.test(value))) add("G5", file);
		} else if (kind === "lockfile") {
			const text = read(file);
			if (text === null) continue;
			const root = file === ROOT_LOCKFILE;
			const own = root ? roots.map((folder) => folder.slice(0, -1)) : [];
			for (const line of lockLines(text, own, root ? links : [])) add("G9", `${file}:${line}`);
		} else if (kind === "module" || kind === "config") {
			const text = read(file);
			if (text === null) continue;
			// A scan that ends open read the file only in part, as JSON that doesn't parse.
			const scanned = scanModule(text, moduleOptions(file));
			const pin = pinned.find((item) => item.file === file);
			const own: Reach = (value, anchor, field) =>
				!(field === "module:dynamic" && pin?.specifiers.includes(value)) &&
				reach(value, anchor, field);
			if (scanned.open) add("G10a", file);
			else if (
				kind === "module" ? moduleReaches(scanned, dir, own) : configReaches(scanned, dir, reach)
			) {
				add("G6", file);
			} else if (pin === undefined && file !== PINNED_LIST && names(scanned)) add("G6", file);
		} else if (kind === "html") {
			const text = read(file);
			if (text === null) continue;
			// A page that ends inside a comment or a tag was read only in part.
			const html = page(text);
			if (html.open) add("G10a", file);
			else if (htmlReaches(html, dir, reach)) add("G6", file);
		} else if (kind === "css") {
			const text = read(file);
			if (text === null) continue;
			// A stylesheet that ends inside a comment, a string or a url() was read only in part.
			const style = stylesheet(text);
			if (style.open) add("G10a", file);
			else if (cssReaches(style.urls, dir, reach)) add("G6", file);
		} else if (kind === "manifest" || kind === "tsconfig" || kind === "turbo") {
			const json = object(file);
			if (json === null) continue;
			let points: boolean;
			if (kind === "manifest") points = manifestReaches(withoutLinks(json, dir, links), dir, reach);
			else if (kind === "tsconfig") points = tsconfigReaches(json, dir, reach, layered.has(file));
			else points = turboReaches(json, { dir, packages, anchors: packageDirs, reach });
			if (points) add("G6", file);
		}
	}
	// Each project's leading ${configDir} values, read at its own folder; and a project that no layer
	// gives include or files, which tsc reads from its own folder down.
	for (const { project, layers } of projects) {
		const sets = (key: string): boolean => tsSetting(layers, key) !== null;
		if (layers.length === 0) continue;
		if (configDirReaches(layers, dirOf(project), reach)) add("G6", project);
		if (sets("include") || sets("files")) continue;
		if (reach("**/*", dirOf(project), "tsconfig:include")) add("G6", project);
	}
	return result(null);
}

// pnpm-workspace.yaml's packages: list, read with reserved-tests.ts's workspaceGlobs grammar; null
// where that throws.
const PACKAGE_LINE = /^ {2}- ((?:\w[\w.-]*\/)*\w[\w.-]*(?:\/\*)?)$/;
function packageGlobs(text: string): string[] | null {
	if (/\r(?!\n)/.test(text)) return null;
	const lines = text
		.replace(/^\uFEFF/, "")
		.split(/\r?\n/)
		.map((line) => line.replace(/[ \t]+$/, ""))
		.filter((line) => !/^[ \t]*(?:#|$)/.test(line));
	const start = lines.indexOf("packages:");
	if (start < 0 || lines.lastIndexOf("packages:") !== start) return null;
	const globs: string[] = [];
	for (const line of lines.slice(start + 1)) {
		if (!/^[ \t]/.test(line)) break;
		const glob = PACKAGE_LINE.exec(line)?.[1];
		if (glob === undefined) return null;
		globs.push(glob);
	}
	return globs.length === 0 ? null : globs;
}

function inWorkspace(dir: string, globs: readonly string[]): boolean {
	return globs.some((glob) =>
		glob.endsWith("/*") ? dir !== "" && dirOf(dir) === glob.slice(0, -2) : dir === glob,
	);
}

// An allowed root is a reserved-named folder that a <parent>/* glob makes a workspace package; once
// it holds anything, its own package.json is tracked.
const ROOT = /^((?:[\w.-]+\/)*[\w.-]+)\/([\w.-]+)\/$/;
function rootIntact(
	root: string,
	globs: readonly string[] | null,
	paths: readonly string[],
	modes: ReadonlyMap<string, string>,
): boolean {
	const match = ROOT.exec(root);
	if (match === null || dotted(root) || globs === null) return false;
	const [, parent = "", name = ""] = match;
	if (!reservedWord.test(name) || !globs.includes(`${parent}/*`)) return false;
	if (!paths.some((file) => file.startsWith(root))) return true;
	return REGULAR.has(modes.get(`${root}package.json`) ?? "");
}

// --- reserved crates (rules 5 and 7) ---

// What a crate's folder may hold: its Cargo.toml, and the sources of its library and of its tests. A
// build script, a program, an example, a config or a test that is a folder of its own, each of which
// Cargo or its tools take by its name, is none of them.
const CRATE_SOURCE = /^(?:src|tests)\/(?:[a-z\d_]+\/)*[a-z\d_]+\.rs$/;
const CRATE_PROGRAM = /^(?:src\/(?:main\.rs$|bin\/)|tests\/[^/]+\/main\.rs$)/;
const CRATE_ROOT = /^[a-z\d-]+\/[a-z\d-]+\/$/;
const PACKAGE_KEYS = new Set(["name", "version", "edition", "rust-version", "license", "publish"]);
const SPEC_KEYS = new Set(["version", "features", "default-features"]);

// Whether a dependency is one the crate's entry lists: a crate of this repository by its path alone,
// an installed one by its version and listed features. A feature turned on here is on for every crate
// that is built with it, and a renamed package would be another one than the name says.
function specHolds(held: string | readonly string[] | undefined, spec: Toml): boolean {
	if (held === undefined) return false;
	const keys = isTable(spec) ? Object.keys(spec) : [];
	if (typeof held === "string") return isTable(spec) && keys.length === 1 && spec.path === held;
	if (typeof spec === "string") return true;
	const features = isTable(spec) ? (spec.features ?? []) : null;
	return (
		keys.every((key) => SPEC_KEYS.has(key)) &&
		Array.isArray(features) &&
		features.every((feature) => typeof feature === "string" && held.includes(feature))
	);
}

// A reserved crate's entry is a reserved-named folder below one other folder; once that holds
// anything, it holds a library and its tests alone, whose Cargo.toml says no more than a package's
// name and facts and the listed dependencies.
function crateIntact(
	{ root, dependencies: listed }: ReservedCrate,
	paths: readonly string[],
	modes: ReadonlyMap<string, string>,
	read: (file: string) => string | null,
): boolean {
	const name = posix.basename(root);
	if (!CRATE_ROOT.test(root) || !reservedWord.test(name)) return false;
	const held = paths.filter((file) => file.startsWith(root)).map((file) => file.slice(root.length));
	if (held.length === 0) return true;
	const tracked = (file: string): boolean => REGULAR.has(modes.get(`${root}${file}`) ?? "");
	const library = (file: string): boolean =>
		file === "Cargo.toml" || (CRATE_SOURCE.test(file) && !CRATE_PROGRAM.test(file));
	if (!held.every(library) || !tracked("Cargo.toml") || !tracked("src/lib.rs")) return false;
	const toml = parseToml(read(`${root}Cargo.toml`) ?? "");
	const { package: facts, dependencies, ...others }: TomlTable = toml ?? {};
	return (
		isTable(facts) &&
		isTable(dependencies) &&
		Object.keys(others).length === 0 &&
		facts.name === name &&
		Object.keys(facts).every((key) => PACKAGE_KEYS.has(key)) &&
		Object.entries(dependencies).every(([key, spec]) =>
			specHolds(Object.hasOwn(listed, key) ? listed[key] : undefined, spec),
		)
	);
}

// A package that holds a pinned file for a crate: its Cargo.toml, and the name in it.
interface Holder {
	readonly manifest: string;
	readonly name: Toml | undefined;
}

// A Cargo file's text less each place where it may name a crate that is here, for rule 5: the name in
// the crate's own Cargo.toml; the member of the workspace whose folder holds the crate's; the crate's
// package in that workspace's Cargo.lock, with the dependencies of its holders on it; and in a holder's
// Cargo.toml one line, a dependency of nothing but the crate's path. Any other place stays, and so
// does each of these where the file holds something else there. An empty string stands in the name's
// place, so that what is left still parses.
function withoutCrate(
	text: string,
	file: string,
	{ root }: ReservedCrate,
	holders: readonly Holder[],
): string {
	const [workspace, name] = [posix.dirname(root), posix.basename(root)];
	const quoted = `"${name}"`;
	const without = (rest: string): string => rest.replace(quoted, '""');
	if (file === `${root}Cargo.toml`) return without(text);
	if (file === `${workspace}/Cargo.toml`) {
		const members = tableAt(parseToml(text), "workspace")?.members;
		return Array.isArray(members) && members.includes(name) ? without(text) : text;
	}
	if (file === `${workspace}/Cargo.lock`) {
		const packages = parseToml(text)?.package;
		const tables = Array.isArray(packages) ? packages.filter(isTable) : [];
		const own = tables.filter((item) => item.name === name);
		const users = tables.filter(
			({ dependencies }) => Array.isArray(dependencies) && dependencies.includes(name),
		);
		const local = [...own, ...users].every(({ source }) => source === undefined);
		const held = users.every((item) => holders.some((holder) => holder.name === item.name));
		if (own.length !== 1 || !local || !held) return text;
		return users.reduce(without, without(text));
	}
	if (holders.some(({ manifest }) => manifest === file)) {
		const at = posix.relative(posix.dirname(file), posix.dirname(`${root}x`));
		const line = `\n${name} = { path = "${at}" }\n`;
		const depends = isTable(tableAt(parseToml(text), "dependencies")?.[name]);
		return depends ? text.replaceAll("\r\n", "\n").replace(line, "\n") : text;
	}
	return text;
}

// --- pointers (rule 6) ---

// Whether a value from an ordinary file names a reserved word or, used as a path from anchor (a
// folder below the root, "" for the root itself; null for a name that isn't a path), could reach
// into an allowed root, as a path or a glob. field says where the value came from; rule 6 doesn't
// use it, the gate's reference checks do.
type Reach = (value: string, anchor: string | null, field: string) => boolean;

// A value one of rule 6's readers takes for a pointer, with its anchor and its field: module:<kind>
// for a module's literals (lib/imports.ts's kinds), config, html, manifest:<field> for an entry
// point or a script token, manifest:name for a dependency's name, and manifest:<kind> for its spec
// as dependencySpec reads it (manifest:local holding the normalised path).
export interface Pointer {
	readonly value: string;
	readonly anchor: string | null;
	readonly field: string;
}

// Every pointer rule 6 reads in an ordinary module, Vitest or Vite config, HTML file or package.json,
// each once, in the order it reads them; null for any other file (a tsconfig among them, which
// refs-config reads key by key), and "unparsable" for JSON it can't parse, a module or config whose
// scan ends open and a page that ends inside a comment or a tag. The gate's reference checks follow
// these, passing a module's scan when they hold it; tripwire() never calls this.
export function pointersOf(
	file: string,
	text: string,
	scanned?: ScannedModule,
): readonly Pointer[] | "unparsable" | null {
	const kind = fileKind(file);
	const found: Pointer[] = [];
	const seen = new Set<string>();
	const collect: Reach = (value, anchor, field) => {
		const key = JSON.stringify([value, anchor, field]);
		if (!seen.has(key)) found.push({ value, anchor, field });
		seen.add(key);
		return false;
	};
	const dir = dirOf(file);
	if (kind === "module" || kind === "config") {
		const scan = scanned ?? scanModule(text, moduleOptions(file));
		if (scan.open) return "unparsable";
		if (kind === "module") moduleReaches(scan, dir, collect);
		else configReaches(scan, dir, collect);
	} else if (kind === "html") {
		const html = page(text);
		if (html.open) return "unparsable";
		htmlReaches(html, dir, collect);
	} else if (kind === "manifest") {
		const json = parseJson(text);
		if (!isObject(json)) return "unparsable";
		manifestReaches(json, dir, collect);
	} else return null;
	return found;
}

const ABSOLUTE = /^(?:[A-Za-z][A-Za-z\d+.-]*:|[\\/])/;
// biome-ignore lint/suspicious/noTemplateCurlyInString: lib/imports.ts's placeholder for a template's computed part.
const COMPUTED = "${}";
// A computed part could be anything, which a check by literals can't follow: it matches no
// folder.
const OPAQUE = "\uE001";

export function reaches(value: string, anchor: string | null, roots: readonly string[]): boolean {
	if (reservedWord.test(value)) return true;
	if (anchor === null || ABSOLUTE.test(value)) return false;
	const alternatives = expandBraces(value.replaceAll(COMPUTED, OPAQUE).replaceAll("\\", "/"));
	if (alternatives === null) return roots.length > 0;
	return alternatives.some((alternative) => {
		const target = resolved(anchor, alternative);
		if (target === null) return roots.length > 0;
		return reservedWord.test(target.join("/")) || roots.some((root) => enters(target, root));
	});
}

// anchor joined with a relative path or glob, with . and .. resolved; null where .. follows **,
// which could climb anywhere.
function resolved(anchor: string, relative: string): string[] | null {
	const parts: string[] = [];
	for (const part of [...anchor.split("/"), ...relative.split("/")]) {
		if (part === "" || part === ".") continue;
		const last = parts.at(-1);
		if (part !== "..") parts.push(part);
		else if (last === "**") return null;
		else if (last === undefined || last === "..") parts.push(part);
		else parts.pop();
	}
	return parts;
}

// Whether the path or glob in parts can match the root folder or anything below it.
function enters(parts: readonly string[], root: string): boolean {
	for (const [index, folder] of root.split("/").filter(Boolean).entries()) {
		const part = parts[index];
		if (part === undefined) return false;
		if (part === "**") return true;
		if (!partMatches(part, folder)) return false;
	}
	return true;
}

// An extglob such as !(a) or @(a|b), a POSIX class such as [[:alpha:]] or a brace range such as
// {a..c}: any name, rather than parsing it.
const ANY_NAME = /[@!+*?]\(|\[:|\{[^{}]*\.\.[^{}]*\}/;

// One path segment of a glob against a folder name, as anyCase reads both: a file system that folds
// names could open either for the other.
function partMatches(given: string, folder: string): boolean {
	const [pattern, name] = [anyCase(given), anyCase(folder)];
	if (ANY_NAME.test(pattern)) return true;
	if (!/[*?[]/.test(pattern)) return pattern === name;
	let source = "";
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i] ?? "";
		if (c === "*") source += ".*";
		else if (c === "?") source += ".";
		else if (c === "[" && pattern.indexOf("]", i + 2) > 0) {
			const close = pattern.indexOf("]", i + 2);
			const body = pattern.slice(i + 1, close);
			const negated = body.startsWith("!") || body.startsWith("^");
			source += `[${negated ? "^" : ""}${(negated ? body.slice(1) : body).replace(/[\\\]^]/g, "\\$&")}]`;
			i = close;
		} else source += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	}
	try {
		return new RegExp(`^${source}$`, "is").test(name);
	} catch {
		return true;
	}
}

// Brace alternatives, {a,b} and nested; null past 256 of them.
export function expandBraces(text: string): string[] | null {
	let results = [text];
	for (;;) {
		const next: string[] = [];
		let expanded = false;
		for (const item of results) {
			const span = braceSpan(item);
			if (span === null) {
				next.push(item);
				continue;
			}
			expanded = true;
			for (const alternative of span.alternatives) {
				next.push(`${item.slice(0, span.start)}${alternative}${item.slice(span.end)}`);
			}
			if (next.length > 256) return null;
		}
		if (!expanded) return next;
		results = next;
	}
}

// The first {…} with a comma at its own level.
function braceSpan(
	text: string,
): { readonly start: number; readonly end: number; readonly alternatives: string[] } | null {
	for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
		let depth = 0;
		let from = start + 1;
		const alternatives: string[] = [];
		for (let i = start; i < text.length; i++) {
			const c = text[i];
			if (c === "{") depth++;
			else if (c === "," && depth === 1) {
				alternatives.push(text.slice(from, i));
				from = i + 1;
			} else if (c === "}") {
				depth--;
				if (depth > 0) continue;
				alternatives.push(text.slice(from, i));
				if (alternatives.length > 1) return { start, end: i + 1, alternatives };
				break;
			}
		}
	}
	return null;
}

const withoutQuery = (value: string): string => value.replace(/[?#].*$/s, "");

// A module: what it imports, loads or resolves, and every literal that names a path from its
// folder (specifierAnchor), whatever call it is in, with a backslash read as a separator, which is
// the only reading of one that can leave the module's own folder. Other strings, such as
// root-anchored data, aren't pointers.
function moduleReaches(scanned: ScannedModule, dir: string, reach: Reach): boolean {
	return scanned.literals.some(({ value, kind }) => {
		const field = `module:${kind}`;
		if (specifierAnchor(kind, value) !== null) {
			return reach(value, dir, field) || reach(withoutQuery(value), dir, field);
		}
		return kind !== "other" && reach(value, null, field);
	});
}

// A Vitest or Vite config: every string, anchored at its folder; one a loading form takes keeps its
// module kind, and every other is a config string.
function configReaches(scanned: ScannedModule, dir: string, reach: Reach): boolean {
	return scanned.literals.some(({ value, kind }) => {
		const field = kind === "other" ? "config" : `module:${kind}`;
		return reach(value, dir, field) || reach(withoutQuery(value), dir, field);
	});
}

// A page (lib/imports.ts's page): each URL its attributes name, from its folder, a leading slash
// read from there too, as Vite's root; its inline scripts, read as modules in its folder; every
// string of its import maps; and its style elements' and attributes' references.
function htmlReaches(html: Page, dir: string, reach: Reach): boolean {
	const url = (value: string): boolean => {
		const local = withoutQuery(value.replace(/^\/+/, ""));
		return reach(value, null, "html") || reach(local, dir, "html");
	};
	for (const { name, value, urls } of html.attributes) {
		if ((urls ?? []).some(url)) return true;
		if (name === "style" && cssReaches(stylesheet(value).urls, dir, reach)) return true;
	}
	for (const style of html.styles) if (cssReaches(stylesheet(style).urls, dir, reach)) return true;
	for (const { kind, src, text } of html.scripts) {
		if (kind === "module" && !src && moduleReaches(scanModule(text), dir, reach)) return true;
		const json = kind === "importmap" ? parseJson(text) : undefined;
		if (json !== undefined && stringsIn(json).some(url)) return true;
	}
	return false;
}

// A stylesheet: each @import and url() value, from its folder, a leading slash read from there too.
function cssReaches(urls: readonly string[], dir: string, reach: Reach): boolean {
	return urls.some((value) => {
		const local = withoutQuery(value.replace(/^\/+/, ""));
		return reach(value, null, "css") || reach(local, dir, "css");
	});
}

// Rule 6 for a file that a pinned one leads to, which lies in an allowed root itself: whether it
// names a reserved word in anything but a path or glob that stays in the allowed roots. A package's
// name is no such path, so a reserved package loads neither another nor a vendor's by its name.
export function pinnedReaches(file: string, text: string, roots: readonly string[]): boolean {
	const kind = fileKind(file);
	const dir = dirOf(file);
	const within = (value: string, anchor: string): boolean =>
		expandBraces(value.replaceAll(COMPUTED, OPAQUE).replaceAll("\\", "/"))?.every((each) => {
			const target = resolved(anchor, each);
			return target !== null && roots.some((root) => `${target.join("/")}/`.startsWith(root));
		}) ?? false;
	// A page's or a stylesheet's URL is read as a name first; one that is a path is read as that next.
	const url = (value: string, field: string): boolean =>
		(field === "css" || field === "html") && !ABSOLUTE.test(value);
	const reach: Reach = (value, anchor, field) => {
		if (!reaches(value, anchor, roots)) return false;
		return anchor === null ? !url(value, field) : ABSOLUTE.test(value) || !within(value, anchor);
	};
	if (kind === "module") return moduleReaches(scanModule(text, moduleOptions(file)), dir, reach);
	if (kind === "config") return configReaches(scanModule(text, moduleOptions(file)), dir, reach);
	if (kind === "html") return htmlReaches(page(text), dir, reach);
	if (kind === "css") return cssReaches(stylesheet(text).urls, dir, reach);
	const json = kind === "manifest" || kind === "tsconfig" ? parseJson(text) : undefined;
	if (!isObject(json)) return false;
	return kind === "manifest"
		? manifestReaches(json, dir, reach)
		: tsconfigReaches(json, dir, reach, false);
}

// The fields that name a package's entry points (Vite reads browser, module, jsnext:main and jsnext
// before main), its bins and its imports map.
export const ENTRY_FIELDS: ReadonlySet<string> = new Set([
	"main",
	"module",
	"types",
	"typings",
	"bin",
	"browser",
	"jsnext:main",
	"jsnext",
	"exports",
	"imports",
]);
// The fields that map dependency names to the specs pnpm installs.
export const DEPENDENCY_FIELDS: ReadonlySet<string> = new Set([
	"dependencies",
	"devDependencies",
	"peerDependencies",
	"optionalDependencies",
]);
// The other fields that hold dependency names or specs.
const NAME_FIELDS = new Set([
	"peerDependenciesMeta",
	"bundleDependencies",
	"bundledDependencies",
	"overrides",
	"resolutions",
]);

// A dependency spec as pnpm 11.28.6 reads it. "local": a path, from link:, file:, workspace: then a
// dot, or a bare spec that starts as a path does (a dot, a slash or backslash, ~ then one of them,
// or a drive), normalised as pnpm normalises it: backslashes to slashes, and the protocol dropped,
// with any slashes before ~, a dot, a slash or a drive. "registry": a version, range or tag, which
// names no file. "workspace": workspace: then a range, which links the workspace package of the
// dependency's own name; a body with letters or an @, which could name another package, is none.
// "unsupported": every other form (git and URL forms, npm:, jsr:, catalog:, portal:, a tarball, a
// bare path with a separator, an empty spec).
export type DependencySpec =
	| { readonly kind: "local"; readonly path: string }
	| { readonly kind: "registry" | "workspace" | "unsupported" };

const LOCAL_PROTOCOL = /^(?:link|file):|^workspace:\./;
const LOCAL_BARE = /^(?:[./\\]|~[/\\]|[A-Za-z]:)/;
const WORKSPACE_RANGE = /^[0-9*^~<>=][0-9xX*^~<>=|. -]*$/;
const REGISTRY = /^(?!\.)(?=.*[^ ])[0-9A-Za-z.+_^~<>=|* -]+$/;
const TARBALL = /\.(?:tgz|tar\.gz|tar|tar\.bz2|tbz2|tbz)$/i;

export function dependencySpec(spec: string): DependencySpec {
	if (LOCAL_PROTOCOL.test(spec) || LOCAL_BARE.test(spec)) {
		const local = spec
			.replaceAll("\\", "/")
			.replace(/^(?:file|link|workspace):\/*([A-Z]:)/i, "$1")
			.replace(/^(?:file|link|workspace):(?:\/*([~./]))?/, "$1");
		return { kind: "local", path: local };
	}
	if (spec.startsWith("workspace:")) {
		return { kind: WORKSPACE_RANGE.test(spec.slice(10)) ? "workspace" : "unsupported" };
	}
	return { kind: REGISTRY.test(spec) && !TARBALL.test(spec) ? "registry" : "unsupported" };
}

// A local spec's path that starts from the home folder, the file system's root or a drive: rule 6
// reads it without an anchor.
const UNANCHORED = /^(?:~|\/|[A-Za-z]:)/;

// package.json: entry points, dependency names and specs, and script tokens, at its package. A
// script's tokens are its text split at blanks, quotes, = and the shell's operators. A token reads
// as a path when it starts with a dot, a ~, which the shell expands to a home folder, or a drive's
// own working folder (C:x), or holds a separator; and so does any other token but a flag (-x, --x)
// and one with a $ or %, which a command may read as a file in its working folder, the package
// folder pnpm runs scripts in.
export const SCRIPT_SPLIT: RegExp = /[\s"'`;&|()<>,=]+/;
export const SCRIPT_PATH: RegExp = /^[.~]|^[A-Za-z]:|[\\/]/;
const SCRIPT_WORD = /^[^-$%][^$%]*$/;
function manifestReaches(json: JsonObject, dir: string, reach: Reach): boolean {
	return json.object.some(([field, value]) => {
		if (ENTRY_FIELDS.has(field)) {
			return someString(value, (text, key) => reach(text, key ? null : dir, `manifest:${field}`));
		}
		if (DEPENDENCY_FIELDS.has(field) || NAME_FIELDS.has(field)) {
			return someString(value, (text, key) => {
				if (key) return reach(text, null, "manifest:name");
				const spec = dependencySpec(text);
				if (spec.kind !== "local") return reach(text, null, `manifest:${spec.kind}`);
				return reach(spec.path, UNANCHORED.test(spec.path) ? null : dir, "manifest:local");
			});
		}
		if (field === "scripts") {
			return someString(value, (text, key) =>
				key
					? reach(text, null, "manifest:scripts")
					: text.split(SCRIPT_SPLIT).some((token) => {
							if (token === "") return false;
							const anchored = SCRIPT_PATH.test(token) || SCRIPT_WORD.test(token);
							return reach(token, anchored ? dir : null, "manifest:scripts");
						}),
			);
		}
		return false;
	});
}

// The package.json of folder `dir` without the links to a reserved package that a pinned file allows
// it: each a workspace:* entry of its dependencies, under no other field and with no other spec.
function withoutLinks(json: JsonObject, dir: string, links: readonly PinnedLink[]): JsonObject {
	const names = links.filter(({ importer }) => importer === dir).map(({ name }) => name);
	const kept = (value: Json): Json =>
		isObject(value)
			? {
					object: value.object.filter(
						([name, spec]) => spec !== "workspace:*" || !names.includes(name),
					),
				}
			: value;
	return {
		object: json.object.map(([field, value]) => [
			field,
			field === "dependencies" ? kept(value) : value,
		]),
	};
}

// biome-ignore lint/suspicious/noTemplateCurlyInString: tsconfig's placeholder for its own folder.
const CONFIG_DIR = "${configDir}";
// A types entry names a package, or a path when it starts like one: relative, from a slash or
// from a drive.
const TYPES_PATH = /^(?:\.\.?(?:[\\/]|$)|[\\/]|[A-Za-z]:)/;

// An include value as tsc reads it: once it is resolved from anchor, a last part with no dot, * or
// ? stands for that folder and everything below it.
function includeGlob(anchor: string, value: string): string {
	const parts = resolved(anchor, value.replaceAll(CONFIG_DIR, ".").replaceAll("\\", "/"));
	if (parts === null || /[.*?]/.test(parts.at(-1) ?? "")) return value;
	return value === "" ? "**/*" : `${value.replace(/[\\/]+$/, "")}/**/*`;
}

// tsconfig: the keys through which tsc reaches files, at its folder. tsc reads paths from there
// too, as it no longer reads baseUrl; a tool that still does would take them from baseUrl, so they
// are read from both. In a config that is a layer of some project (`layer`), a value in
// ${configDir}'s leading form is left to the project pass, which reads it at each project.
function tsconfigReaches(json: JsonObject, dir: string, reach: Reach, layer: boolean): boolean {
	const at =
		(anchor: string | null, key: string) =>
		(text: string): boolean =>
			reach(text.replaceAll(CONFIG_DIR, "."), anchor, `tsconfig:${key}`);
	const own = (text: string): boolean => !layer || !leadingConfigDir(text);
	for (const [key, value] of json.object) {
		const values = stringsIn(value);
		if (key === "extends") {
			if (values.some((text) => at(text.startsWith(".") ? dir : null, key)(text))) return true;
		} else if (key === "include") {
			if (values.some((text) => own(text) && at(dir, key)(includeGlob(dir, text)))) return true;
		} else if (key === "files") {
			if (values.filter(own).some(at(dir, key))) return true;
		} else if (key === "references") {
			if (values.some(at(dir, key))) return true;
		} else if (key === "compilerOptions" && isObject(value)) {
			const bases = value.object
				.filter(([option]) => option === "baseUrl")
				.flatMap(([, setting]) => stringsIn(setting))
				.map((base) => base.replaceAll(CONFIG_DIR, "."));
			const anchors = [
				dir,
				...bases.map((base) => (ABSOLUTE.test(base) ? null : posix.join(dir || ".", base))),
			];
			for (const [option, setting] of value.object) {
				if (option === "baseUrl") {
					if (stringsIn(setting).some(at(dir, option))) return true;
				} else if (option === "rootDirs" || option === "typeRoots" || OUTPUTS.has(option)) {
					if (stringsIn(setting).filter(own).some(at(dir, option))) return true;
				} else if (option === "types") {
					const hit = stringsIn(setting).some((text) =>
						at(TYPES_PATH.test(text.replaceAll(CONFIG_DIR, ".")) ? dir : null, option)(text),
					);
					if (hit) return true;
				} else if (option === "paths") {
					const hit = someString(setting, (text, alias) =>
						alias
							? reach(text, null, "tsconfig:paths")
							: own(text) && anchors.some((anchor) => at(anchor, option)(text)),
					);
					if (hit) return true;
				}
			}
		}
	}
	return false;
}

// Where tsc writes its output and its build info, which tsc -b reads back.
const OUTPUTS = new Set(["outDir", "declarationDir", "tsBuildInfoFile"]);

// The keys, then the compiler options, whose ${configDir} values rule 6 reads at each project.
const CONFIG_DIR_KEYS: readonly (readonly [string, boolean])[] = [
	["include", false],
	["files", false],
	["typeRoots", true],
	["rootDirs", true],
	["paths", true],
	...[...OUTPUTS].map((option) => [option, true] as const),
];

// Whether a value in ${configDir}'s leading form, which a project takes from its last layer to set
// one of CONFIG_DIR_KEYS, reaches into an allowed root from the project's folder `dir`.
function configDirReaches(layers: readonly TsconfigLayer[], dir: string, reach: Reach): boolean {
	return CONFIG_DIR_KEYS.some(([key, options]) => {
		const found = tsSetting(layers, key, options);
		const texts = found === null ? [] : stringsIn(found.value).filter(leadingConfigDir);
		return texts.some((text) => {
			const value = `.${text.slice(CONFIG_DIR.length)}`;
			return reach(key === "include" ? includeGlob(dir, value) : value, dir, `tsconfig:${key}`);
		});
	});
}

interface TurboScope {
	// The turbo.json's own folder: "" for the root's.
	readonly dir: string;
	readonly packages: ReadonlyMap<string, string>;
	// Every ordinary workspace package folder, where the root's tasks run.
	readonly anchors: readonly string[];
	readonly reach: Reach;
}

const TURBO_ROOT = "$TURBO_ROOT$/";
// Only these leave the turbo.json check: hashing inputs, env names and the schema.
const TURBO_EXEMPT = new Set([
	"$schema",
	"globalDependencies",
	"globalEnv",
	"globalPassThroughEnv",
]);
const TASK_EXEMPT = new Set(["inputs", "env", "passThroughEnv"]);

// turbo.json: every key but the exempt ones. Globs anchor at the package whose task they belong to
// ($TURBO_ROOT$ and the root's //#tasks at the root), and dependsOn and with may name only ordinary
// workspace packages, since turbo runs those tasks even in a package a filter left out.
function turboReaches(json: JsonObject, scope: TurboScope): boolean {
	const { dir, packages, anchors, reach } = scope;
	const outside = (ref: string): boolean => {
		if (reach(ref, null, "turbo")) return true;
		const hash = ref.indexOf("#");
		if (hash < 0) return false;
		const name = ref.slice(ref.startsWith("^") ? 1 : 0, hash);
		return name !== "//" && !packages.has(name);
	};
	const glob = (value: string, from: readonly string[]): boolean => {
		if (value.startsWith(TURBO_ROOT)) return reach(value.slice(TURBO_ROOT.length), "", "turbo");
		if (value.startsWith("!") || from.length === 0) return reach(value, null, "turbo");
		return from.some((anchor) => reach(value, anchor, "turbo"));
	};
	const anyReaches = (value: Json, from: readonly string[]): boolean =>
		someString(value, (text, key) => (key ? reach(text, null, "turbo") : glob(text, from)));
	const taskAnchors = (task: string): readonly string[] => {
		if (dir !== "") return [dir];
		const hash = task.indexOf("#");
		if (hash < 0) return anchors;
		const name = task.slice(0, hash);
		const at = name === "//" ? "" : packages.get(name);
		return at === undefined ? anchors : [at];
	};
	for (const [key, value] of json.object) {
		if (TURBO_EXEMPT.has(key)) continue;
		if (key === "extends") {
			if (!Array.isArray(value) || value.length !== 1 || value[0] !== "//") return true;
		} else if ((key === "tasks" || key === "pipeline") && isObject(value)) {
			for (const [task, config] of value.object) {
				if (outside(task)) return true;
				const from = taskAnchors(task);
				if (!isObject(config)) {
					if (anyReaches(config, from)) return true;
					continue;
				}
				for (const [option, setting] of config.object) {
					if (TASK_EXEMPT.has(option)) continue;
					const hit =
						option === "dependsOn" || option === "with"
							? someString(setting, (text) => outside(text))
							: reach(option, null, "turbo") || anyReaches(setting, from);
					if (hit) return true;
				}
			}
		} else if (reach(key, null, "turbo") || anyReaches(value, [dir])) return true;
	}
	return false;
}

// --- lockfile (rule 9) ---

const IMPORTER_KEY = /^ {2}(['"]?)(.+)\1:(?: \{\})?[ \t]*$/;

// The lines that name a reserved word, other than an allowed root's own importer key and the lines
// pnpm writes for a link a pinned file allows: the dependency's key, workspace:* and its folder,
// under dependencies of the importer that may have it.
function lockLines(text: string, own: readonly string[], links: readonly PinnedLink[]): number[] {
	const found: number[] = [];
	const linked = new Set<number>();
	let importers = false;
	let importer = "";
	let field = "";
	const lines = text.split("\n").map((raw) => (raw.endsWith("\r") ? raw.slice(0, -1) : raw));
	for (const [index, line] of lines.entries()) {
		if (/^\S/.test(line)) importers = line.trimEnd() === "importers:";
		const key = importers ? IMPORTER_KEY.exec(line)?.[2] : undefined;
		if (/^ {2}\S/.test(line)) [importer, field] = [key ?? "", ""];
		if (/^ {4}\S/.test(line)) field = line.trim();
		for (const { name, link } of links.filter((item) => item.importer === importer)) {
			const block = [
				`      '${name}':`,
				"        specifier: workspace:*",
				`        version: link:${link}`,
			];
			const same = block.every((written, at) => lines[index + at] === written);
			if (importers && field === "dependencies:" && same) linked.add(index).add(index + 2);
		}
		if (!reservedWord.test(line) || linked.has(index)) continue;
		if (key === undefined || !own.includes(key)) found.push(index + 1);
	}
	return found;
}

// --- Cargo and Rust words (rules 3 and 4) ---

// The word "reserved" at a word start: its eight letters, each in either case, after anything but an
// ASCII letter (a digit, _, - or any other character, or the start), or with its R in upper case
// right after a lower-case letter. x9reserved, maintainer_reserved, x-reserved, Reserved_live,
// fooReserved and xRESERVED match; preserved, unreserved and PRESERVED don't.
const RESERVED_AT_START =
	/(?<![A-Za-z])[Rr][Ee][Ss][Ee][Rr][Vv][Ee][Dd]|(?<=\p{Ll})R[Ee][Ss][Ee][Rr][Vv][Ee][Dd]/u;

// What rule 3 reads in a Cargo-kind file: every key, table headers' and dotted keys' among them,
// and every string value, at any depth, but no comment; the whole text where parseToml can't read it.
function cargoWords(text: string): readonly string[] {
	const toml = parseToml(text);
	if (toml === null) return [text];
	const words: string[] = [];
	const visit = (value: Toml): void => {
		if (typeof value === "string") words.push(value);
		else if (Array.isArray(value)) for (const item of value) visit(item);
		else if (typeof value === "object") {
			for (const [key, item] of Object.entries(value)) {
				words.push(key);
				visit(item);
			}
		}
	};
	visit(toml);
	return words;
}

// --- JSON ---

// An object keeps its entries in order. parseJson refuses a key given twice in one object, which
// readers part on: some take the first, others the last.
export interface JsonObject {
	readonly object: readonly (readonly [string, Json])[];
}
export type Json = string | number | boolean | null | readonly Json[] | JsonObject;

export const isObject = (value: Json | undefined): value is JsonObject =>
	typeof value === "object" && value !== null && "object" in value;

// Calls visit on every key and string inside value; true as soon as one call is.
function someString(value: Json, visit: (text: string, key: boolean) => boolean): boolean {
	if (typeof value === "string") return visit(value, false);
	if (typeof value !== "object" || value === null) return false;
	if ("object" in value) {
		return value.object.some(([key, inner]) => visit(key, true) || someString(inner, visit));
	}
	return value.some((inner) => someString(inner, visit));
}

function stringsIn(value: Json): string[] {
	const found: string[] = [];
	someString(value, (text, key) => {
		if (!key) found.push(text);
		return false;
	});
	return found;
}

function nameOf(manifest: JsonObject | null): string | null {
	const names = (manifest?.object ?? []).filter(([key]) => key === "name").map(([, name]) => name);
	const last = names.at(-1);
	return typeof last === "string" ? last : null;
}

// A workspace package folder with its manifest's name and whether that manifest sets exports: the
// one package list the gate's reference checks take names from.
export interface WorkspacePackage {
	// Below the repository root, with / separators.
	readonly dir: string;
	// null for a reserved-named folder (every allowed root is one), and for a manifest that can't be
	// read or has no string name.
	readonly name: string | null;
	readonly exports: boolean;
}

// Each package folder's entry, from its package.json as `read` gives it (null where it can't be
// read). A reserved-named folder's manifest is never asked for.
export function workspacePackages(
	dirs: readonly string[],
	read: (rel: string) => string | null,
): WorkspacePackage[] {
	return dirs.map((dir) => {
		if (reservedWord.test(dir)) return { dir, name: null, exports: false };
		const text = read(dir === "" ? "package.json" : `${dir}/package.json`);
		const json = text === null ? undefined : parseJson(text);
		const manifest = isObject(json) ? json : null;
		const name = nameOf(manifest);
		const exports = manifest?.object.filter(([key]) => key === "exports").at(-1)?.[1];
		return { dir, name, exports: name !== null && exports !== undefined && exports !== null };
	});
}

class Unparsable extends Error {}

const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const JSON_ESCAPES: Readonly<Record<string, string>> = {
	'"': '"',
	"\\": "\\",
	"/": "/",
	b: "\b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
};

// A // comment's end that readers part on: tsc ends the comment at a carriage return with no line
// feed after it, at U+2028 and at U+2029, where a reader that ends it only at a line feed reads on.
const LONE_END = /^(?:\r(?!\n)|[\u2028\u2029])/;
// A raw line break, which a string may not hold: readers that end the string there read other keys
// after it than readers that read on.
const LINE_BREAK = /[\n\r\u2028\u2029]/;

// JSON with comments and trailing commas, as tsconfig and turbo.json allow; undefined if it doesn't
// parse. A // comment ends at the first line end lib/imports.ts knows, and one that ends at a
// LONE_END is refused, as are a string that holds a LINE_BREAK and an object that gives a key twice
// (compared once escapes are decoded).
export function parseJson(text: string): Json | undefined {
	let at = text.startsWith("\uFEFF") ? 1 : 0;
	const space = (): void => {
		for (;;) {
			const c = text[at];
			if (c === " " || c === "\t" || c === "\n" || c === "\r") at++;
			else if (c === "/" && text[at + 1] === "/") {
				const end = jsLineEnd(text, at);
				if (LONE_END.test(text.slice(end, end + 2))) throw new Unparsable();
				at = Math.min(end + 1, text.length);
			} else if (c === "/" && text[at + 1] === "*") {
				const end = text.indexOf("*/", at + 2);
				if (end < 0) throw new Unparsable();
				at = end + 2;
			} else return;
		}
	};
	const string = (): string => {
		let value = "";
		at++;
		for (;;) {
			const c = text[at];
			if (c === undefined) throw new Unparsable();
			if (c === '"') {
				at++;
				return value;
			}
			if (c !== "\\") {
				if (LINE_BREAK.test(c)) throw new Unparsable();
				value += c;
				at++;
				continue;
			}
			const escaped = text[at + 1] ?? "";
			const hex = /^[0-9A-Fa-f]{4}$/.exec(text.slice(at + 2, at + 6))?.[0];
			if (escaped === "u" && hex !== undefined) {
				value += String.fromCharCode(Number.parseInt(hex, 16));
				at += 6;
			} else {
				const simple = JSON_ESCAPES[escaped];
				if (simple === undefined) throw new Unparsable();
				value += simple;
				at += 2;
			}
		}
	};
	const value = (depth: number): Json => {
		if (depth > 256) throw new Unparsable();
		space();
		const c = text[at];
		if (c === "{" || c === "[") {
			at++;
			const close = c === "{" ? "}" : "]";
			const entries: [string, Json][] = [];
			const keys = new Set<string>();
			const items: Json[] = [];
			space();
			while (text[at] !== close) {
				if (c === "{") {
					if (text[at] !== '"') throw new Unparsable();
					const key = string();
					if (keys.has(key)) throw new Unparsable();
					keys.add(key);
					space();
					if (text[at] !== ":") throw new Unparsable();
					at++;
					entries.push([key, value(depth + 1)]);
				} else items.push(value(depth + 1));
				space();
				if (text[at] === ",") {
					at++;
					space();
				} else if (text[at] !== close) throw new Unparsable();
			}
			at++;
			return c === "{" ? { object: entries } : items;
		}
		if (c === '"') return string();
		for (const [word, literal] of [
			["true", true],
			["false", false],
			["null", null],
		] as const) {
			if (text.startsWith(word, at)) {
				at += word.length;
				return literal;
			}
		}
		NUMBER.lastIndex = at;
		const number = NUMBER.exec(text)?.[0];
		if (number === undefined) throw new Unparsable();
		at += number.length;
		return Number(number);
	};
	try {
		const parsed = value(0);
		space();
		return at === text.length ? parsed : undefined;
	} catch (error) {
		if (error instanceof Unparsable) return undefined;
		throw error;
	}
}

// --- tsconfig projects and layers ---

// A config a project reads: its own, or one it reaches through extends.
export interface TsconfigLayer {
	// Below the repository root, with / separators.
	readonly file: string;
	readonly dir: string;
	readonly json: JsonObject;
}

export interface TsconfigLayers {
	// Bases first and the project last.
	readonly layers: readonly TsconfigLayer[];
	// Whether the chain took a form the caller's follow refused, a cycle or a 17th extended config.
	readonly broken: boolean;
}

// One hop of extends from a config: the configs its extends value (undefined for none) names, in
// order, or "broken" for a form the caller refuses.
export type TsconfigFollow = (
	file: string,
	value: Json | undefined,
) => readonly string[] | "broken";

// An extends value in a form these checks follow.
export interface ExtendsPath {
	readonly path: string;
}

// An extends value as a path these checks follow: one string that starts with ./ or ../, or is
// absolute (from a slash, or a drive letter and a slash), holds no backslash and no ${, and ends in
// .json. null for every other form: a list, a package name, . or .., a name that starts with a dot
// alone, a folder, a name without .json, and anything but a string.
export function extendsForm(value: Json | undefined): ExtendsPath | null {
	if (typeof value !== "string" || !value.endsWith(".json")) return null;
	if (value.includes("\\") || value.includes("${")) return null;
	if (value.startsWith("./") || value.startsWith("../")) return { path: value };
	return /^(?:[A-Za-z]:)?\//.test(value) ? { path: value } : null;
}

const PROJECT_NAME = /^tsconfig[^/]*\.json$/;

// The configs tsc may build as projects: each listed tsconfig.json in any case, and each other
// tsconfig*.json whose object (from `object`, null where there is none) sets include or files at
// its top level. A name counts in lower case and as anyCase reads it on `platform`, which is how a
// file system that ignores case may open it for tsc's own name.
export function tsconfigProjects(
	files: readonly string[],
	object: (rel: string) => JsonObject | null,
	platform: NodeJS.Platform = process.platform,
): string[] {
	return files.filter((file) => {
		const base = posix.basename(file);
		const names = [fold(base), anyCase(base, platform)];
		if (names.includes("tsconfig.json")) return true;
		const json = names.some((name) => PROJECT_NAME.test(name)) ? object(file) : null;
		return json?.object.some(([key]) => key === "include" || key === "files") ?? false;
	});
}

const lastOf = (json: JsonObject, key: string): Json | undefined =>
	json.object.filter(([name]) => name === key).at(-1)?.[1];

// The configs a project reads through extends, bases first and the project last, each read once;
// one `object` can't give is left out. A cycle, an extends past the 16th extended config and a form
// `follow` refuses end that branch and mark the chain broken.
export function tsconfigLayers(
	project: string,
	object: (rel: string) => JsonObject | null,
	follow: TsconfigFollow,
): TsconfigLayers {
	const layers: TsconfigLayer[] = [];
	const seen = new Set<string>();
	const open = new Set<string>();
	let broken = false;
	const visit = (file: string, depth: number): void => {
		if (depth > 16 || open.has(file)) {
			broken = true;
			return;
		}
		if (seen.has(file)) return;
		seen.add(file);
		const json = object(file);
		if (json === null) return;
		open.add(file);
		const next = follow(file, lastOf(json, "extends"));
		if (next === "broken") broken = true;
		else for (const base of next) visit(base, depth + 1);
		open.delete(file);
		layers.push({ file, dir: dirOf(file), json });
	};
	visit(project, 0);
	return { layers, broken };
}

// A top-level key's value, or with `options` a compiler option's, from the last layer that sets
// it, with that layer; null where none does.
export function tsSetting(
	layers: readonly TsconfigLayer[],
	key: string,
	options = false,
): { readonly layer: TsconfigLayer; readonly value: Json } | null {
	for (const layer of layers.toReversed()) {
		const holder = options ? lastOf(layer.json, "compilerOptions") : layer.json;
		const value = isObject(holder) ? lastOf(holder, key) : undefined;
		if (value !== undefined) return { layer, value };
	}
	return null;
}

// Whether a value is ${configDir} alone, or starts with ${configDir}/ and holds no other ${: the one
// form of it these checks read, at each project that takes the value.
export function leadingConfigDir(value: string): boolean {
	const rest = value.startsWith(CONFIG_DIR) ? value.slice(CONFIG_DIR.length) : null;
	return rest !== null && (rest === "" || rest.startsWith("/")) && !rest.includes("${");
}

// Where a project reads a path value of one of its layers, and as what: from the layer's folder for
// a value without ${, and from the project's, with ./ in its place, for one in ${configDir}'s leading
// form; "unsupported" for any other ${, which no source here says how tsc reads.
export function configDirAnchor(
	value: string,
	layerDir: string,
	projectDir: string,
): { readonly anchor: string; readonly text: string } | "unsupported" {
	if (leadingConfigDir(value)) {
		return { anchor: projectDir, text: `.${value.slice(CONFIG_DIR.length)}` };
	}
	return value.includes("${") ? "unsupported" : { anchor: layerDir, text: value };
}

// Not a command: the gate runs these rules, after checking its own files.
if (typeof import.meta.main !== "boolean") {
	console.error("nothing ran: this Node can't say if it started this file (see .node-version)");
	process.exit(1);
}
if (import.meta.main) {
	console.error("reserved-tripwire.ts: a module, not a command; run node tools/verify/gate.ts");
	process.exitCode = 2;
}
