import { tierFiles } from "../../../reserved-tests.ts";
import {
	configDirAnchor,
	expandBraces,
	isObject,
	type Json,
	type JsonObject,
	parseJson,
	RUNNER_CONFIG,
	tsconfigLayers,
	tsconfigProjects,
	tsSetting,
	type WorkspacePackage,
} from "../reserved-tripwire.ts";
import { runnerSettings, scanModule } from "./imports.ts";
import {
	BABEL_CONFIG,
	BIOME_CONFIGS,
	ENV_FILE,
	POSTCSS_CONFIG,
	pnpmFolders,
	TSCONFIGS,
} from "./listing.ts";
import {
	absolutePath,
	belowRoot,
	buildOutput,
	Candidates,
	cargoFile,
	configClosure,
	driveRelative,
	OUTSIDE,
	parseToml,
	type Refusal,
	resolveFrom,
	type Toml,
	type TomlTable,
	tableAt,
	tsconfigFollow,
	tsPath,
	walkableGlob,
} from "./references.ts";
import { anyCase, type Checkout, fold, type Kind } from "./safe-fs.ts";

// The folders tools scan for their own inputs, checked by names and kinds only through
// Checkout.walk, which never enters node_modules, .git or a link. A link, junction or redirect a
// tool would follow there is refused, and so is a file it would pick up that isn't a regular, listed
// file. Nothing here reads a file but a listed tsconfig or Cargo manifest, for the folders and
// targets they name, and a package.json in a build's output (TYPE_ONLY). The allowed reserved roots
// are the maintainer's, and no scan enters them.

export type ScanCheck =
	| "scan-pnpm"
	| "scan-tsc"
	| "scan-vitest"
	| "scan-cargo"
	| "scan-verify"
	| "scan-prefetch"
	| "scan-biome";

export interface ScanInput {
	readonly checkout: Checkout;
	readonly listed: (rel: string) => boolean;
	// The ordinary listed files that are regular files: the only files read here.
	readonly files: readonly string[];
	readonly text: (rel: string) => string | null;
	readonly allowedRoots: readonly string[];
	// lib/listing.ts's packageDirs, for pnpm's and turbo's package folders.
	readonly packages: {
		readonly dirs: readonly string[];
		readonly refused: readonly { rel: string; kind: Kind | "unlisted" | "unsupported" }[];
	};
	readonly walks: Walks;
	// lib/references.ts's ReferenceInput.inside, for Cargo's scan alone.
	readonly inside?: (rel: string) => boolean;
	// lib/references.ts's ReferenceInput.packages: the workspace packages, by name.
	readonly workspace?: readonly WorkspacePackage[];
	// lib/references.ts's ReferenceInput.platform.
	readonly platform?: NodeJS.Platform;
	// The gate's runner places (lib/gate.ts's runnerPlaces), the listed runner configs' folders, whose
	// files tool-configs reads; worked out from the files where none are given.
	readonly runners?: readonly string[];
}

export interface ScanResult {
	readonly refused: readonly Refusal[];
	// Every folder the scan looked into.
	readonly folders: ReadonlySet<string>;
}

interface Entry {
	readonly rel: string;
	readonly kind: Kind;
}

const dirOf = (file: string): string => {
	const cut = file.lastIndexOf("/");
	return cut < 0 ? "" : file.slice(0, cut);
};
const baseOf = (file: string): string => file.slice(file.lastIndexOf("/") + 1);
const join = (dir: string, name: string): string => (dir === "" ? name : `${dir}/${name}`);
// Whether `rel` is `folder` or below it, as the platform compares paths.
const within = (rel: string, folder: string): boolean => {
	if (folder === "") return true;
	const [path, base] = [fold(rel), fold(folder)];
	return path === base || path.startsWith(`${base}/`);
};

// Full walks below a folder, each walked once: every entry in walk order with its kind. A folder
// below one already walked, in any spelling the platform reads as its own, comes from that walk,
// its entries spelled as the walk found them. An allowed root is visited but never listed.
export class Walks {
	readonly #checkout: Checkout;
	readonly #roots: readonly string[];
	readonly #walked = new Map<string, { readonly kind: Kind; readonly entries: readonly Entry[] }>();

	constructor(checkout: Checkout, allowedRoots: readonly string[] = []) {
		this.#checkout = checkout;
		this.#roots = allowedRoots.map((root) => fold(root));
	}

	#held(rel: string): boolean {
		const folded = fold(`${rel}/`);
		return this.#roots.some((root) => folded.startsWith(root));
	}

	below(base: string): { readonly kind: Kind; readonly entries: readonly Entry[] } {
		const key = fold(base);
		const known = this.#walked.get(key);
		if (known !== undefined) return known;
		for (const [folder, walked] of this.#walked) {
			if (walked.kind !== "dir" || !within(base, folder)) continue;
			const kind = this.#checkout.kindOf(base);
			const below = ({ rel }: Entry): boolean => within(rel, base) && fold(rel) !== key;
			const found = { kind, entries: kind === "dir" ? walked.entries.filter(below) : [] };
			this.#walked.set(key, found);
			return found;
		}
		const entries: Entry[] = [];
		const kind = this.#checkout.walk(base, (rel, found) => {
			entries.push({ rel, kind: found });
			return !this.#held(rel);
		});
		const found = { kind, entries };
		this.#walked.set(key, found);
		return found;
	}

	// A folder's own entries, without walking below it.
	entries(base: string): { readonly kind: Kind; readonly entries: readonly Entry[] } {
		const entries: Entry[] = [];
		const kind = this.#checkout.walk(base, (rel, found) => {
			entries.push({ rel, kind: found });
			return false;
		});
		return { kind, entries };
	}
}

interface Picker {
	// Whether the tool would look into this folder.
	descend(rel: string): boolean;
	// Whether the tool would pick this file up.
	picks(rel: string): boolean;
	// Whether the tool would load this entry, which no check here reads: refused whatever it is.
	refuses?(rel: string): boolean;
}

class Scan {
	readonly candidates: Candidates;
	readonly folders = new Set<string>();
	readonly #input: ScanInput;

	constructor(input: ScanInput) {
		this.#input = input;
		const { checkout, listed, inside } = input;
		this.candidates = new Candidates(checkout, listed, undefined, undefined, inside);
	}

	allowed(rel: string): boolean {
		const folded = fold(`${rel}/`);
		return this.#input.allowedRoots.some((root) => folded.startsWith(fold(root)));
	}

	// Walks base as the tool would: what it picks up must be a regular, listed file, and nothing it
	// would follow may be a link, a redirect or a folder that can't be listed. With an owner (the
	// config that asks for the walk), a base in an allowed root, or an allowed root's folder the picker
	// would descend into, refuses the owner as reserved; the walk never lists inside the root.
	pickUp(base: string, picker: Picker, owner?: string): void {
		if (this.allowed(base)) {
			if (owner !== undefined) this.candidates.refuse(owner, "reserved");
			return;
		}
		const { kind, entries } = this.#input.walks.below(base);
		if (kind === "missing") return;
		if (kind !== "dir") {
			this.candidates.refuse(base, kind);
			return;
		}
		this.folders.add(base);
		// Folders the tool wouldn't look into, compared as the platform compares paths: the entries
		// may come from a walk that spelled base another way.
		const pruned = new Set<string>();
		const skipped = (rel: string): boolean => {
			for (let at = dirOf(rel); at !== "" && !within(base, at); at = dirOf(at)) {
				if (pruned.has(fold(at))) return true;
			}
			return false;
		};
		for (const { rel, kind: found } of entries) {
			if (skipped(rel)) continue;
			if (picker.refuses?.(rel) === true && !this.allowed(rel)) {
				this.candidates.refuse(rel, found);
				if (found === "dir") pruned.add(fold(rel));
				continue;
			}
			if (found === "dir") {
				const allowed = this.allowed(rel);
				if (allowed && owner !== undefined && picker.descend(rel)) {
					this.candidates.refuse(owner, "reserved");
				}
				if (allowed || !picker.descend(rel)) pruned.add(fold(rel));
				else this.folders.add(rel);
			} else if (found === "file" || found === "hardlink" || found === "special") {
				if (picker.picks(rel)) this.candidates.file(rel);
			} else if (!this.allowed(rel) && (picker.descend(rel) || picker.picks(rel))) {
				this.candidates.refuse(rel, found);
			}
		}
	}
}

export function scan(check: ScanCheck, input: ScanInput): ScanResult {
	const run = new Scan(input);
	if (check === "scan-pnpm") {
		for (const { rel, kind } of input.packages.refused) run.candidates.refuse(rel, kind);
		for (const dir of input.packages.dirs) run.folders.add(dir);
	} else if (check === "scan-tsc") tscScan(input, run);
	else if (check === "scan-vitest") vitestScan(input, run);
	else if (check === "scan-cargo") cargoScan(input, run);
	else if (check === "scan-verify") verifyScan(input, run);
	else if (check === "scan-prefetch") prefetchScan(input, run);
	else biomeScan(input, run);
	return { refused: run.candidates.refused, folders: run.folders };
}

// --- tsc ---

// TypeScript's include and exclude patterns: * and ? stay inside one name and, opening a name,
// never match a leading dot; ** spans folders that don't start with a dot and aren't a package
// folder; a last part with no dot or wildcard is a folder and everything below it. Excludes match a
// path or any folder above it, and their wildcards match anything.
const PACKAGE_FOLDERS = new Set(["node_modules", "bower_components", "jspm_packages"]);
const FOLDS_CASE = process.platform === "win32" || process.platform === "darwin";

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// One name's pattern. Cargo's globs (classes) also take [...] classes, [!...] negated.
function namePattern(pattern: string, exclude: boolean, classes = false): RegExp {
	let source = "";
	const chars = [...pattern];
	for (let index = 0; index < chars.length; index++) {
		const char = chars[index] ?? "";
		const close = chars.indexOf("]", index + 2);
		if (char === "*") source += index === 0 && !exclude ? "(?:[^./][^/]*)?" : "[^/]*";
		else if (char === "?") source += index === 0 && !exclude ? "[^./]" : "[^/]";
		else if (classes && char === "[" && close > 0) {
			const body = chars.slice(index + 1, close).join("");
			const negated = body.startsWith("!");
			source += `[${negated ? "^" : ""}${(negated ? body.slice(1) : body).replace(/[\\\]^]/g, "\\$&")}]`;
			index = close;
		} else source += escaped(char);
	}
	return new RegExp(`^${source}$`, FOLDS_CASE ? "is" : "s");
}

// A class character both readings take as itself: printable ASCII but [ ] \ / and ^.
const CLASS_CHAR = /^[ -.0-Z_-~]$/;

// Whether each class in a Cargo glob's name, split as namePattern splits it (from [ to the first ]
// two characters on), reads the same in Cargo's glob and in namePattern's expression: after an
// optional !, a body that isn't empty, of class characters only, each range's ends in order. An
// unclosed [ isn't read either.
function readableClasses(part: string): boolean {
	const chars = [...part];
	for (let index = 0; index < chars.length; index++) {
		if (chars[index] !== "[") continue;
		const close = chars.indexOf("]", index + 2);
		if (close < 0) return false;
		const body = chars.slice(index + 1, close);
		const items = body[0] === "!" ? body.slice(1) : body;
		if (items.length === 0 || !items.every((char) => CLASS_CHAR.test(char))) return false;
		for (let at = 0; at < items.length; at++) {
			if (items[at + 1] !== "-" || at + 2 >= items.length) continue;
			if ((items[at] ?? "") > (items[at + 2] ?? "")) return false;
			at += 2;
		}
		index = close;
	}
	return true;
}

interface Spec {
	readonly parts: readonly string[];
	readonly names: readonly (RegExp | "**")[];
	// What a matched file may end with.
	readonly extensions: readonly string[];
}

const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];
const JS_EXTENSIONS = [".js", ".jsx", ".mjs", ".cjs"];

// A pattern from folder `anchor`, an absolute one from the root, resolved below the root; OUTSIDE for
// one that leaves the checkout, absolute elsewhere, climbing above the root or from a drive's own
// working folder, null for one tsc refuses (.. after **), and "unsupported" for one spelled in a
// form tsPath refuses: a backslash, a .git part, a %, a character no Windows name holds but * and ?.
function specOf(
	checkout: Checkout,
	anchor: string,
	pattern: string,
	extensions: readonly string[],
	exclude: boolean,
	platform?: NodeJS.Platform,
): Spec | typeof OUTSIDE | null | "unsupported" {
	const spelled = tsPath({ checkout, platform }, anchor, pattern, true);
	if ("refuse" in spelled) return spelled.refuse === "outside" ? OUTSIDE : "unsupported";
	let from = anchor;
	let text = pattern;
	if (driveRelative(text)) return OUTSIDE;
	if (absolutePath(text)) {
		const below = belowRoot(checkout, text, platform);
		if (below === OUTSIDE) return OUTSIDE;
		from = "";
		text = below;
	}
	const parts: string[] = [];
	for (const part of [...from.split("/"), ...text.split("/")]) {
		if (part === "" || part === ".") continue;
		if (part !== "..") parts.push(part);
		else if (parts.at(-1) === "**") return null;
		else if (parts.pop() === undefined) return OUTSIDE;
	}
	const last = parts.at(-1) ?? "";
	if (!/[.*?]/.test(last)) parts.push("**", "*");
	// tsc ignores an include ending in **; an exclude ending in it leaves that folder out whole.
	if (!exclude && parts.at(-1) === "**") return null;
	const tail = parts.at(-1) ?? "";
	const allowed = /\.json$/i.test(tail) ? [...extensions, ".json"] : extensions;
	return {
		parts,
		names: parts.map((part) => (part === "**" ? "**" : namePattern(part, exclude))),
		extensions: allowed,
	};
}

// Whether names match spec (all of it), or, as a folder, could hold a match (prefix).
function specMatches(
	spec: Spec,
	names: readonly string[],
	prefix: boolean,
	exclude: boolean,
): boolean {
	const memo = new Map<string, boolean>();
	const go = (i: number, j: number): boolean => {
		const key = `${i}:${j}`;
		const known = memo.get(key);
		if (known !== undefined) return known;
		let result: boolean;
		const pattern = spec.names[i];
		const name = names[j];
		if (pattern === undefined) result = j === names.length;
		// A ** may match no folder, so a pattern that ends in ** matches the names in full.
		else if (name === undefined) result = (pattern === "**" && go(i + 1, j)) || prefix;
		else if (pattern === "**") {
			const spans = exclude || (!name.startsWith(".") && !PACKAGE_FOLDERS.has(fold(name)));
			result = go(i + 1, j) || (spans && go(i, j + 1));
		} else result = pattern.test(name) && go(i + 1, j + 1);
		memo.set(key, result);
		return result;
	};
	return go(0, 0);
}

interface Project {
	readonly include: readonly Spec[];
	readonly exclude: readonly Spec[];
	// Whether an include pattern leaves the checkout.
	readonly outside: boolean;
}

const onlyStrings = (value: Json): value is readonly string[] =>
	Array.isArray(value) && value.every((item) => typeof item === "string");

// A pattern's folder and text, as configDirAnchor reads them.
type Anchored = Exclude<ReturnType<typeof configDirAnchor>, "unsupported">;

// A listed config's object; null where it can't be read or isn't an object.
const objectOf =
	(input: ScanInput) =>
	(rel: string): JsonObject | null => {
		const text = input.listed(rel) ? input.text(rel) : null;
		const json = text === null ? undefined : parseJson(text);
		return isObject(json) ? json : null;
	};

// A project's include and exclude patterns, through its extends: each key from the last config that
// sets it, its paths at that config's folder, or at the project's for ${configDir}'s leading form
// (configDirAnchor). "unparsable" for a project whose own text doesn't parse, and "unsupported" for
// an include or exclude that isn't a list of strings, an include pattern tsc rejects (.. after **,
// or a trailing **) or a ${ in another form, and for an extends chain that takes a form these checks
// don't follow (extendsTarget), a cycle, a 17th extended config, or a target that is there but isn't
// a listed tsconfig they can parse; null for one that can't be read.
function projectOf(
	input: ScanInput,
	file: string,
	object: (rel: string) => JsonObject | null,
): Project | "unparsable" | "unsupported" | null {
	const { layers, broken } = tsconfigLayers(file, object, tsconfigFollow(input, object));
	if (layers.length === 0) {
		const text = input.listed(file) ? input.text(file) : null;
		return text === null ? null : "unparsable";
	}
	if (broken) return "unsupported";
	const project = dirOf(file);
	const setting = (
		key: string,
		options = false,
	): { readonly dir: string; readonly value: Json } | null => {
		const found = tsSetting(layers, key, options);
		return found === null ? null : { dir: found.layer.dir, value: found.value };
	};
	// Each pattern with its folder, read through configDirAnchor; null where one holds a ${ form it
	// refuses.
	const anchored = (patterns: readonly (readonly [string, string])[]): Anchored[] | null => {
		const read: Anchored[] = [];
		for (const [dir, value] of patterns) {
			const at = configDirAnchor(value, dir, project);
			if (at === "unsupported") return null;
			read.push(at);
		}
		return read;
	};
	// tsc reads JavaScript as allowJs says, and as checkJs says where no layer sets allowJs. A value
	// but false counts as on, which only widens the scan.
	const js = setting("allowJs", true) ?? setting("checkJs", true);
	const extensions =
		js !== null && js.value !== false ? [...TS_EXTENSIONS, ...JS_EXTENSIONS] : TS_EXTENSIONS;
	const include = setting("include");
	const files = setting("files");
	const exclude = setting("exclude");
	if (include !== null && !onlyStrings(include.value)) return "unsupported";
	if (exclude !== null && !onlyStrings(exclude.value)) return "unsupported";
	const includes = anchored(
		include !== null && onlyStrings(include.value)
			? include.value.map((value) => [include.dir, value] as const)
			: files !== null
				? []
				: [[project, "**/*"]],
	);
	const excludes = anchored(
		exclude !== null && onlyStrings(exclude.value)
			? exclude.value.map((value) => [exclude.dir, value] as const)
			: ["outDir", "declarationDir"].flatMap((key) => {
					const out = setting(key, true);
					return out !== null && typeof out.value === "string"
						? [[out.dir, out.value] as const]
						: [];
				}),
	);
	if (includes === null || excludes === null) return "unsupported";
	let outside = false;
	const included: Spec[] = [];
	for (const { anchor, text } of includes) {
		const spec = specOf(input.checkout, anchor, text, extensions, false, input.platform);
		if (spec === "unsupported") return spec;
		if (spec === null) return "unsupported";
		if (spec === OUTSIDE) outside = true;
		else included.push(spec);
	}
	const excluded: Spec[] = [];
	for (const { anchor, text } of excludes) {
		const spec = specOf(input.checkout, anchor, text, extensions, true, input.platform);
		if (spec === "unsupported") return spec;
		// An exclude that leaves the checkout, or that tsc rejects, leaves nothing out of it.
		if (spec !== null && spec !== OUTSIDE) excluded.push(spec);
	}
	return { include: included, exclude: excluded, outside };
}

// Each listed tsconfig.json, and each other tsconfig*.json that sets include or files, is a project
// tsc may build (tsconfigProjects): what its include patterns pick up from their folders, outside
// its excludes. A project whose include leaves the checkout is refused, and so is one whose include
// reaches an allowed root (as reserved) and one the scan can't read in the forms it follows, for
// which nothing is scanned.
function tscScan(input: ScanInput, run: Scan): void {
	const object = objectOf(input);
	for (const file of tsconfigProjects(input.files, object, input.platform)) {
		const project = projectOf(input, file, object);
		if (project === null) continue;
		if (project === "unparsable" || project === "unsupported") {
			run.candidates.refuse(file, project);
			continue;
		}
		if (project.outside) run.candidates.refuse(file, "outside");
		const excluded = (rel: string): boolean => {
			const names = rel.split("/");
			return project.exclude.some((spec) =>
				names.some((_, end) => specMatches(spec, names.slice(0, end + 1), false, true)),
			);
		};
		const picker: Picker = {
			descend: (rel) =>
				!excluded(rel) &&
				project.include.some((spec) => specMatches(spec, rel.split("/"), true, false)),
			picks: (rel) => {
				const lower = rel.toLowerCase();
				return (
					!excluded(rel) &&
					project.include.some(
						(spec) =>
							spec.extensions.some((extension) => lower.endsWith(extension)) &&
							specMatches(spec, rel.split("/"), false, false),
					)
				);
			},
		};
		const bases = new Set<string>();
		for (const spec of project.include) {
			const base: string[] = [];
			for (const part of spec.parts.slice(0, -1)) {
				if (/[*?]/.test(part)) break;
				base.push(part);
			}
			bases.add(base.join("/"));
		}
		for (const base of bases) run.pickUp(base, picker, file);
	}
}

// --- Vitest ---

// Vitest's tier globs as the file-name endings they match (each is **/*<ending>, its braces
// expanded, matched with dot files included); one with too many alternatives takes every file.
const TIER_ENDINGS = Object.values(tierFiles)
	.flatMap((glob) => expandBraces(glob) ?? [""])
	.map((glob) => glob.replace(/^\*\*\/\*/, ""));

// Whether a file lies in a __mocks__ folder, in any case: Vitest's mocker loads one in place of the
// module of its name, from the root or beside the module. A mock path with .. segments that Vite
// can't resolve leads the mocker from the root's __mocks__ folder to any other folder, which this
// doesn't cover.
const mocked = (rel: string): boolean =>
	dirOf(rel)
		.split("/")
		.some((part) => anyCase(part) === "__mocks__");

// A package.json whose whole text is "type": "module", as a build writes one beside its scripts. It
// repeats the type every package here has, and no tool takes a path, a plugin or a setting from it.
const TYPE_ONLY = /^\s*\{\s*"type"\s*:\s*"module"\s*\}\s*$/;

// The configs Vitest and Vite load where they start (the root, each package folder and every folder
// between), by the tree rules' name of any extension and in any case, as Windows and macOS answer a
// name asked for in any case; every file a tier glob matches in a package folder (Vitest's walk
// takes dot folders and follows links); every snapshot file in or below one, which Vitest runs as
// code before the tests of the file beside it; every file in a __mocks__ folder in or below one;
// every Biome config in or below one, which Biome takes from each folder it scans; and below one,
// where a listed module may set Vite's root, as a build does: every runner config, which Vite loads
// from its root, every tsconfig.json or jsconfig.json, from which Vite's transform takes compiler
// options, every package.json, whose postcss key Vite's PostCSS search reads, but one a build
// writes in its own output that says nothing but its module type (TYPE_ONLY), every PostCSS, Babel
// or browserslist config or .env file, which no check here reads (a package folder's own are the
// tool-configs and package checks'), and every node_modules entry, of any kind and in any case,
// from which Node and Vite would resolve a package before the install's in the package folder, but a
// folder a build writes in its own output (buildOutput), which only the files beside it use.
// Each listed runner config's own include, includeSource and projects globs, and those of the
// local modules it imports, are walked too (vitestGlob); a folder a projects glob matches is a
// start of its own.
function vitestScan(input: ScanInput, run: Scan): void {
	const starts = new Set(pnpmFolders(input.packages.dirs));
	const configs = (start: string): void => {
		if (run.allowed(start)) return;
		const { kind, entries } = input.walks.entries(start);
		if (kind !== "dir") return;
		for (const { rel } of entries) {
			if (RUNNER_CONFIG.test(anyCase(baseOf(rel)))) run.candidates.file(rel);
		}
	};
	for (const start of starts) configs(start);
	const built = buildOutput({ packages: input.workspace ?? [], text: input.text });
	const typed = (rel: string): boolean =>
		built(rel) && TYPE_ONLY.test(input.checkout.readText(rel));
	for (const dir of input.packages.dirs) {
		const below = (rel: string): boolean => fold(dirOf(rel)) !== fold(dir);
		const picker: Picker = {
			descend: () => true,
			picks: (rel) => {
				const name = anyCase(baseOf(rel));
				return (
					TIER_ENDINGS.some((ending) => baseOf(rel).endsWith(ending)) ||
					name.endsWith(".snap") ||
					mocked(rel) ||
					BIOME_CONFIGS.has(name) ||
					(below(rel) && RUNNER_CONFIG.test(name)) ||
					(below(rel) && (TSCONFIGS.has(name) || (name === "package.json" && !typed(rel))))
				);
			},
			refuses: (rel) => {
				const name = anyCase(baseOf(rel));
				if (below(rel) && BABEL_CONFIG(name)) return true;
				if (name === "node_modules") return below(rel) && !built(rel);
				return below(rel) && (POSTCSS_CONFIG(name) || ENV_FILE(name));
			},
		};
		run.pickUp(dir, picker);
	}
	const projects = new Set<string>();
	for (const file of input.files) {
		if (!RUNNER_CONFIG.test(anyCase(baseOf(file))) || run.allowed(file)) continue;
		for (const { key, value } of configGlobs(input, file)) {
			const project = key === "projects" || key === "workspace";
			if (!value.startsWith("!")) vitestGlob(input, run, dirOf(file), value, project, projects);
		}
	}
	for (const folder of projects) if (!starts.has(folder)) configs(folder);
}

// The keys whose values Vitest walks as globs from the config's folder: test files (include,
// benchmark.include and typecheck.include among them), in-source tests, and projects.
const WALKED_KEYS = new Set(["include", "includeSource", "projects", "workspace"]);

// A runner config's walked values, in its own text and in each local module it imports, at any
// depth.
function configGlobs(
	input: ScanInput,
	file: string,
): readonly { readonly key: string; readonly value: string }[] {
	const text = input.text(file);
	if (text === null) return [];
	const config = { ...input, packages: input.workspace ?? [] };
	const helpers = configClosure(config, file, scanModule(text).literals).slice(1);
	const texts = [text, ...helpers.map((helper) => input.text(helper) ?? "")];
	return texts.flatMap((body) =>
		runnerSettings(body).values.filter(({ key }) => WALKED_KEYS.has(key)),
	);
}

// A glob part Vitest reads in a form tsc's patterns don't (a class, an extglob or a negation):
// any name, so the walk checks every file it could match.
const SPECIAL_PART = /[[\](){}!+@]/;
const WILD_PART = /[*?[\](){}!+@]/;
const ANY_NAME = /^[\s\S]*$/;

// The test files the module reader reads, by their extensions in lower case.
const SCANNED_MODULE = /\.[cm]?[jt]sx?$/;

// The runner config names a file a projects glob matches must have.
const PROJECT_CONFIG = /^(?:(?:vitest|vite)\.config|vitest\.workspace)\.(?:[cm]?[jt]s|json)$/i;

// One glob value of a runner config at folder `from`, walked as Vitest's include matches it: its
// brace alternatives each from the config's folder, dot folders included, names matched without
// case on every platform. Every file it could match must be a regular, listed file, and nothing a
// match could lie below a link, a junction or a redirect. For a projects glob, a matched folder is
// a start, and a matched file must be a runner config by name. A glob that leaves the checkout, or
// that refs-modules refuses as one these checks can't follow, isn't walked.
function vitestGlob(
	input: ScanInput,
	run: Scan,
	from: string,
	value: string,
	project: boolean,
	projects: Set<string>,
): void {
	if (!walkableGlob(value) || value.startsWith("~") || driveRelative(value)) return;
	for (const alternative of expandBraces(value) ?? []) {
		let text = alternative;
		let anchor = from;
		if (absolutePath(text)) {
			const below = belowRoot(input.checkout, text, input.platform);
			if (below === OUTSIDE) continue;
			anchor = "";
			text = below;
		}
		const parts: string[] = [];
		let inside = true;
		for (const part of [...anchor.split("/"), ...text.split("/")]) {
			if (part === "" || part === ".") continue;
			if (part !== "..") parts.push(part);
			else if (parts.pop() === undefined) inside = false;
		}
		if (!inside || parts.length === 0) continue;
		const names = parts.map((part) =>
			part === "**"
				? ("**" as const)
				: SPECIAL_PART.test(part)
					? ANY_NAME
					: new RegExp(namePattern(part, true).source, "is"),
		);
		// A glob that ends in ** takes every file below its folder.
		if (parts.at(-1) === "**") names.push(ANY_NAME);
		const spec: Spec = { parts, names, extensions: [] };
		const fixed = parts.findIndex((part) => WILD_PART.test(part));
		const base = parts.slice(0, fixed < 0 ? parts.length - 1 : fixed).join("/");
		const glob: Picker = {
			descend: (rel) => {
				const path = rel.split("/");
				if (project && specMatches(spec, path, false, true)) projects.add(rel);
				return specMatches(spec, path, true, true);
			},
			picks: (rel) => {
				if (!specMatches(spec, rel.split("/"), false, true)) return false;
				// Vitest runs a test file of any type as a module, which no reader here reads it as, and
				// reads the test environment its text names; the module reader reads a module's text
				// alone, so a matched JSON or CSS file is refused too.
				if (project ? PROJECT_CONFIG.test(baseOf(rel)) : SCANNED_MODULE.test(baseOf(rel)))
					return true;
				run.candidates.refuse(rel, "unsupported");
				return false;
			},
		};
		run.pickUp(base, glob);
	}
}

// --- Cargo ---

// The configs cargo clippy and cargo fmt read by name, which no manifest names.
const CLIPPY_CONFIGS = ["clippy.toml", ".clippy.toml"];
const RUSTFMT_CONFIGS = ["rustfmt.toml", ".rustfmt.toml"];

// The folders Checkout.walk never enters.
const UNWALKED = new Set(["node_modules", ".git"]);

// The names whose src/<name>.rs Cargo still takes as a target's source, with a warning, when the
// target names no path: a [lib]'s name, or the package's with - as _ where the [lib] gives none, a
// [[bin]]'s name, whatever its characters, and bench for a [[bench]] (whatever its name: a superset,
// as each is only kind-checked). null for a name with a separator or a colon, which Cargo would join
// into a path in another folder, or into a Windows file's stream.
function legacyTargets(toml: TomlTable): (string | null)[] {
	const pathless = (target: Toml | undefined): target is TomlTable =>
		typeof target === "object" && !Array.isArray(target) && target.path === undefined;
	const named = (target: Toml | undefined, fallback?: string): (string | null)[] => {
		const name = pathless(target) ? (target.name ?? fallback) : undefined;
		if (typeof name !== "string") return [];
		return [/[\\/:]/.test(name) ? null : name];
	};
	const list = (key: string): Toml[] => {
		const value = toml[key];
		return Array.isArray(value) ? value : [];
	};
	const pkg = tableAt(toml, "package") ?? tableAt(toml, "project");
	const crate = typeof pkg?.name === "string" ? pkg.name.replaceAll("-", "_") : undefined;
	return [
		...named(toml.lib, crate),
		...list("bin").flatMap((bin) => named(bin)),
		...(list("bench").some(pathless) ? ["bench"] : []),
	];
}

// Cargo's own scan of a crate: its build script (unless [package] build is false or names one),
// src/lib.rs, src/main.rs, the legacy src/<name>.rs of a target with no path (legacyTargets), the
// targets it finds in src/bin, tests, benches and examples (*.rs and */main.rs), glob members of a
// workspace, the Cargo.lock beside each manifest, and the manifests above it it reads to find its
// workspace; and each folder's .cargo config, rustup toolchain file and clippy and rustfmt configs
// from the crate up to the root, and rustfmt's from each Rust source's folder up, as rustfmt looks
// for its config from each file it formats. target/ is never walked.
function cargoScan(input: ScanInput, run: Scan): void {
	const targets = (folder: string): void => {
		const { kind, entries } = input.walks.entries(folder);
		if (kind === "missing") return;
		if (kind !== "dir") {
			run.candidates.refuse(folder, kind);
			return;
		}
		run.folders.add(folder);
		for (const { rel, kind: found } of entries) {
			if (found === "dir") {
				run.folders.add(rel);
				run.candidates.file(`${rel}/main.rs`);
			} else if (/\.rs$/i.test(rel)) run.candidates.file(rel);
			else if (found === "link" || found === "redirect" || found === "unreadable") {
				run.candidates.refuse(rel, found);
			}
		}
	};
	for (const manifest of input.files) {
		if (cargoFile(manifest, input.platform) !== "manifest") continue;
		const dir = dirOf(manifest);
		// Cargo reads a workspace's lockfile by name, from its root manifest's folder.
		run.candidates.file(join(dir, "Cargo.lock"));
		const text = input.text(manifest);
		const toml = text === null ? null : parseToml(text);
		if (toml === null) continue;
		const pkg = tableAt(toml, "package") ?? tableAt(toml, "project");
		if (pkg !== null) {
			if (pkg.build === undefined || pkg.build === true) run.candidates.file(join(dir, "build.rs"));
			run.candidates.file(join(dir, "src/lib.rs"));
			run.candidates.file(join(dir, "src/main.rs"));
			for (const name of legacyTargets(toml)) {
				if (name === null) run.candidates.refuse(manifest, "unsupported");
				else run.candidates.file(join(dir, `src/${name}.rs`));
			}
			for (const folder of ["src/bin", "tests", "benches", "examples"]) targets(join(dir, folder));
		}
		const workspace = tableAt(toml, "workspace");
		if (workspace !== null) members(input, run, manifest, workspace);
		for (let at = dir; ; at = dirOf(at)) {
			if (at !== dir) run.candidates.file(join(at, "Cargo.toml"));
			for (const name of [
				".cargo/config",
				".cargo/config.toml",
				"rust-toolchain",
				"rust-toolchain.toml",
				...CLIPPY_CONFIGS,
				...RUSTFMT_CONFIGS,
			]) {
				run.candidates.file(join(at, name));
			}
			if (at === "") break;
		}
	}
	for (const source of input.files) {
		if (!source.toLowerCase().endsWith(".rs")) continue;
		for (let at = dirOf(source); ; at = dirOf(at)) {
			for (const name of RUSTFMT_CONFIGS) run.candidates.file(join(at, name));
			if (at === "") break;
		}
	}
}

// A workspace's glob members (members without a wildcard are lib/references.ts's), outside its
// excludes: each folder they match must hold a regular, listed Cargo.toml where it holds one. A glob
// member that leaves the checkout refuses the manifest, and so does a glob member or an exclude
// with a backslash where one is part of a name, off Windows: Cargo reads another folder there than
// the walk does, and so does an absolute exclude that doesn't spell the checkout's path exactly.
// Cargo's glob walk follows links and enters every folder, so the manifest is refused
// as reserved when a glob member can reach into an allowed root (the root is never named or listed),
// and as unsupported when it runs through node_modules or .git, which the walk doesn't enter; a base,
// or a folder that matches in full or as a prefix, that is a link, a redirect or a folder that can't
// be listed is refused with its kind. A missing base, or a file, has nothing below it.
function members(input: ScanInput, run: Scan, manifest: string, workspace: TomlTable): void {
	const dir = dirOf(manifest);
	const list = (key: string): string[] => {
		const value: Toml | undefined = workspace[key];
		return Array.isArray(value)
			? value.filter((item): item is string => typeof item === "string")
			: [];
	};
	const platform = input.platform ?? process.platform;
	const misread = (value: string): boolean => platform !== "win32" && value.includes("\\");
	// A name the walk doesn't enter, as the host compares names, or that the platform reads so.
	const unwalked = (name: string): boolean =>
		UNWALKED.has(fold(name)) || UNWALKED.has(fold(name, platform));
	const roots = input.allowedRoots.map((root) => root.replace(/\/$/, "").split("/"));
	// Cargo compares an exclude with a member's path exactly, whatever the platform's case, part by
	// part as written: it drops . and empty parts but keeps a .. part, which no member's path holds,
	// so an exclude with one leaves nothing out. An absolute exclude leaves out the folder below the
	// checkout's root that it names only where it spells the root's real path exactly; one that
	// doesn't refuses the manifest, as these checks can't tell what Cargo leaves out by it.
	const separator = platform === "win32" ? /[\\/]/ : "/";
	const parent = (value: string): boolean => value.split(separator).includes("..");
	const rootParts = input.checkout.root.replaceAll("\\", "/").replace(/\/$/, "").split("/");
	// An absolute exclude's part below the root, with / separators; null where it spells the root
	// otherwise.
	const exact = (value: string): string | null => {
		const parts = value.split(separator);
		const same = rootParts.every((part, at) => parts[at] === part);
		return same ? parts.slice(rootParts.length).join("/") : null;
	};
	const excluded = new Set(
		list("exclude").flatMap((value) => {
			if (parent(value)) return [];
			let from = dir;
			let path = value;
			if (absolutePath(value.replaceAll("\\", "/"))) {
				const below = exact(value);
				if (below === null) {
					run.candidates.refuse(manifest, "unsupported");
					return [];
				}
				from = "";
				path = below;
			}
			const rel = resolveFrom(input.checkout, from, path, platform);
			return typeof rel === "string" ? [rel] : [];
		}),
	);
	// Cargo leaves an excluded folder a member where a member, read as a path from the workspace's
	// folder, starts that folder's manifest path: a . member, or one that names a folder above it. It
	// compares the parts as written, as it compares excludes, and an absolute member, which these
	// checks don't read, is taken to start every path.
	const starts = list("members").map((value): readonly string[] | null =>
		absolutePath(value.replaceAll("\\", "/")) || driveRelative(value)
			? null
			: [
					...(dir === "" ? [] : dir.split("/")),
					...value.split(separator).filter((part) => part !== "" && part !== "."),
				],
	);
	const heldByMember = (rel: string): boolean => {
		const manifestPath = [...rel.split("/"), "Cargo.toml"];
		return starts.some(
			(parts) => parts === null || parts.every((part, at) => manifestPath[at] === part),
		);
	};
	const globs = list("members").filter((member) => /[*?[]/.test(member));
	if (globs.length > 0 && list("exclude").some(misread)) {
		run.candidates.refuse(manifest, "unsupported");
	}
	for (const member of globs) {
		const text = member.replaceAll("\\", "/");
		const below = absolutePath(text) ? belowRoot(input.checkout, text, platform) : null;
		const out = below === OUTSIDE || driveRelative(text);
		if (out || resolveFrom(input.checkout, dir, member, platform) === OUTSIDE) {
			run.candidates.refuse(manifest, "outside");
			continue;
		}
		if (misread(member)) run.candidates.refuse(manifest, "unsupported");
		const parts: string[] = [];
		for (const part of [...(below === null ? dir.split("/") : []), ...(below ?? text).split("/")]) {
			if (part === "" || part === ".") continue;
			if (part !== "..") parts.push(part);
			else parts.pop();
		}
		// A class namePattern would build otherwise than Cargo's glob reads it, or not at all.
		if (!parts.every(readableClasses)) {
			run.candidates.refuse(manifest, "unsupported");
			continue;
		}
		const spec: Spec = {
			parts,
			names: parts.map((part) => (part === "**" ? "**" : namePattern(part, true, true))),
			extensions: [],
		};
		const base: string[] = [];
		for (const part of parts) {
			if (/[*?[]/.test(part)) break;
			base.push(part);
		}
		const at = base.join("/");
		if (base.some(unwalked)) {
			run.candidates.refuse(manifest, "unsupported");
			continue;
		}
		if (run.allowed(at)) {
			run.candidates.refuse(manifest, "reserved");
			continue;
		}
		// An allowed root below the base that the glob matches in full or as a prefix.
		const reaches = (root: readonly string[]): boolean =>
			root.length > base.length && specMatches(spec, root, true, true);
		if (roots.some(reaches)) run.candidates.refuse(manifest, "reserved");
		const { kind, entries } = input.walks.below(at);
		if (kind === "missing" || kind === "file" || kind === "hardlink") continue;
		if (kind !== "dir") {
			run.candidates.refuse(at, kind);
			continue;
		}
		for (const { rel, kind: found } of entries) {
			if (run.allowed(rel)) continue;
			const names = rel.split("/");
			if (!specMatches(spec, names, true, true)) continue;
			if (unwalked(baseOf(rel))) run.candidates.refuse(manifest, "unsupported");
			else if (found === "link" || found === "redirect" || found === "unreadable") {
				run.candidates.refuse(rel, found);
			} else if (found === "dir" && specMatches(spec, names, false, true)) {
				if (!excluded.has(rel) || heldByMember(rel)) run.candidates.folder(rel, ["Cargo.toml"]);
			}
		}
	}
}

// --- verify and prefetch ---

// The steps and profiles verify's registry imports: each *.ts in those folders but tests and
// declarations (lib/registry.ts's filter).
function verifyScan(input: ScanInput, run: Scan): void {
	for (const folder of ["tools/verify/steps", "tools/verify/profiles"]) {
		const { kind, entries } = input.walks.entries(folder);
		if (kind === "missing") continue;
		if (kind !== "dir") {
			run.candidates.refuse(folder, kind);
			continue;
		}
		run.folders.add(folder);
		for (const { rel } of entries) {
			const name = baseOf(rel);
			if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts")) {
				run.candidates.file(rel);
			}
		}
	}
}

// The prefetch.ts of each folder in spikes/, which pnpm m0:prefetch runs. It looks through links.
function prefetchScan(input: ScanInput, run: Scan): void {
	const { kind, entries } = input.walks.entries("spikes");
	if (kind === "missing") return;
	if (kind !== "dir") {
		run.candidates.refuse("spikes", kind);
		return;
	}
	run.folders.add("spikes");
	for (const { rel, kind: found } of entries) {
		if (run.allowed(rel)) continue;
		if (found === "dir") run.candidates.file(`${rel}/prefetch.ts`);
		else if (found === "link" || found === "redirect" || found === "unreadable") {
			run.candidates.refuse(rel, found);
		}
	}
}

// --- Biome ---

// The folders Biome never scans, which the walk never enters either.
const UNSCANNED = new Set(["node_modules", ".git"]);

// Biome's scan from the root on pnpm lint and pnpm format, which takes a config from each folder it
// scans: every folder but node_modules, .git and the package folders (scan-vitest walks those), each
// Biome config name in any case outside the root and the folders between (biome-root holds the
// root's, tool-configs those between), and every link, junction, redirect or folder that can't be
// listed on the way, which Biome could follow, but a root entry of a Biome config's name. The same
// walk holds what tools read from the nearest folder of a module a package's test may load from
// there: each tsconfig.json or jsconfig.json, from which Vite's transform takes compiler options,
// and each package.json, through whose exports Vite resolves the module's own package name, each in
// any case, outside the root and the folders between, and for package.json outside each runner
// place (the gate's, a listed runner config's folder) with the folders above it too (tool-configs
// holds those), and every file in a __mocks__ folder, in any case, wherever it lies. Outside those
// same folders it refuses every node_modules entry, from which Node and Vite would resolve a
// package before the install's, and every Babel or browserslist config, which Babel and
// browserslist read from a module's folder up and no check here reads, each of any kind and in any
// case.
function biomeScan(input: ScanInput, run: Scan): void {
	const packages = new Set(input.packages.dirs.map((dir) => fold(dir)));
	const own = new Set(pnpmFolders(input.packages.dirs).map((dir) => fold(dir)));
	const runners =
		input.runners ??
		input.files.filter((file) => RUNNER_CONFIG.test(anyCase(baseOf(file)))).map(dirOf);
	const held = new Set(pnpmFolders([...input.packages.dirs, ...runners]).map((dir) => fold(dir)));
	// A glob child's manifest that packageDirs refused is scan-pnpm's, and what lies in a node_modules
	// folder is an installed package's, or tool-configs refuses the folder itself.
	const refused = new Set(input.packages.refused.map(({ rel }) => fold(rel)));
	const unread = (rel: string): boolean =>
		refused.has(fold(rel)) ||
		dirOf(rel)
			.split("/")
			.some((part) => anyCase(part) === "node_modules");
	const rootConfig = (rel: string): boolean =>
		!rel.includes("/") && BIOME_CONFIGS.has(anyCase(rel));
	run.pickUp("", {
		descend: (rel) => !packages.has(fold(rel)) && !UNSCANNED.has(baseOf(rel)) && !rootConfig(rel),
		picks: (rel) => {
			const name = anyCase(baseOf(rel));
			if (BIOME_CONFIGS.has(name)) return !own.has(fold(dirOf(rel)));
			if (unread(rel)) return false;
			if (mocked(rel)) return true;
			if (TSCONFIGS.has(name)) return !own.has(fold(dirOf(rel)));
			return name === "package.json" && !held.has(fold(dirOf(rel)));
		},
		refuses: (rel) => {
			const name = anyCase(baseOf(rel));
			return (name === "node_modules" || BABEL_CONFIG(name)) && !held.has(fold(dirOf(rel)));
		},
	});
}
