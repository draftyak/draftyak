import { createHash } from "node:crypto";
import { reservedSpellings, reservedWord } from "../../../reserved-tests.ts";
import {
	configDirAnchor,
	DEPENDENCY_FIELDS,
	dependencySpec,
	expandBraces,
	extendsForm,
	fileKind,
	isObject,
	type Json,
	type JsonObject,
	leadingConfigDir,
	ENTRY_FIELDS as MANIFEST_ENTRIES,
	parseJson,
	pinnedReaches,
	pointersOf,
	SCRIPT_PATH,
	SCRIPT_SPLIT,
	type TsconfigFollow,
	type TsconfigLayer,
	tsconfigLayers,
	tsconfigProjects,
	tsSetting,
	type WorkspacePackage,
} from "../reserved-tripwire.ts";
import {
	BUILTIN_ENVIRONMENTS,
	type ClassOrigin,
	cacheOff,
	DOCBLOCK_ENVIRONMENT,
	forwardedNames,
	importClauses,
	importedNames,
	keepsFactory,
	type Literal,
	LOADED_KEYS,
	type ModuleOptions,
	moduleOptions,
	page,
	type RunnerBound,
	type RunnerExport,
	type RunnerRow,
	type RunnerShape,
	type RunnerSpace,
	runnerSettings,
	type ScannedModule,
	scanModule,
	specifierAnchor,
	stylesheet,
	type Unplaced,
	type UnplacedWhy,
} from "./imports.ts";
import { BABEL_CONFIG, BIOME_CONFIGS, ENV_FILE, POSTCSS_CONFIG, TSCONFIGS } from "./listing.ts";
import type { HeldPin } from "./pins.ts";
import {
	isTable,
	parseToml,
	type RustPath,
	readRust,
	type Toml,
	type TomlTable,
	tableAt,
} from "./rust-source.ts";
import { anyCase, type Checkout, fold, inCrate, type Kind } from "./safe-fs.ts";

export type { Toml, TomlTable };
export { parseToml, tableAt };

// The inputs that listed files name: Rust modules and includes, Cargo's paths, relative and
// absolute module specifiers and workspace package names, the package.json a # specifier resolves
// through, and the paths package.json specs, scripts, entry points and imports maps (subpath
// patterns among them), tsconfig fields, Biome configs and HTML attributes give. A named file (a
// candidate) is only kind-checked, never read: one that exists must be a regular, listed file of the
// checkout, in real folders. A missing one is fine, as no tool can read it, except one whose path
// names a reserved word, which is refused either way; for a module path, the files tsc falls back to
// when it is missing count as named too. A path or glob that leaves the checkout (absolute
// elsewhere, climbing above the root on its way, even if it comes back in, or from a drive's own
// working folder) is refused as "outside", whether or not anything is there. Other package names
// and built-ins, which resolve to installed dependencies, aren't followed; a module path through
// node_modules is classed by the package it names there, and no other path below node_modules or
// .git is followed. A dependency spec is read as pnpm reads it: a local one is followed only into
// the workspace package folder of the dependency's own name, and a form these checks don't follow
// is refused. A value that redirects a tool in a form these checks don't follow (a subpath pattern
// of another shape, an exports or imports folder mapping, a tsconfig paths pattern, moduleSuffixes,
// typesVersions, a glob import, a path with a name Windows trims, a Biome config from a package, a
// file: URL specifier, a toolchain path, a .cargo config key but paths and [patch], a Rust or Cargo
// path that Linux and macOS read as another name than Windows does) is refused as "unsupported".

export type RefusedKind = Kind | "unlisted" | "reserved" | "unparsable" | "unsupported" | "outside";

export interface Refusal {
	// Below the repository root, with / separators.
	readonly rel: string;
	readonly kind: RefusedKind;
}

export type ReferenceCheck = "refs-rust" | "refs-cargo" | "refs-modules" | "refs-config";

export interface ReferenceInput {
	readonly checkout: Checkout;
	// Whether a path is listed: in the index, or untracked and not ignored.
	readonly listed: (rel: string) => boolean;
	// Whether a path is in the index.
	readonly tracked: (rel: string) => boolean;
	// The ordinary listed files that are regular files: the only files read here.
	readonly files: readonly string[];
	// A listed file's text, read through the checkout once; null where it can't be read.
	readonly text: (rel: string) => string | null;
	// The allowed reserved roots, each ending in "/": no walk here enters one.
	readonly allowedRoots: readonly string[];
	// Whether a path lies in an allowed root whose files this run reads as ordinary code (pinnedClosure),
	// or is a reserved crate's, in the checks of Rust and Cargo files: a reserved word in one is no
	// refusal there. None unless set.
	readonly inside?: (rel: string) => boolean;
	// The workspace package folders, each with its manifest's name and exports flag: the one list
	// every reference check takes package names from (the gate's workspacePackages).
	readonly packages: readonly WorkspacePackage[];
	// Whether a path is in a folder whose code isn't reviewed yet (the gate's unreviewedFolders): what
	// refs-modules and refs-config can't follow in a file there isn't refused. None, unless the gate
	// says.
	readonly unreviewed?: (rel: string) => boolean;
	// The platform whose reading of a path counts where platforms read one differently: the host's,
	// unless a test asks for another's.
	readonly platform?: NodeJS.Platform;
}

// The workspace package whose folder is `rel`, compared as the platform compares paths; null for a
// folder that holds none.
export function packageAt(input: ReferenceInput, rel: string): WorkspacePackage | null {
	const key = fold(rel, input.platform);
	return input.packages.find((item) => fold(item.dir, input.platform) === key) ?? null;
}

const UNFOLLOWED = new Set(["node_modules", ".git"]);
const WINDOWS_DRIVE = /^[A-Za-z]:\//;
// What marks a value as no path these checks follow: a character Windows allows in no name (Linux
// and macOS allow each of them in any), and a glob's and a computed part's markers.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters mark a value that isn't a path.
const NOT_A_PATH = /[\u0000-\u001f*?"<>|]|\$\{\}|\{[^{}]*,[^{}]*\}/;

// How a reader's tool reads three spellings, which writtenForm takes from it: a backslash (refuse:
// refused on every platform; platform: a separator on Windows and refused elsewhere), a ? or # after
// the first character (cut: a query or fragment, cut off before the checks; refuse: refused, as is a
// ? or # anywhere) and an exact node_modules segment (keep: left for the caller to class; refuse).
export interface Reading {
	readonly backslash: "refuse" | "platform";
	readonly query: "cut" | "refuse";
	readonly nodeModules: "keep" | "refuse";
}

// A value as a path a reader may go on with, with / separators, or why it is refused.
export type WrittenForm =
	| { readonly path: string }
	| { readonly refuse: "outside" | "unsupported" };

// A control character, or a character Windows allows in no name and Linux and macOS allow in any
// (but ?, which a reading takes).
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters mark a value that isn't a path.
const NO_NAME = /[\u0000-\u001f\u007f-\u009f"<>|*]/;
// A computed part (lib/imports.ts's placeholder, or the tripwire's own markers for one), or a brace
// group a shell or a glob expands.
const EXPANDED = /\$\{\}|[\uE000\uE001]|\{[^{}]*,[^{}]*\}/;
// A URL scheme: a letter, then letters, digits, +, . or -, then a colon. One letter is a drive.
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]+:/;
// A blank at either end: the URL parser drops C0 controls and spaces there, other tools keep them,
// and a blank of another kind stays in a URL too.
const BLANK_END = /^\s|\s$/;
// A leading drive's or scheme's own colon.
const LEAD = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const OUT: WrittenForm = { refuse: "outside" };
const UNREAD: WrittenForm = { refuse: "unsupported" };

// The one spelling check every path reader goes through before it follows a value. A value that
// leaves the checkout from wherever it is read (the home folder, or a drive's own working folder) is
// refused as outside; a spelling some platform or tool reads apart from the others, or one no reader
// here follows, as unsupported: an empty value, a blank at either end, a control character or " <
// > | *, a %, a computed part or a brace group, a colon but a leading drive's, a scheme or a
// leading //, a name that ends in a dot or a space, .git in any case, and node_modules in another
// case. Each refusal is a line of its own.
export function writtenForm(
	value: string,
	reading: Reading,
	platform: NodeJS.Platform = process.platform,
): WrittenForm {
	const query = value.slice(1).search(/[?#]/) + 1;
	let text = reading.query === "cut" && query > 0 ? value.slice(0, query) : value;
	const misread = reading.backslash === "refuse" || platform !== "win32";
	if (text.startsWith("~")) return OUT;
	if (DRIVE_RELATIVE.test(text)) return OUT;
	if (text === "") return UNREAD;
	if (BLANK_END.test(text)) return UNREAD;
	if (NO_NAME.test(text)) return UNREAD;
	if (text.includes("%")) return UNREAD;
	if (EXPANDED.test(text)) return UNREAD;
	if (reading.query === "refuse" && /[?#]/.test(text)) return UNREAD;
	if (misread && text.includes("\\")) return UNREAD;
	text = text.replaceAll("\\", "/");
	if (SCHEME.test(text) || text.startsWith("//")) return UNREAD;
	if (text.replace(LEAD, "").includes(":")) return UNREAD;
	const parts = text.split("/");
	const folded = parts.map((part) => anyCase(part, platform));
	if (parts.some((part) => part !== "." && part !== ".." && /[. ]$/.test(part))) return UNREAD;
	if (folded.includes(".git")) return UNREAD;
	if (folded.some((part, at) => part === "node_modules" && parts[at] !== part)) return UNREAD;
	if (reading.nodeModules === "refuse" && parts.includes("node_modules")) return UNREAD;
	return { path: text };
}

// A bare specifier's parse: a Node built-in (node:, then a name of lower-case letters, digits and
// underscores, with any such / parts), or a package name, scoped or not, of at most 214 characters
// and the subpath below it ("" for none), each of its parts plain. null for anything else. Neither
// the name nor its scope takes a ~: Windows reads a name such as LONGNA~1 below node_modules as
// another folder's short name.
export type BareName =
	| { readonly builtin: string }
	| { readonly name: string; readonly subpath: string };

const BUILTIN = /^node:[a-z_][a-z0-9_]*(?:\/[a-z0-9_]+)*$/;
const PACKAGE_NAME = /^(?:@[A-Za-z0-9-][A-Za-z0-9._-]*\/)?[A-Za-z0-9-][A-Za-z0-9._-]*$/;
const SUBPATH_PART = /^[A-Za-z0-9._~@+-]+$/;

// The one package-name grammar the readers share.
export function bareName(value: string): BareName | null {
	if (BUILTIN.test(value)) return { builtin: value };
	const parts = value.split("/");
	const length = value.startsWith("@") ? 2 : 1;
	const name = parts.slice(0, length).join("/");
	if (!PACKAGE_NAME.test(name) || name.length > 214) return null;
	const below = parts.slice(length);
	const plain = (part: string): boolean =>
		SUBPATH_PART.test(part) && part !== "." && part !== ".." && anyCase(part) !== "node_modules";
	return below.every(plain) ? { name, subpath: below.join("/") } : null;
}

// What resolveFrom gives for a value that leaves the checkout.
export const OUTSIDE: unique symbol = Symbol("outside");

// Whether a value, with / separators, is an absolute path: from a drive or from a slash.
export const absolutePath = (text: string): boolean =>
	WINDOWS_DRIVE.test(text) || text.startsWith("/");

// An absolute path's part below the checkout's root ("" for the root itself), or OUTSIDE. The
// root's segments are compared one by one with the value's first ones, each folded as `platform`
// folds a name; the part below is the value's other segments, as written.
export function belowRoot(
	checkout: Checkout,
	value: string,
	platform: NodeJS.Platform = process.platform,
): string | typeof OUTSIDE {
	const root = checkout.root.replaceAll("\\", "/").replace(/\/$/, "").split("/");
	const parts = value.replaceAll("\\", "/").split("/");
	if (parts.length < root.length) return OUTSIDE;
	for (const [at, segment] of root.entries()) {
		if (fold(parts[at] ?? "", platform) !== fold(segment, platform)) return OUTSIDE;
	}
	return parts.slice(root.length).join("/");
}

// A name of dots and spaces alone, which Windows may read as no folder at all.
const BLANK_NAME = /^[. ]+$/;

// Whether a path or glob from folder `from` may leave the checkout: absolute elsewhere, or climbing
// above the root on its way. A ** and a name of dots and spaces may stand for no folder, and a part
// with a brace or an extglob that holds .. for a step up.
function leaves(
	checkout: Checkout,
	from: string,
	text: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	let parts: string[];
	if (absolutePath(text)) {
		const below = belowRoot(checkout, text, platform);
		if (below === OUTSIDE) return true;
		parts = below.split("/");
	} else if (text.includes(":")) return false;
	else parts = [...from.split("/"), ...text.split("/")];
	let depth = 0;
	for (const part of parts) {
		if (part === ".." || (part.includes("..") && /[{}()|!@+]/.test(part))) depth--;
		else if (part !== "" && part !== "**" && !BLANK_NAME.test(part)) depth++;
		if (depth < 0) return true;
	}
	return false;
}

// The path a value names from folder `from` (below the root, "" for the root), with . and ..
// resolved, below the root with / separators; OUTSIDE for a path or glob that leaves the checkout;
// null for any other value that isn't a path, and for one below node_modules or .git. `platform`
// compares the checkout's root with an absolute value (the host's unless a caller asks for another).
export function resolveFrom(
	checkout: Checkout,
	from: string,
	value: string,
	platform: NodeJS.Platform = process.platform,
): string | typeof OUTSIDE | null {
	const text = value.replaceAll("\\", "/");
	if (text === "") return null;
	if (NOT_A_PATH.test(text)) return leaves(checkout, from, text, platform) ? OUTSIDE : null;
	let parts: string[];
	if (absolutePath(text)) {
		const below = belowRoot(checkout, text, platform);
		if (below === OUTSIDE) return OUTSIDE;
		parts = below.split("/");
	} else if (text.includes(":")) return null;
	else parts = [...from.split("/"), ...text.split("/")];
	const resolved: string[] = [];
	// The least depth a platform could give, and whether a name ends in a dot or a space, which
	// Windows trims: such a value isn't followed.
	let depth = 0;
	let trimmed = false;
	for (const part of parts) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			resolved.pop();
			if (--depth < 0) return OUTSIDE;
			continue;
		}
		resolved.push(part);
		if (!BLANK_NAME.test(part)) depth++;
		if (/[. ]$/.test(part)) trimmed = true;
	}
	if (trimmed || resolved.some((part) => UNFOLLOWED.has(fold(part, platform)))) return null;
	return resolved.join("/");
}

// A path from a drive's own working folder (C:x), which may lie anywhere.
const DRIVE_RELATIVE = /^[A-Za-z]:(?![\\/])/;
export const driveRelative = (value: string): boolean =>
	DRIVE_RELATIVE.test(value.replaceAll("\\", "/"));

// Why a value resolveFrom gave null for is still a path a tool would open, for the callers that
// refuse it rather than skip it: "outside" for one from a drive's own working folder, and
// "unsupported" for one with a name ending in a dot or a space, which Windows trims, so that it
// opens another file than the one named. null for any other value: a glob, a URL, a computed part,
// or a path below node_modules or .git.
export function unfollowedPath(
	checkout: Checkout,
	from: string,
	value: string,
): "outside" | "unsupported" | null {
	const text = value.replaceAll("\\", "/");
	if (DRIVE_RELATIVE.test(text)) return "outside";
	if (text === "" || NOT_A_PATH.test(text)) return null;
	let parts: string[];
	if (absolutePath(text)) {
		const below = belowRoot(checkout, text);
		if (below === OUTSIDE) return null;
		parts = below.split("/");
	} else if (text.includes(":")) return null;
	else parts = [...from.split("/"), ...text.split("/")];
	const trimmed = (part: string): boolean => part !== "." && part !== ".." && /[. ]$/.test(part);
	return parts.some(trimmed) ? "unsupported" : null;
}

// How rustc and Cargo read a path value, which they open exactly as written: a backslash as a
// separator on Windows and part of a name elsewhere, no query or fragment (a ? or # is refused),
// and a node_modules part left to resolveFrom, which follows nothing below one.
const RUST_READING: Reading = { backslash: "platform", query: "refuse", nodeModules: "keep" };

// Why rustc or Cargo would open a file these checks don't look at, given what resolveFrom made of
// the value (`rel`): the shared spelling check's reason, or "unsupported" for a value resolveFrom
// gave nothing for (one through node_modules or .git among them), which these checks would neither
// follow nor refuse otherwise. null where rustc and Cargo open the file followed.
export function writtenPath(
	value: string,
	rel: string | null,
	platform: NodeJS.Platform = process.platform,
): "outside" | "unsupported" | null {
	const form = writtenForm(value, RUST_READING, platform);
	if ("refuse" in form) return form.refuse;
	return rel === null ? "unsupported" : null;
}

// Whether an OUT_DIR include's tail stays inside the build output folder Cargo gives a build
// script: it starts with a slash, and no part of it, split at either separator, is empty, . or .., or
// holds a character that is no path's or a colon.
export function outDirTail(value: string): boolean {
	if (!value.startsWith("/")) return false;
	const parts = value.slice(1).split(/[\\/]/);
	const plain = (part: string): boolean =>
		part !== "" && part !== "." && part !== ".." && !NOT_A_PATH.test(part) && !part.includes(":");
	return parts.every(plain);
}

// Whether a path is one a package's own build writes: below the dist folder of a workspace package
// whose package.json has a build script. A regular file there that git ignores counts as missing
// where a listed file names it (Candidates.kindOf), so a checkout has one verdict before and after a
// build: a clean one holds none, and the build makes it from sources held as every listed file is.
// Nothing is one in an allowed root this run reads (ReferenceInput.inside): nobody holds the sources
// of a build there.
export function buildOutput(
	input: Pick<ReferenceInput, "packages" | "text" | "inside">,
): (rel: string) => boolean {
	const builds = (dir: string): boolean => {
		const json = parseJson(input.text(`${dir}/package.json`) ?? "");
		if (!isObject(json)) return false;
		const scripts = json.object.findLast(([key]) => key === "scripts")?.[1];
		return isObject(scripts) && scripts.object.some(([key]) => key === "build");
	};
	// A package.json is read once, and only for a path below that package's dist folder.
	const known = new Map<string, boolean>();
	const folders = input.packages.map(({ dir }) => [dir, fold(`${dir}/dist/`)] as const);
	return (rel) => {
		const dir = folders.find(([, folder]) => fold(rel).startsWith(folder))?.[0];
		if (dir === undefined || input.inside?.(rel) === true) return false;
		if (!known.has(dir)) known.set(dir, builds(dir));
		return known.get(dir) === true;
	};
}

// The candidates one check names, each checked once as the platform compares paths, and what it
// refused, each path once in the spelling it was first refused by.
export class Candidates {
	readonly #checkout: Checkout;
	readonly #listed: (rel: string) => boolean;
	readonly #seen = new Set<string>();
	#unreviewed: ((rel: string) => boolean) | undefined;
	readonly #built: ((rel: string) => boolean) | undefined;
	readonly #inside: ((rel: string) => boolean) | undefined;
	readonly refused: Refusal[] = [];
	// The regular, listed files named in an allowed root this run reads (ReferenceInput.inside).
	readonly reached: string[] = [];

	constructor(
		checkout: Checkout,
		listed: (rel: string) => boolean,
		unreviewed?: (rel: string) => boolean,
		built?: (rel: string) => boolean,
		inside?: (rel: string) => boolean,
	) {
		this.#checkout = checkout;
		this.#listed = listed;
		this.#unreviewed = unreviewed;
		this.#built = built;
		this.#inside = inside;
	}

	// From here on, every folder is held alike.
	holdAll(): void {
		this.#unreviewed = undefined;
	}

	// What is at a path; a regular file that isn't listed in a package's build output (`built`)
	// counts as missing.
	kindOf(rel: string): Kind {
		const kind = this.#checkout.kindOf(rel);
		const made = kind === "file" && !this.#listed(rel) && this.#built?.(rel) === true;
		return made ? "missing" : kind;
	}

	// A file a reference names: fine when missing, or a regular, listed file.
	file(rel: string): void {
		if (!this.#first(`f:${fold(rel)}`) || this.#reserved(rel)) return;
		const kind = this.kindOf(rel);
		if (kind === "missing") return;
		if (kind !== "file" || !this.#listed(rel)) {
			this.refuse(rel, kind === "file" ? "unlisted" : kind);
		} else if (this.#inside?.(rel) === true) this.reached.push(rel);
	}

	// A path tsc writes its output to and reads its build info back from: fine when missing, a
	// regular file, listed or not, or a real folder. One that names a reserved word refuses `owner`,
	// the config that sets it; any other kind there or on the way refuses the path as that kind. At a
	// project's build info path (`buildInfo`), a listed file is refused as unsupported: tsc -b reads it
	// back, and takes a project whose file records no error and no newer input for up to date, so it
	// checks none of its files. Only tsc's own file, which no listing holds, may be there.
	output(rel: string, owner: string, buildInfo = false): void {
		if (this.reserved(rel)) {
			this.refuse(owner, "reserved");
			return;
		}
		if (buildInfo && this.#checkout.kindOf(rel) === "file" && this.#listed(rel)) {
			this.refuse(rel, "unsupported");
		}
		if (!this.#first(`o:${fold(rel)}`)) return;
		const kind = this.#checkout.kindOf(rel);
		if (kind !== "missing" && kind !== "file" && kind !== "dir") this.refuse(rel, kind);
	}

	// A folder a reference names: fine when missing; otherwise a real folder whose manifests, where
	// present, are regular, listed files. A file in its place is checked as one.
	folder(rel: string, manifests: readonly string[]): void {
		if (!this.#first(`d:${fold(rel)}`) || this.#reserved(rel)) return;
		const kind = this.#checkout.kindOf(rel);
		if (kind === "missing") return;
		if (kind === "file" || kind === "hardlink") this.file(rel);
		else if (kind !== "dir") this.refuse(rel, kind);
		else for (const name of manifests) this.file(rel === "" ? name : `${rel}/${name}`);
	}

	#first(key: string): boolean {
		if (this.#seen.has(key)) return false;
		this.#seen.add(key);
		return true;
	}

	// Whether a path names a reserved word, outside the allowed roots this run reads.
	reserved(rel: string): boolean {
		return reservedWord.test(rel) && this.#inside?.(rel) !== true;
	}

	#reserved(rel: string): boolean {
		if (!this.reserved(rel)) return false;
		this.refuse(rel, "reserved");
		return true;
	}

	refuse(rel: string, kind: RefusedKind): void {
		if (kind === "unsupported" && this.#unreviewed?.(rel) === true) return;
		const key = fold(rel);
		if (!this.refused.some((item) => fold(item.rel) === key)) this.refused.push({ rel, kind });
	}
}

const dirOf = (file: string): string => {
	const cut = file.lastIndexOf("/");
	return cut < 0 ? "" : file.slice(0, cut);
};
const baseOf = (file: string): string => file.slice(file.lastIndexOf("/") + 1);
const join = (dir: string, name: string): string => (dir === "" ? name : `${dir}/${name}`);

// What one check names, from the listed files it reads.
export function references(check: ReferenceCheck, input: ReferenceInput): Candidates {
	const lenient = check === "refs-modules" || check === "refs-config";
	const unread = lenient ? input.unreviewed : undefined;
	const built = lenient ? buildOutput(input) : undefined;
	const candidates = new Candidates(input.checkout, input.listed, unread, built, input.inside);
	const read = (kinds: readonly string[], each: (file: string, text: string) => void): void => {
		for (const file of input.files) {
			if (!kinds.includes(fileKind(file) ?? "")) continue;
			const text = input.text(file);
			if (text !== null) each(file, text);
		}
	};
	let crates: ReadonlySet<string> | null = null;
	const rust = (
		input: ReferenceInput,
		candidates: Candidates,
		file: string,
		text: string,
	): void => {
		crates ??= crateFolders(input);
		rustRefs(input, candidates, file, text, crates);
	};
	const follow = {
		"refs-rust": [["rust"], rust],
		"refs-cargo": [["cargo"], cargoRefs],
		"refs-modules": [["module", "config"], moduleRefs],
		"refs-config": [["manifest", "tsconfig", "html", "css"], configRefs],
	} as const;
	const [kinds, refs] = follow[check];
	// refs-config reads each tsconfig with tsc's projects and their layers in view.
	const model = check === "refs-config" ? tsconfigModel(input) : null;
	read(kinds, (file, text) => {
		if (model !== null && fileKind(file) === "tsconfig") {
			tsconfigRefs(input, candidates, file, text, model);
		} else refs(input, candidates, file, text);
	});
	if (check === "refs-modules") configlessPackages(input, candidates);
	candidates.holdAll();
	if (check === "refs-modules") {
		for (const file of input.files) {
			if (SNAPSHOT.test(baseOf(file))) snapshotRefs(input, candidates, file);
			if (GIT_HEAD.test(baseOf(file))) candidates.refuse(file, "unsupported");
		}
	}
	if (model !== null) {
		configDirRefs(input, candidates, model);
		unpairedOutDirs(candidates, model);
		emittedJson(input, candidates, model);
		outputConfigs(input, candidates, model);
		uncheckedChains(candidates, model);
		defaultBuildInfo(candidates, model);
		besideSources(input, candidates, model);
		scriptNamedConfigs(input, candidates, model);
		scriptProjectFiles(input, candidates);
		scriptFolders(input, candidates);
		configAbove(input, candidates);
		const seen = new Set<string>();
		for (const file of input.files) {
			if (BIOME_CONFIGS.has(anyCase(baseOf(file)))) biomeRefs(input, candidates, file, seen);
			// Another stylesheet language or a component format imports files no reader here reads.
			if (UNREAD_STYLES.test(file)) candidates.refuse(file, "unsupported");
		}
		sharedNames(input, candidates);
	}
	return candidates;
}

// --- what pinned files lead to ---

// The files in the allowed roots that pinned files lead to, and what reading them refused.
export interface Closure {
	readonly files: readonly string[];
	readonly refused: readonly Refusal[];
}

// Every file in an allowed root that a pinned file (lib/pins.ts) can lead to, read as ordinary code
// is: by refs-modules, refs-config and rule 6 (pinnedReaches), with no reviewed use and no folder
// left to a later review. It starts at the file the reserved package's exports map gives for what
// the pinned file imports, one TypeScript module alone, since another tool could take another of
// several targets, or a source beside a .js one. It goes on to each file in an allowed root that a
// reader names from there, and to the package.json and tsconfig files on the way up to the package's
// folder. A package.json's own entries, which nothing loads from there, are held but not followed.
// An imports or browser map there is refused, and so is a tsconfig paths target that is no
// declaration file: each gives a module another file than its specifier names. `text` reads in the
// allowed roots too (Checkout.openPinned).
export function pinnedClosure(given: ReferenceInput, pins: readonly HeldPin[]): Closure {
	const { checkout, allowedRoots } = given;
	const rootOf = (rel: string): string => allowedRoots.find((root) => rel.startsWith(root)) ?? "";
	const inside = (rel: string): boolean => rootOf(rel) !== "";
	const input: ReferenceInput = { ...given, inside, unreviewed: () => false };
	const files = new Set<string>();
	const own = new Candidates(checkout, input.listed, undefined, undefined, inside);
	for (const { root, name, specifiers } of pins) {
		for (const specifier of specifiers) {
			const targets = exportTargets(input, root.slice(0, -1), specifier.slice(name.length + 1));
			const [entry = "", ...others] = targets;
			const module = /(?<!\.d)\.tsx?$/.test(entry) && own.kindOf(entry) !== "missing";
			if (module && others.length === 0) own.file(entry);
			else own.refuse(`${root}package.json`, "unsupported");
		}
	}
	const folders = new Set<string>();
	const above = (file: string): void => {
		const root = rootOf(file);
		for (let dir = dirOf(file); `${dir}/`.startsWith(root); dir = dirOf(dir)) {
			if (folders.has(dir)) return;
			folders.add(dir);
			// The package's own folder is the checks' that read each package folder by name.
			const below = `${dir}/` !== root;
			checkout.walk(dir, (rel, kind) => {
				const name = anyCase(baseOf(rel));
				const unread = BABEL_CONFIG(name) || POSTCSS_CONFIG(name) || ENV_FILE(name);
				if (name === "package.json" || TSCONFIGS.has(name)) own.file(rel);
				else if (below && (unread || name === "node_modules")) own.refuse(rel, kind);
				return false;
			});
		}
	};
	const refuse = (items: readonly Refusal[]): void => {
		for (const { rel, kind } of items) own.refuse(rel, kind);
	};
	for (let next = [...own.reached]; next.length > 0; ) {
		for (const file of next) {
			files.add(file);
			above(file);
			const kind = fileKind(file);
			const text = kind === null ? "" : input.text(file);
			if (text === null) own.refuse(file, "unreadable");
			else if (pinnedReaches(file, text, allowedRoots)) own.refuse(file, "reserved");
			if (redirects(kind, text ?? "")) own.refuse(file, "unsupported");
		}
		const config = (file: string): boolean =>
			fileKind(file) === "manifest" || fileKind(file) === "tsconfig";
		const code = next.filter((file) => !config(file));
		const modules = references("refs-modules", { ...input, files: code });
		const pages = references("refs-config", { ...input, files: code });
		const configs = references("refs-config", { ...input, files: [...files].filter(config) });
		for (const { refused } of [modules, pages, configs]) refuse(refused);
		const extended = configs.reached.filter((file) => fileKind(file) === "tsconfig");
		const reached = [...own.reached, ...modules.reached, ...pages.reached, ...extended];
		next = [...new Set(reached)].filter((file) => !files.has(file));
	}
	return { files: [...files], refused: own.refused };
}

// Whether a package.json or tsconfig a pinned file leads to gives a specifier another file.
function redirects(kind: string | null, text: string): boolean {
	const json = kind === "manifest" || kind === "tsconfig" ? parseJson(text) : undefined;
	const values = (value: Json | undefined, wanted: string): readonly Json[] =>
		isObject(value) ? value.object.filter(([key]) => key === wanted).map(([, inner]) => inner) : [];
	if (kind === "manifest") {
		return ["imports", "browser"].some((field) => values(json, field).length > 0);
	}
	const paths = values(json, "compilerOptions").flatMap((options) => values(options, "paths"));
	return paths
		.flatMap((map) => (isObject(map) ? map.object.flatMap(([, targets]) => targets) : []))
		.some((target) => typeof target === "string" && !target.endsWith(".d.ts"));
}

// A git repository's HEAD, in any case. A listed folder that holds one may be a repository of its
// own, and git started there, or pointed at it, would take its config, which may name a command.
const GIT_HEAD = /^head$/i;
const UNREAD_STYLES = /\.(?:scss|sass|less|styl|stylus|pcss|sss|vue|svelte|astro|mdx)$/i;

// A snapshot file, which Vitest runs with new Function before its test file's tests.
const SNAPSHOT = /\.snap$/i;
const SNAPSHOT_HEADER = "// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html\n";

// A listed snapshot file must be in the form Vitest writes, which runs no code: its header line,
// then only exports[`key`] = `value`; entries, each on lines of its own, whose templates hold a
// backtick or a ${ only escaped. Any other text is refused as unsupported, and one these checks
// can't read as unreadable.
function snapshotRefs(input: ReferenceInput, candidates: Candidates, file: string): void {
	const text = input.text(file);
	if (text === null) {
		if (input.listed(file) && candidates.kindOf(file) === "file")
			candidates.refuse(file, "unreadable");
		return;
	}
	if (!writtenSnapshot(text.replaceAll("\r\n", "\n"))) candidates.refuse(file, "unsupported");
}

function writtenSnapshot(text: string): boolean {
	if (!text.startsWith(SNAPSHOT_HEADER)) return false;
	// Where the template that opens at text[at] ends, after its backtick; -1 where an unescaped ${
	// comes first or it doesn't end.
	const template = (at: number): number => {
		for (let k = at; k < text.length; k++) {
			if (text[k] === "\\") k++;
			else if (text[k] === "`") return k + 1;
			else if (text[k] === "$" && text[k + 1] === "{") return -1;
		}
		return -1;
	};
	let at = SNAPSHOT_HEADER.length;
	for (;;) {
		while (text[at] === "\n") at++;
		if (at === text.length) return true;
		if (!text.startsWith("exports[`", at)) return false;
		at = template(at + "exports[`".length);
		if (at < 0 || !text.startsWith("] = `", at)) return false;
		at = template(at + "] = `".length);
		if (at < 0 || !text.startsWith(";", at)) return false;
		at++;
		if (at < text.length && text[at] !== "\n") return false;
	}
}

// --- Rust ---

// The files a non-inline mod declaration can load, per the Rust Reference: a mod-rs file (mod.rs, a
// crate root such as lib.rs, main.rs, build.rs or a test, or a file reached through #[path]) looks in
// its own folder, any other in a folder named for its module, through the inline modules around
// the declaration and their #[path] values. Every file is read both ways, as only a crate's manifest
// says which files are crate roots, and a mod.rs is also the file of a module named mod (mod r#mod;
// or, where the file system ignores case, mod Mod;), which looks in the folder of that name. A path
// from cfg_attr holds only when its predicate does, so the default files are named beside it, and an
// inline module's own name beside its path.
// Whether a value names a file rustc reads as a Rust source: its name ends in .rs, compared in
// lower case on every platform, as the tree rules know Rust. rustc compiles a module's or include!'s
// target and Cargo a target's path whatever their name, so these checks refuse one of another name.
const rustSource = (value: string): boolean =>
	(value.split(/[\\/]/).at(-1) ?? "").toLowerCase().endsWith(".rs");

function rustRefs(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	text: string,
	crates: ReadonlySet<string>,
): void {
	const dir = dirOf(file);
	const name = baseOf(file);
	const stem = name.replace(/\.rs$/i, "");
	const bases = [dir, join(dir, stem)];
	const named = (from: string, value: string): string | null => {
		const rel = resolveFrom(input.checkout, from, value, input.platform);
		if (rel === OUTSIDE) {
			candidates.refuse(file, "outside");
			return null;
		}
		if (rel !== null) candidates.file(rel);
		const why = writtenPath(value, rel, input.platform);
		if (why !== null) candidates.refuse(file, why);
		return rel;
	};
	// Whether these checks read a target: not reserved, outside the allowed roots, there and listed.
	const readable = (rel: string): boolean => {
		const held = input.allowedRoots.some((root) =>
			fold(`${rel}/`, input.platform).startsWith(fold(root, input.platform)),
		);
		const missing = candidates.kindOf(rel) === "missing";
		return !candidates.reserved(rel) && !held && !missing && input.listed(rel);
	};
	// rustc reads the modules and includes of an include!'s target from the including module, not
	// from the target's own folder: a target that declares a file module or includes another refuses
	// this file, and so does a listed one these checks can't read.
	const included = (rel: string): void => {
		if (!readable(rel)) return;
		const target = input.text(rel);
		const code = target === null ? null : readRust(target);
		const files =
			code === null ||
			code.mods.some((decl) => !decl.inline) ||
			code.includes.length > 0 ||
			code.unsupported.length > 0;
		if (files) candidates.refuse(file, "unsupported");
	};
	const reading = readRust(text);
	// A form the reading can't follow refuses the file before anything it names is followed.
	if (reading.unsupported.length > 0) candidates.refuse(file, "unsupported");
	const defaulted = (paths: readonly RustPath[]): boolean =>
		paths.length === 0 || paths.some(({ conditional }) => conditional);
	for (const decl of reading.mods) {
		if (decl.inline) continue;
		const through = (from: readonly string[]): string[] =>
			decl.parents.reduce((folders: string[], parent) => {
				const steps = parent.paths.map(({ value }) => value);
				if (defaulted(parent.paths)) steps.push(parent.name);
				return folders.flatMap((folder) => steps.map((step) => join(folder, step)));
			}, from.slice());
		if (decl.paths.some(({ value }) => !rustSource(value))) candidates.refuse(file, "unsupported");
		// A #[path] outside every inline module is relative to the file's own folder.
		for (const folder of through(decl.parents.length === 0 ? [dir] : bases)) {
			for (const { value } of decl.paths) named(folder, value);
		}
		if (defaulted(decl.paths)) {
			for (const folder of through(bases)) {
				for (const leaf of [`${decl.name}.rs`, `${decl.name}/mod.rs`]) named(folder, leaf);
			}
		}
		// A module named with a reserved word is refused whether or not its file exists.
		if (decl.paths.length > 0 && reservedWord.test(decl.name)) named(dir, `${decl.name}.rs`);
	}
	for (const include of reading.includes) {
		// include! compiles its target as Rust; include_str! and include_bytes! read data.
		const source = include.macro === "include";
		if (source && !rustSource(include.value)) candidates.refuse(file, "unsupported");
		let rel: string | null = null;
		if (include.from === "file") rel = named(dir, include.value);
		else if (include.from === "out-dir") {
			if (!outDirTail(include.value)) candidates.refuse(file, "unsupported");
		} else {
			// CARGO_MANIFEST_DIR is the folder of the crate's manifest: the nearest above the file.
			let crate: string | null = dir;
			while (crate !== null && !crates.has(crate)) crate = crate === "" ? null : dirOf(crate);
			if (crate === null) candidates.refuse(file, "unsupported");
			else rel = named(crate, `.${include.value}`);
		}
		if (source && rel !== null) included(rel);
	}
}

// The folders of the listed Cargo manifests that hold a [package] table: those Cargo sets
// CARGO_MANIFEST_DIR to for a crate's sources.
function crateFolders(input: ReferenceInput): ReadonlySet<string> {
	const folders = new Set<string>();
	for (const file of input.files) {
		if (cargoFile(file, input.platform) !== "manifest") continue;
		const text = input.text(file);
		const toml = text === null ? null : parseToml(text);
		if (tableAt(toml, "package") ?? tableAt(toml, "project")) folders.add(dirOf(file));
	}
	return folders;
}

// --- Cargo ---

// The forms of rustup's toolchain file that name a toolchain and nothing else: the [toolchain]
// table's channel, components, targets and profile, each a plain name or a list of them. Its path
// key runs the tools in that folder, and a channel spelled as a path does the same; rustup would
// follow any other key or form, so those are refused before Cargo runs.
const TOOLCHAIN_FILES = new Set(["rust-toolchain", "rust-toolchain.toml"]);
const TOOLCHAIN_KEYS = new Set(["channel", "components", "targets", "profile"]);
const TOOLCHAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export type CargoFile = "manifest" | "config" | "toolchain";

// What Cargo or rustup reads a file as, going by its name: a manifest (Cargo.toml), a .cargo
// folder's config or config.toml (Cargo reads no other file there: deny.toml is cargo-deny's), or a
// toolchain file. A name that Cargo or rustup would read on any supported platform counts on every
// one, so the case never matters: a checkout on Windows or macOS reads cargo.toml as Cargo.toml.
export function cargoFile(
	file: string,
	platform: NodeJS.Platform = process.platform,
): CargoFile | null {
	const name = anyCase(baseOf(file), platform);
	if (TOOLCHAIN_FILES.has(name)) return "toolchain";
	if (name === "cargo.toml") return "manifest";
	const config = name === "config" || name === "config.toml";
	return config && anyCase(baseOf(dirOf(file)), platform) === ".cargo" ? "config" : null;
}

function toolchainRefs(candidates: Candidates, file: string, text: string): void {
	// trim() drops a byte order mark too.
	const lines = text.trim().split(/\r?\n/);
	// A rust-toolchain file of one line is the toolchain's name, as rustup reads it.
	if (anyCase(baseOf(file)) === "rust-toolchain" && lines.length === 1) {
		if (!TOOLCHAIN_NAME.test(lines[0] ?? "")) candidates.refuse(file, "unsupported");
		return;
	}
	const toml = parseToml(text);
	if (toml === null) {
		candidates.refuse(file, "unparsable");
		return;
	}
	const named = (value: Toml | undefined): boolean =>
		typeof value === "string"
			? TOOLCHAIN_NAME.test(value)
			: Array.isArray(value) &&
				value.every((item) => typeof item === "string" && TOOLCHAIN_NAME.test(item));
	const section = tableAt(toml, "toolchain");
	const plain =
		Object.keys(toml).every((key) => key === "toolchain" && section !== null) &&
		Object.entries(section ?? {}).every(([key, value]) => TOOLCHAIN_KEYS.has(key) && named(value));
	if (!plain) candidates.refuse(file, "unsupported");
}

// The Rust whose manifest format MANIFEST reads: a bump of rust-toolchain.toml reviews the schema.
export const RUST_TOOLCHAIN = "1.95.0";

// A Cargo value's shape.
type CargoShape = (value: Toml) => boolean;
const text: CargoShape = (value) => typeof value === "string";
const flag: CargoShape = (value) => typeof value === "boolean";
const count: CargoShape = (value) => typeof value === "number";
const names: CargoShape = (value) =>
	Array.isArray(value) && value.every((item) => typeof item === "string");
const yes: CargoShape = (value) => value === true;
// { workspace = true }: the value is the workspace's.
const inherited: CargoShape = (value) =>
	isTable(value) && Object.keys(value).length === 1 && value.workspace === true;
const either =
	(...shapes: CargoShape[]): CargoShape =>
	(value) =>
		shapes.some((shape) => shape(value));

// What a Cargo key's value may be: a value passed as inert in its shapes; a path followed as a Rust
// source, a first-hop file, a crate folder or a folder (a list of them with list, where a glob is
// scan-cargo's with globs scan, and refused with globs refuse), or passed in the shapes of `or`; a
// table of the keys a schema lists, or passed in the shapes of `or`; a table of any keys, each in
// one form; or a list of tables. Any other value is refused.
export type CargoForm =
	| { readonly inert: CargoShape }
	| {
			readonly path: "rust" | "file" | "crate" | "folder";
			readonly or?: CargoShape;
			readonly list?: boolean;
			readonly globs?: "scan" | "refuse";
	  }
	| { readonly table: CargoTable; readonly or?: CargoShape }
	| { readonly each: CargoForm }
	| { readonly tables: CargoTable };

// A table's keys, by their exact name, and the form of a key it doesn't list (refused when none). A
// Map, so a name every object has, such as constructor, is no key.
export interface CargoTable {
	readonly name: string;
	readonly keys: ReadonlyMap<string, CargoForm>;
	readonly rest?: CargoForm;
}

const schema = (
	name: string,
	keys: readonly (readonly [string, CargoForm])[],
	rest?: CargoForm,
): CargoTable => ({ name, keys: new Map(keys), ...(rest === undefined ? {} : { rest }) });
const inert = (shape: CargoShape): CargoForm => ({ inert: shape });

// The [package] fields a member may take from [workspace.package] with { workspace = true }.
const INHERITABLE: readonly (readonly [string, CargoShape])[] = [
	["version", text],
	["authors", names],
	["edition", text],
	["rust-version", text],
	["description", text],
	["documentation", text],
	["homepage", text],
	["repository", text],
	["license", text],
	["keywords", names],
	["categories", names],
	["publish", either(flag, names)],
];

// The keys Cargo reads that name no file, each passed in its shapes, and those that name one, each
// followed: the package's build script and workspace, readme and license-file (first hops, read
// only when packaging), target paths, workspace members, excludes and default members, and every
// dependency's path, in each table that holds dependencies.
const PACKAGE = schema("package", [
	["name", inert(text)],
	...INHERITABLE.map(([key, shape]): [string, CargoForm] => [key, inert(either(shape, inherited))]),
	["readme", { path: "file", or: either(flag, inherited) }],
	["license-file", { path: "file", or: inherited }],
	["default-run", inert(text)],
	["autobins", inert(flag)],
	["autoexamples", inert(flag)],
	["autotests", inert(flag)],
	["autobenches", inert(flag)],
	["autolib", inert(flag)],
	["resolver", inert(text)],
	["links", inert(text)],
	["build", { path: "rust", or: flag }],
	["workspace", { path: "crate" }],
]);
const TARGET = schema("target", [
	["name", inert(text)],
	["path", { path: "rust" }],
	["test", inert(flag)],
	["doctest", inert(flag)],
	["bench", inert(flag)],
	["doc", inert(flag)],
	["harness", inert(flag)],
	["proc-macro", inert(flag)],
	["proc_macro", inert(flag)],
	["crate-type", inert(names)],
	["crate_type", inert(names)],
	["edition", inert(text)],
	["required-features", inert(names)],
]);
const DEPENDENCY = schema("dependency", [
	["version", inert(text)],
	["features", inert(names)],
	["optional", inert(flag)],
	["default-features", inert(flag)],
	["default_features", inert(flag)],
	["package", inert(text)],
	["workspace", inert(yes)],
	["path", { path: "crate" }],
]);
// A dependency: a version requirement, which names an installed crate, or a table.
const SPECS: CargoForm = { each: { table: DEPENDENCY, or: text } };
const DEPENDENCY_TABLES = [
	"dependencies",
	"dev-dependencies",
	"dev_dependencies",
	"build-dependencies",
	"build_dependencies",
];
const LINT = schema("lint", [
	["level", inert(text)],
	["priority", inert(count)],
	["check-cfg", inert(names)],
]);
// A tool's lints, each a level or a table of its level, priority and check-cfg.
const TOOL: CargoForm = { each: { table: LINT, or: text } };
const LINTS = schema("lints", [["workspace", inert(yes)]], TOOL);
const PROFILE_SETTINGS: readonly (readonly [string, CargoShape])[] = [
	["opt-level", either(count, text)],
	["debug", either(flag, count, text)],
	["split-debuginfo", text],
	["strip", either(flag, text)],
	["debug-assertions", flag],
	["overflow-checks", flag],
	["lto", either(flag, text)],
	["panic", text],
	["incremental", flag],
	["codegen-units", count],
	["rpath", flag],
];
const settings = PROFILE_SETTINGS.map(([key, shape]): [string, CargoForm] => [key, inert(shape)]);
const OVERRIDE = schema("profile", settings);
const PROFILE = schema("profile", [
	...settings,
	["inherits", inert(text)],
	["package", { each: { table: OVERRIDE } }],
	["build-override", { table: OVERRIDE }],
]);
const WORKSPACE = schema("workspace", [
	["members", { path: "crate", list: true, globs: "scan" }],
	["exclude", { path: "folder", list: true, globs: "refuse" }],
	["default-members", { path: "crate", list: true, globs: "refuse" }],
	["resolver", inert(text)],
	[
		"package",
		{
			table: schema("workspace.package", [
				...INHERITABLE.map(([key, shape]): [string, CargoForm] => [key, inert(shape)]),
				["readme", { path: "file", or: flag }],
				["license-file", { path: "file" }],
			]),
		},
	],
	["dependencies", SPECS],
	["lints", { table: schema("workspace.lints", [], TOOL) }],
]);

// A Cargo manifest, key by key.
export const MANIFEST: CargoTable = schema("", [
	["package", { table: PACKAGE }],
	["project", { table: PACKAGE }],
	["lib", { table: TARGET }],
	["bin", { tables: TARGET }],
	["test", { tables: TARGET }],
	["example", { tables: TARGET }],
	["bench", { tables: TARGET }],
	...DEPENDENCY_TABLES.map((key): [string, CargoForm] => [key, SPECS]),
	[
		"target",
		{
			each: {
				table: schema(
					"platform",
					DEPENDENCY_TABLES.map((key): [string, CargoForm] => [key, SPECS]),
				),
			},
		},
	],
	["features", { each: inert(names) }],
	["workspace", { table: WORKSPACE }],
	["patch", { each: SPECS }],
	["replace", SPECS],
	["profile", { each: { table: PROFILE } }],
	["lints", { table: LINTS }],
]);

// A .cargo config: paths and [patch], at the folder holding .cargo. Any other key ([source]
// replacement, build.rustc and its wrappers, target linkers and runners, [env], rustflags, includes
// and the rest) can point Cargo at sources, programs or settings this check doesn't follow.
export const CONFIG: CargoTable = schema("config", [
	["paths", { path: "crate", list: true }],
	["patch", { each: SPECS }],
]);

// The inert keys a schema lists, as <table>.<key>, with * for a key of any name: what the tests hold
// the schema to.
export function inertKeys(top: CargoTable): string[] {
	const found = new Set<string>();
	const seen = new Set<CargoTable>();
	const table = (current: CargoTable): void => {
		if (seen.has(current)) return;
		seen.add(current);
		const form = (item: CargoForm, key: string): void => {
			if ("inert" in item) found.add(current.name === "" ? key : `${current.name}.${key}`);
			else if ("each" in item) form(item.each, `${key}.*`);
			else if ("table" in item) table(item.table);
			else if ("tables" in item) table(item.tables);
		};
		for (const [key, item] of current.keys) form(item, key);
		if (current.rest !== undefined) form(current.rest, "*");
	};
	table(top);
	return [...found].toSorted();
}

// What the schema walk does with what it meets: follows a path value as a form, or refuses the file.
interface CargoWalk {
	readonly follow: (value: string, use: "rust" | "file" | "crate" | "folder") => void;
	readonly refuse: () => void;
}

const CARGO_GLOB = /[*?[]/;

// A value in its form: each key and shape the schema doesn't list refuses the file.
function cargoForm(value: Toml, form: CargoForm, walk: CargoWalk): void {
	if ("inert" in form) {
		if (!form.inert(value)) walk.refuse();
	} else if ("path" in form) {
		if (form.or?.(value) === true) return;
		const items = form.list === true ? value : [value];
		if (!names(items) || !Array.isArray(items)) walk.refuse();
		else {
			for (const item of items) {
				if (typeof item !== "string") continue;
				const glob = form.globs !== undefined && CARGO_GLOB.test(item);
				if (!glob) walk.follow(item, form.path);
				else if (form.globs === "refuse") walk.refuse();
			}
		}
	} else if ("each" in form) {
		if (!isTable(value)) walk.refuse();
		else for (const item of Object.values(value)) cargoForm(item, form.each, walk);
	} else if ("tables" in form) {
		if (!Array.isArray(value) || !value.every((item) => isTable(item))) walk.refuse();
		else for (const item of value) if (isTable(item)) cargoTable(item, form.tables, walk);
	} else if (isTable(value)) cargoTable(value, form.table, walk);
	else if (form.or?.(value) !== true) walk.refuse();
}

function cargoTable(value: TomlTable, table: CargoTable, walk: CargoWalk): void {
	for (const [key, item] of Object.entries(value)) {
		const form = table.keys.get(key) ?? table.rest;
		if (form === undefined) walk.refuse();
		else cargoForm(item, form, walk);
	}
}

// A Cargo manifest and a .cargo config, read key by key through MANIFEST and CONFIG (TOML read with
// parseToml), and a toolchain file's forms (toolchainRefs). A key or a value's shape a schema doesn't
// list refuses the file, git, registry and other sources among them; a path is named from the
// manifest's folder or the folder holding .cargo.
function cargoRefs(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	text: string,
): void {
	const dir = dirOf(file);
	const kind = cargoFile(file, input.platform);
	if (kind === "toolchain") {
		toolchainRefs(candidates, file, text);
		return;
	}
	if (kind === null) return;
	const toml = parseToml(text);
	if (toml === null) {
		candidates.refuse(file, "unparsable");
		return;
	}
	const at = kind === "config" ? dirOf(dir) : dir;
	// A path below the checkout, or null; one that leaves it, or that writtenPath names, refuses this
	// file.
	const named = (value: string): string | null => {
		const rel = resolveFrom(input.checkout, at, value, input.platform);
		if (rel === OUTSIDE) {
			candidates.refuse(file, "outside");
			return null;
		}
		const why = writtenPath(value, rel, input.platform);
		if (why !== null) candidates.refuse(file, why);
		return rel;
	};
	const walk: CargoWalk = {
		follow: (value, use) => {
			if (use === "rust" && !rustSource(value)) candidates.refuse(file, "unsupported");
			const rel = named(value);
			if (rel === null) return;
			if (use === "crate") candidates.folder(rel, ["Cargo.toml"]);
			else if (use === "folder") candidates.folder(rel, []);
			else candidates.file(rel);
		},
		refuse: () => candidates.refuse(file, "unsupported"),
	};
	cargoTable(toml, kind === "config" ? CONFIG : MANIFEST, walk);
}

// --- module literals ---

const REMAPPED: Readonly<Record<string, readonly string[]>> = {
	".js": [".ts", ".tsx", ".d.ts"],
	".jsx": [".tsx", ".d.ts"],
	".mjs": [".mts", ".d.mts"],
	".cjs": [".cts", ".d.cts"],
};
// The extensions a module path may be given: tsc's, Vite's, and Node's require's, a native addon's
// .node among them.
const EXTENSIONS = [
	...[".ts", ".tsx", ".d.ts", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"],
	".node",
];
const KNOWN = /\.(?:[cm]?[jt]sx?|json|node)$/i;
// The fields through which Node, Vite and tsc load a folder's entry point.
const ENTRY_FIELDS = new Set([
	"main",
	"module",
	"exports",
	"types",
	"typings",
	"browser",
	"jsnext:main",
	"jsnext",
]);

const relativeLiteral = (value: string): boolean =>
	value === "." || value === ".." || value.startsWith("./") || value.startsWith("../");

// The files tsc tries for a module path, in its order (moduleResolution node16, nodenext and
// bundler): for an extension it knows, in the order it strips them, the stem with each extension it
// maps that one to; for any other, the declaration file <stem>.d<ext>.ts; then, outside ESM, the
// path with each of its own extensions added.
const TS_ORDER = [".ts", ".tsx", ".d.ts", ".js", ".jsx"];
const TSX_ORDER = [".tsx", ".ts", ".d.ts", ".jsx", ".js"];
const MTS_ORDER = [".mts", ".d.mts", ".mjs"];
const CTS_ORDER = [".cts", ".d.cts", ".cjs"];
const TSC_EXTENSIONS: readonly (readonly [string, readonly string[]])[] = [
	[".d.ts", TS_ORDER],
	[".d.mts", MTS_ORDER],
	[".d.cts", CTS_ORDER],
	[".mjs", MTS_ORDER],
	[".mts", MTS_ORDER],
	[".cjs", CTS_ORDER],
	[".cts", CTS_ORDER],
	[".ts", TS_ORDER],
	[".js", TS_ORDER],
	[".tsx", TSX_ORDER],
	[".jsx", TSX_ORDER],
	[".json", [".d.json.ts", ".json"]],
];

function tscCandidates(rel: string): string[] {
	const added = TS_ORDER.map((extension) => `${rel}${extension}`);
	const name = rel.slice(rel.lastIndexOf("/") + 1);
	if (!name.includes(".")) return added;
	const known = TSC_EXTENSIONS.find(([extension]) => name.endsWith(extension));
	if (known === undefined) {
		const dot = rel.lastIndexOf(".");
		return [`${rel.slice(0, dot)}.d${rel.slice(dot)}.ts`, ...added];
	}
	const [written, mapped] = known;
	return [...mapped.map((extension) => `${rel.slice(0, -written.length)}${extension}`), ...added];
}

// Every string in a JSON value, keys aside.
function stringsOf(value: Json): string[] {
	if (typeof value === "string") return [value];
	if (Array.isArray(value)) return value.flatMap(stringsOf);
	if (isObject(value)) return value.object.flatMap(([, inner]) => stringsOf(inner));
	return [];
}

// What a module specifier at `rel` can load: the file as written, its .js-to-.ts twins, the file
// with each usual extension when it has none, and tsc's own candidates (tscCandidates), each only
// while those before it are missing: tsc loads the first it finds, so an output file beside a
// present source is none of them. For a folder, Node, Vite and tsc try the files beside it first,
// the path with each usual extension and tsc's candidates, and only then its package.json, the
// entry points that names, and its index files. The checkout's root has its neighbours outside it,
// where no check looks. For a module that loads the path as code by a route (`loads`), an entry
// point of a type no reader here reads on that route refuses the package.json that names it, and a
// file the path reaches by an added extension or as a folder's index that no reader reads there, a
// native addon, which Node's require loads, among them, is refused.
function moduleTarget(
	input: ReferenceInput,
	candidates: Candidates,
	rel: string,
	depth = 0,
	loads: Route | null = null,
): void {
	const folder = candidates.kindOf(rel) === "dir";
	const added = (candidate: string): void => {
		candidates.file(candidate);
		const addon = loads !== null && !runsOn(loads, baseOf(candidate));
		if (addon && candidates.kindOf(candidate) === "file")
			candidates.refuse(candidate, "unsupported");
	};
	if (!folder) candidates.file(rel);
	if (!folder || rel !== "") {
		const extension = /\.[^./]*$/.exec(rel)?.[0].toLowerCase() ?? "";
		for (const twin of REMAPPED[extension] ?? [])
			candidates.file(`${rel.slice(0, -extension.length)}${twin}`);
		if (folder || !KNOWN.test(rel)) {
			for (const extension of EXTENSIONS) added(`${rel}${extension}`);
		}
		// A reserved-named path is refused already, and each of its fallbacks names the same word.
		if (!candidates.reserved(rel)) {
			for (const next of tscCandidates(rel)) {
				candidates.file(next);
				if (candidates.kindOf(next) !== "missing") break;
			}
		}
	}
	if (!folder) return;
	const manifest = rel === "" ? "package.json" : `${rel}/package.json`;
	candidates.file(manifest);
	const text = depth < 2 && input.listed(manifest) ? input.text(manifest) : null;
	const json = text === null ? undefined : parseJson(text);
	for (const [field, value] of isObject(json) ? json.object : []) {
		if (!ENTRY_FIELDS.has(field)) continue;
		for (const entry of stringsOf(value)) {
			const target = resolveFrom(input.checkout, rel, entry);
			if (target === OUTSIDE) candidates.refuse(manifest, "outside");
			else if (target !== null && target !== rel) {
				// A load of the folder runs its entry point as code.
				if (loads !== null && unparsedFile(candidates, target, loads)) {
					candidates.refuse(manifest, "unsupported");
				}
				moduleTarget(input, candidates, target, depth + 1, loads);
			}
		}
	}
	for (const extension of EXTENSIONS)
		added(rel === "" ? `index${extension}` : `${rel}/index${extension}`);
}

// A workspace package a name loads, which pnpm links into its dependents' node_modules: its folder,
// which must be a real folder whose package.json is a regular, listed file, and below a package
// without an exports map the module its subpath names, which Node loads through the link. A package
// with an exports map resolves its subpath through its exports targets, which refs-config follows
// for every manifest; tsc honours them under the node16, nodenext and bundler resolutions the
// tsconfig checks require. Where `file` loads the name as code, the file it loads (the subpath's,
// a folder's entry point or an exports target the subpath takes) of a type no reader here reads
// refuses `file`, or the package.json that names it.
function workspaceTarget(
	input: ReferenceInput,
	candidates: Candidates,
	pkg: WorkspacePackage,
	subpath: string,
	file: string | null = null,
	route: Route = "vite",
): void {
	candidates.folder(pkg.dir, ["package.json"]);
	if (!pkg.exports) {
		const rel = subpath === "" ? pkg.dir : join(pkg.dir, subpath);
		if (file !== null && unparsedFile(candidates, rel, route))
			candidates.refuse(file, "unsupported");
		moduleTarget(input, candidates, rel, 0, file === null ? null : route);
	} else if (file !== null) {
		const targets = exportTargets(input, pkg.dir, subpath);
		if (targets.some((rel) => unparsedFile(candidates, rel, route))) {
			candidates.refuse(file, "unsupported");
		}
	}
}

// The package.json a # specifier in a module of folder `dir` resolves through: the nearest one from
// that folder up, as Node, Vite and tsc find a package's imports map. The one found must be a
// regular, listed file, whose imports map refs-config follows.
function packageScope(candidates: Candidates, dir: string): void {
	for (let at = dir; ; at = dirOf(at)) {
		const manifest = join(at, "package.json");
		if (candidates.kindOf(manifest) !== "missing") {
			candidates.file(manifest);
			return;
		}
		if (at === "") return;
	}
}

// The one absolute string a runner config may hold, exactly as written: the kernel's folder of the
// process's own descriptors, which a config probes to detect a feature. It names nothing a tool
// loads, so it is inert; every other absolute string, below /proc/self/fd/ or beside it included,
// is refused.
const DESCRIPTOR_FOLDER = "/proc/self/fd";

// What refs-modules does with one specifier: follow each path (below the root) as a module, follow
// a workspace package by its name, check the package.json a # specifier resolves through, nothing,
// or refuse the module.
export type SpecifierClass =
	| { readonly follow: readonly string[] }
	| { readonly workspace: WorkspacePackage; readonly subpath: string }
	| { readonly scope: true }
	| { readonly inert: true }
	| { readonly refuse: "outside" | "unsupported" };

// What specifierClass reads of a reference check's input.
export type SpecifierInput = Pick<ReferenceInput, "checkout" | "packages" | "platform">;

const INERT: SpecifierClass = { inert: true };
const SCOPE: SpecifierClass = { scope: true };
const OUT_CLASS: SpecifierClass = { refuse: "outside" };
const UNREAD_CLASS: SpecifierClass = { refuse: "unsupported" };
const NO_GRAMMAR: SpecifierClass = { refuse: "unsupported" };

// How each kind reads a value. Node's ESM loader, Vite and the URL parser cut a query or fragment;
// require, createRequire, the resolve calls and tsc's directives and declarations read the name as
// written. A backslash is refused for every kind, as Windows reads it as a separator and Linux and
// macOS as part of a name; an exact node_modules segment is classed by the package it names.
const URL_READING: Reading = { backslash: "refuse", query: "cut", nodeModules: "keep" };
const NAME_READING: Reading = { backslash: "refuse", query: "refuse", nodeModules: "keep" };
const READINGS: ReadonlyMap<string, Reading> = new Map([
	["static", URL_READING],
	["bare", URL_READING],
	["dynamic", URL_READING],
	["type", URL_READING],
	["jsdoc", URL_READING],
	["url", URL_READING],
	["mock", URL_READING],
	["require", NAME_READING],
	["create-require", NAME_READING],
	["resolve", NAME_READING],
	["reference-path", NAME_READING],
	["declare", NAME_READING],
]);

// The kinds tsc resolves as module names. tsc reads a query or fragment as part of the file's name.
const TSC_KINDS = new Set(["static", "bare", "type", "dynamic", "jsdoc"]);
// A # specifier Node takes: # and a name, then any / names, none of them . or ..; Node refuses #,
// #/ and dot segments itself.
const HASH_SPECIFIER =
	/^#(?!\.\.?(?:\/|$))[A-Za-z0-9_@~.+-]+(?:\/(?!\.\.?(?:\/|$))[A-Za-z0-9._~@+-]+)*$/;
// An ambient wildcard declaration's name, which declares modules and names no file.
const WILDCARD = /^[^\\%]*\*[^\\%]*$/;
// lib/imports.ts's placeholder for a template's substitution.
// biome-ignore lint/suspicious/noTemplateCurlyInString: the placeholder itself.
const COMPUTED_PART = "${}";
// A WebAssembly module imports modules of its own, which no reader here reads.
const WASM = /\.wasm$/i;

// A bare name's class: a workspace package's name, compared without case, is followed; a built-in
// and any other package name resolve only through node_modules, where pnpm links only workspace
// packages under their own names besides installed dependencies, so they are inert.
function bareClass(input: SpecifierInput, bare: BareName): SpecifierClass {
	if (!("name" in bare)) return INERT;
	const key = anyCase(bare.name, input.platform);
	const pkg = input.packages.find(
		({ name }) => name !== null && anyCase(name, input.platform) === key,
	);
	if (pkg === undefined) return INERT;
	return { workspace: pkg, subpath: bare.subpath };
}

// How refs-modules classes a module's specifier of kind `kind` in `file`: a workspace package's name
// is followed to its folder, and a built-in or any other package name is inert; a # specifier Node
// takes is checked through its package scope; a relative path, a url value without a scheme or a
// leading / and a triple-slash path are followed from the module's folder, and an absolute path
// below the root from there; a path through an exact node_modules segment is the package it names
// there. Every spelling writtenForm refuses is refused, and so is every value or kind no rule here
// takes. A computed value, which holds a template's substitution, is computedClass's.
export function specifierClass(
	input: SpecifierInput,
	kind: string,
	value: string,
	file: string,
	computed = false,
): SpecifierClass {
	const platform = input.platform ?? process.platform;
	const dir = dirOf(file);
	// A thread started from a path string: where it resolves (the process's working folder, or a
	// page) isn't known here.
	if (kind === "worker") return UNREAD_CLASS;
	if (kind === "reference-types") {
		const types = bareName(value);
		return types === null ? UNREAD_CLASS : bareClass(input, types);
	}
	if (kind === "declare" && WILDCARD.test(value)) return INERT;
	const reading = READINGS.get(kind);
	if (reading !== undefined) {
		if (computed) return computedClass(input, kind, value, dir);
		const named = kind !== "url" && kind !== "reference-path";
		const bare = named ? bareName(value) : null;
		if (bare !== null) return bareClass(input, bare);
		if (named && value.startsWith("#")) {
			if (!HASH_SPECIFIER.test(value)) return UNREAD_CLASS;
			return SCOPE;
		}
		const form = writtenForm(value, reading, platform);
		if ("refuse" in form) return form;
		if (WASM.test(form.path)) return UNREAD_CLASS;
		const cut = reading.query === "cut" ? value.slice(1).search(/[?#]/) + 1 : 0;
		// The cut query or fragment, which tsc reads as part of the name.
		const literal = cut > 0 && TSC_KINDS.has(kind) ? value.slice(cut) : null;
		if (specifierAnchor(kind, form.path) !== null) {
			return pathClass(input, dir, form.path, literal);
		}
		if (absolutePath(form.path)) return pathClass(input, "", form.path, literal);
	}
	return NO_GRAMMAR;
}

// A value that holds a template's substitution, which stands for any text: where its fixed parts
// already lead out of the checkout (from the home folder or a drive's own working folder, above the
// root on the way, or an absolute path elsewhere) the module is refused as outside, a backslash read
// as a separator. Anything else is the call's own, which the scanner reports as unplaced.
function computedClass(
	input: SpecifierInput,
	kind: string,
	value: string,
	dir: string,
): SpecifierClass {
	const text = value.replaceAll("\\", "/");
	if (text.startsWith("~") || DRIVE_RELATIVE.test(text)) return OUT_CLASS;
	const anchored = specifierAnchor(kind, text) !== null && !text.startsWith(COMPUTED_PART);
	if (!anchored && !absolutePath(text)) return INERT;
	return leaves(input.checkout, dir, text, input.platform) ? OUT_CLASS : INERT;
}

// The pointers a module's computed literals give (computedClass's), each as kind and value: a
// literal's value, or its form without a query, that holds the substitution. A plain literal of the
// same kind and value is read as written.
function computedPointers(literals: readonly Literal[]): ReadonlySet<string> {
	const computed = new Set<string>();
	const plain = new Set<string>();
	for (const literal of literals) {
		for (const value of [literal.value, withoutQuery(literal.value)]) {
			const key = pointerKey(literal.kind, value);
			if (literal.computed === true && value.includes(COMPUTED_PART)) computed.add(key);
			else plain.add(key);
		}
	}
	for (const key of plain) computed.delete(key);
	return computed;
}

const pointerKey = (kind: string, value: string): string => `${kind}\u0000${value}`;
const withoutQuery = (value: string): string => value.replace(/[?#].*$/s, "");

// A path `path` names from folder `from`: through an exact node_modules segment, the package named
// after the last one, once the part before it stays inside the checkout; otherwise the path, and
// with `literal` (a cut query or fragment) the name as written too, where the platform allows it.
// A literal part that holds a separator, or that follows no name, makes a path no reader follows.
function pathClass(
	input: SpecifierInput,
	from: string,
	path: string,
	literal: string | null,
): SpecifierClass {
	const platform = input.platform ?? process.platform;
	const parts = path.split("/");
	const last = parts.lastIndexOf("node_modules");
	if (last >= 0) {
		if (leaves(input.checkout, from, parts.slice(0, last).join("/"), platform)) return OUT_CLASS;
		const linked = bareName(parts.slice(last + 1).join("/"));
		return linked === null ? UNREAD_CLASS : bareClass(input, linked);
	}
	const rel = resolveFrom(input.checkout, from, path, platform);
	if (rel === OUTSIDE) return OUT_CLASS;
	if (rel === null) return UNREAD_CLASS;
	if (literal === null) return { follow: [rel] };
	const name = parts.at(-1) ?? "";
	if (/[\\/]/.test(literal) || name === "" || name === "." || name === "..") return UNREAD_CLASS;
	// Windows allows no ? in a name, so no file there has that name.
	if (platform === "win32" && literal.includes("?")) return { follow: [rel] };
	return { follow: [rel, `${rel}${literal}`] };
}

// A module's specifiers that load, resolve or reference a module (lib/imports.ts's kinds but glob
// and other), each classed by specifierClass. A Vitest or Vite config is a module first, and every
// other string of it but DESCRIPTOR_FOLDER is a path it may name: its relative ones as modules, the
// rest as files; its settings are configKeys'. One that leaves the checkout refuses the file that
// names it. An import.meta.glob pattern, which Vite matches against the folders it names, is
// refused: as "outside" when it leaves the checkout from the module's folder, and otherwise as
// "unsupported". A module or config whose text ends inside a template or a block comment was read
// only in part: it is refused as "unparsable". A loading call or directive the scanner can't place
// in a form refusedShape names refuses the file. A thread started on a URL made from a literal is
// followed, and its eval code read as part of the module.
function moduleRefs(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	text: string,
): void {
	const own = { ...moduleOptions(file), esm: esModule(input, file, text) };
	const options = { ...own, ...runnerShapes(input, file, text, own) };
	const first = scanModule(text, options);
	const runners = runnersOf(input, file, text, own, first.literals);
	if (runners === null) candidates.refuse(file, "unsupported");
	const read =
		runners === null || runners.size === 0 ? first : scanModule(text, { ...options, runners });
	const scanned = unreviewed(file, originsHeld(input, file, read));
	const pointers = pointersOf(file, text, scanned);
	if (pointers === "unparsable") {
		candidates.refuse(file, "unparsable");
		return;
	}
	if (pointers === null) return;
	const computed = computedPointers(scanned.literals);
	// A computed value whose fixed parts already leave the checkout names the module as outside,
	// before its call refuses it as unsupported.
	for (const { value, field } of pointers) {
		const kind = field.slice("module:".length);
		if (!computed.has(pointerKey(kind, value))) continue;
		const found = specifierClass(input, kind, value, file, true);
		if ("refuse" in found && found.refuse === "outside") candidates.refuse(file, "outside");
	}
	if (scanned.unplaced.some(refusedShape)) candidates.refuse(file, "unsupported");
	const scope = { checked: false };
	// The url values a loading call or a thread start loads: import(new URL(…).href), new Worker(…)
	// and a child's script, each as its pointer holds it, query and all.
	const loadedUrls = new Set(
		scanned.literals.flatMap(({ kind, value, via }) =>
			kind === "url" && via !== undefined && RUN_KINDS.has(via) ? [value] : [],
		),
	);
	for (const { value, anchor, field } of pointers) {
		const kind = field.slice("module:".length);
		if (field === "config") configString(input, candidates, file, anchor, value);
		else {
			const part = computed.has(pointerKey(kind, value));
			const loaded = kind === "url" && loadedUrls.has(value) ? "node" : null;
			followSpecifier(input, candidates, file, kind, value, scope, part, loaded);
		}
	}
	if (fileKind(file) === "config") configKeys(input, candidates, file, text, scanned);
	docblockEnvironments(input, candidates, file, text);
	for (const [, whole = "", short = ""] of text.matchAll(JSX_IMPORT_SOURCE)) {
		for (const source of new Set([short, whole])) {
			for (const runtime of JSX_RUNTIMES) {
				followSpecifier(input, candidates, file, "static", `${source}/${runtime}`, scope, false);
			}
		}
	}
}

// A JSX import source pragma (jsxImportSource after an @), read anywhere in a module's text: Vite's
// JSX transform then makes the module import the source's jsx-runtime or jsx-dev-runtime, each
// read here as a static import. The transform ends the source only at an ASCII blank, so it is
// read up to one as well as up to any blank.
const JSX_IMPORT_SOURCE = /@jsxImportSource\s+(?=([^ \t\n\v\f\r]+))(\S+)/g;
const JSX_RUNTIMES = ["jsx-runtime", "jsx-dev-runtime"];

// The test environment a test file names for Vitest, which matches the words anywhere in the
// file's text, a string's among them: a name it has built in loads nothing of the checkout; any
// other loads the module <root>/<name> (an installed vitest-environment-<name> aside), which the
// module reader refuses unless the reviewed table names it, and which is followed here as a module
// from the folder Vitest runs in when nothing else starts it (testRoot), or the file is refused.
function docblockEnvironments(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	text: string,
): void {
	for (const [, name = ""] of text.matchAll(DOCBLOCK_ENVIRONMENT)) {
		if (BUILTIN_ENVIRONMENTS.has(name)) continue;
		moduleTarget(input, candidates, join(testRoot(input, file), name));
	}
}

// The folder Vitest runs a test file's package in: the nearest folder above it holding a runner
// config, or else its package's folder, or else the checkout's root.
function testRoot(input: ReferenceInput, file: string): string {
	const packaged = (dir: string): boolean => input.packages.some((pkg) => pkg.dir === dir);
	let found: string | null = null;
	for (let dir = dirOf(file); ; dir = dirOf(dir)) {
		const runner = RUNNER_CONFIG_NAMES.some((name) => input.listed(join(dir, name)));
		if (runner) return dir;
		if (found === null && packaged(dir)) found = dir;
		if (dir === "") return found ?? "";
	}
}

// The runner config names Vitest looks for where it starts, in its order.
const RUNNER_CONFIG_NAMES = ["vitest", "vite"].flatMap((tool) =>
	["ts", "mts", "cts", "js", "mjs", "cjs"].map((extension) => `${tool}.config.${extension}`),
);

// An import or export statement, which makes Node load a file of no package type as an ES module.
const MODULE_SYNTAX = /^\s*(?:import|export)\b/m;

// Whether Node loads a module as an ES module, where __filename and require are globals: .mjs and
// .mts always, .cjs and .cts never, and any other by the type of the nearest package.json, read
// only as listed (one it can't read counts as module), or where none says, as Node's syntax
// detection does, by an import or export statement.
function esModule(input: ReferenceInput, file: string, text: string): boolean {
	if (/\.m[jt]s$/i.test(file)) return true;
	if (/\.c[jt]s$/i.test(file)) return false;
	for (let dir = dirOf(file); ; dir = dirOf(dir)) {
		const manifest = join(dir, "package.json");
		if (input.checkout.kindOf(manifest) !== "missing") {
			const json = parseJson(input.text(manifest) ?? "");
			if (!isObject(json)) return true;
			const type = json.object.findLast(([key]) => key === "type")?.[1];
			if (type === "module" || type === "commonjs") return type === "module";
			break;
		}
		if (dir === "") break;
	}
	return MODULE_SYNTAX.test(text);
}

const FILE_URL = /^file:/i;

// A runner config's string that no loading form takes, from `anchor`: free text, or a path the
// config names, a relative one followed as a module and any other as a file. One that leaves the
// checkout refuses the config, and so does a file: URL, which no reader here follows. Where Vitest
// loads the string as a module (`loads`), a file of a type no reader here reads refuses the
// config, and so does such an entry point of a folder.
function configString(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	anchor: string | null,
	value: string,
	loads = false,
): void {
	if (anchor === null || value === DESCRIPTOR_FOLDER) return;
	if (FILE_URL.test(value)) {
		candidates.refuse(file, "unsupported");
		return;
	}
	const rel = resolveFrom(input.checkout, anchor, value);
	if (rel === OUTSIDE) candidates.refuse(file, "outside");
	else if (rel === null) return;
	else if (relativeLiteral(value)) {
		const runs = loads && unparsedFile(candidates, rel, "vite");
		if (runs) candidates.refuse(file, "unsupported");
		moduleTarget(input, candidates, rel, 0, loads ? "vite" : null);
	} else if (candidates.kindOf(rel) !== "dir") candidates.file(rel);
}

// Settings that redirect or add imports these checks don't follow, as tsconfig paths would, or move
// the snapshot file Vitest runs; and those that move where a config's own paths resolve, which a
// module it imports may set to other ends (a report's root).
const REDIRECTING_KEYS = new Set([
	"alias",
	"moduleDirectories",
	"extensions",
	"mainFields",
	"jsxInject",
	"define",
	"resolveSnapshotPath",
]);
const ROOT_KEYS = new Set(["root", "dir"]);
// The module keys whose values Vitest walks as globs.
const GLOB_KEYS = new Set(["include", "includeSource", "projects", "workspace"]);
const GLOB = /[*?[\]{}!]/;

// The registry packages a runner config and the local modules it loads may import, besides Node's
// built-ins and the workspace's own packages: Vite, Vitest's config and node entries, and the Vite
// plugins the repository reviewed. A package that isn't here may read or write files no check
// here follows, so it is refused until it is reviewed.
const CONFIG_IMPORTS = new Set([
	...["vite", "vitest/config", "vitest/node", "@vitejs/plugin-react", "@rolldown/plugin-babel"],
	"vite-plugin-singlefile",
]);
// The shared Vitest factory, whose test settings turn Vitest's file module cache off.
const FACTORY = "vitest.shared.ts";
// The specifiers whose mergeConfig deep-merges the configs it is given.
const MERGERS = new Set(["vitest/config", "vite"]);

// Whether what a module exports as `name` keeps the shared factory's config whole (keepsFactory):
// each factory the factory's vitestConfig, as a function that turns the cache off (cacheOff), or
// another export of the factory or of a listed module that keeps its config in turn; and
// mergeConfig as vitest/config or vite export it.
function factoryKept(
	input: ReferenceInput,
	file: string,
	text: string,
	name: string,
	depth: number,
): boolean {
	if (depth > 3) return false;
	const imports = new Map(importedNames(text).map((entry) => [entry.local, entry]));
	const factory = (local: string): boolean => {
		if (file === FACTORY && local === "vitestConfig") return cacheOff(text, local);
		const entry = imports.get(local);
		if (entry === undefined) return false;
		const literal: Literal = { value: entry.specifier, kind: "static" };
		const [target] = configModules(input, file, [literal]);
		const targetText = target === undefined ? null : input.text(target);
		if (target === undefined || targetText === null) return false;
		if (target === FACTORY && entry.imported === "vitestConfig") {
			return cacheOff(targetText, entry.imported);
		}
		return factoryKept(input, target, targetText, entry.imported, depth + 1);
	};
	const merger = (local: string): boolean => {
		const entry = imports.get(local);
		return entry?.imported === "mergeConfig" && MERGERS.has(entry.specifier);
	};
	return keepsFactory(text, name, factory, merger);
}

// The test files Vitest's default include takes where no config names others.
const DEFAULT_TESTS = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

// A workspace package whose folder holds a file Vitest's default include takes but no runner config
// of its own by a name Vitest looks for, in that name's own case, whatever its scripts start: Vitest
// run there runs with its defaults, its file module cache on among them. The manifest is refused. A
// reserved package's folder is the reserved suites' own.
function configlessPackages(input: ReferenceInput, candidates: Candidates): void {
	const dirs = input.packages.map(({ dir }) => dir);
	const files = new Set(input.files);
	for (const dir of dirs) {
		if (dir === "" || reservedWord.test(dir)) continue;
		if (RUNNER_CONFIG_NAMES.some((name) => files.has(join(dir, name)))) continue;
		const manifest = join(dir, "package.json");
		const inner = dirs.filter((other) => other !== dir && other.startsWith(`${dir}/`));
		const tests = input.files.some(
			(file) =>
				file.startsWith(`${dir}/`) &&
				DEFAULT_TESTS.test(file) &&
				!file.split("/").includes("node_modules") &&
				!inner.some((other) => file.startsWith(`${other}/`)),
		);
		if (tests) candidates.refuse(manifest, "unsupported");
	}
}

// The kinds that load a module, or name one a runner config's local module may load.
const IMPORT_KINDS = new Set(["static", "bare", "dynamic", "require", "create-require", "mock"]);

// A runner config's settings (lib/imports.ts's runnerSettings), in its own text and in each local
// module it imports at any depth (configClosure), which Vitest and Vite load with it and whose
// objects may make up the config Vitest reads: a redirecting key refuses the config, and so do root
// and dir in its own text, dir in a module it imports and root where that module hands its object
// on, and an item refusedShape refuses (a module key's value, a redirecting name, a call that sets
// keys unseen, a folder key's computed value, dir); each module key's string is followed from the
// config's folder (moduleValue), and each folder key's value held to it (folderValue). A text the
// settings' reader leaves open refuses the config. The config and every one of those modules may
// import only what CONFIG_IMPORTS, the built-ins and the workspace's packages hold.
function configKeys(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	text: string,
	scanned: ScannedModule,
): void {
	const own = unreviewed(file, runnerSettings(text));
	const loaded = configClosure(input, file, scanned.literals);
	// Vitest and Vite find a runner config by its exact name where the file system tells case apart,
	// so one named in another case or spelling is no config there, and Vitest runs with its defaults.
	if (!/^[a-z0-9.]+$/.test(baseOf(file))) candidates.refuse(file, "unsupported");
	// Vitest serves a module's cached transform in place of the module unless its file module cache is
	// off, as the shared factory sets it: a runner config in a workspace package's folder, where a
	// route starts Vitest, exports the factory's config kept whole (factoryKept), or it leaves
	// Vitest's default on; and the factory turns the cache off in every config it returns.
	const started = input.packages.some(({ dir }) => dir === dirOf(file));
	if (started && !factoryKept(input, file, text, "default", 0)) {
		candidates.refuse(file, "unsupported");
	}
	// A .cjs one is refused whatever it exports: Node reads it as CommonJS, so one in import syntax
	// keeps the factory only as Vite bundles it.
	if (started && file.endsWith(".cjs")) candidates.refuse(file, "unsupported");
	const shared = started && loaded.includes(FACTORY) ? input.text(FACTORY) : null;
	if (shared !== null && !cacheOff(shared, "vitestConfig"))
		candidates.refuse(FACTORY, "unsupported");
	const helpers = loaded.slice(1);
	const helperSettings = helpers.flatMap((helper) => {
		const helperText = input.text(helper);
		return helperText === null ? [] : [unreviewed(helper, runnerSettings(helperText))];
	});
	const values = [own, ...helperSettings].flatMap((settings) => settings.values);
	const folders = [own, ...helperSettings].flatMap((settings) => settings.folders);
	// A computed value whose fixed parts already leave the checkout names the config as outside,
	// before an item refusedShape refuses makes it unsupported.
	if (
		values.some(({ value, computed }) => computed === true && computedLeaves(input, file, value))
	) {
		candidates.refuse(file, "outside");
	}
	const keyed = own.keys.some((key) => REDIRECTING_KEYS.has(key) || ROOT_KEYS.has(key));
	if (keyed || own.unplaced.some(refusedShape)) candidates.refuse(file, "unsupported");
	if (own.open) candidates.refuse(file, "unparsable");
	for (const settings of helperSettings) {
		if (settings.open) candidates.refuse(file, "unparsable");
		const redirects = settings.keys.some((key) => REDIRECTING_KEYS.has(key));
		if (redirects || settings.unplaced.some(refusedShape)) candidates.refuse(file, "unsupported");
		if (settings.handed.includes("root")) {
			candidates.refuse(file, "unsupported");
		}
	}
	for (const [at, module] of loaded.entries()) {
		const moduleText = at === 0 ? text : input.text(module);
		if (moduleText === null) continue;
		const read = at === 0 ? scanned : scanModule(moduleText, moduleOptions(module));
		if (!configImports(input, read.literals)) candidates.refuse(file, "unsupported");
		if (unreadWorkspace(input, read.literals)) candidates.refuse(file, "unsupported");
		// A module the config imports holds strings that may end up in the merged config Vitest reads,
		// under any key (a type checker, a reporter, an environment's variables): each relative one or
		// plain name is followed from the config's folder as the config's own strings are. An absolute
		// one names a place outside the checkout, as a helper's separators, globs and tool folders do.
		// reserved-tests.ts's strings are its reserved words and their globs, which the configs take
		// only as constants and predicates, as the reviewed table's reason for it pins.
		if (at === 0 || module === "reserved-tests.ts") continue;
		for (const { value, kind } of read.literals) {
			if (kind !== "other") continue;
			for (const each of new Set([value, withoutQuery(value)])) {
				const text = each.replaceAll("\\", "/");
				if (absolutePath(text) || driveRelative(text)) continue;
				configString(input, candidates, file, dirOf(file), each);
			}
		}
	}
	for (const { key, value, computed } of values) {
		moduleValue(input, candidates, file, key, value, computed === true);
	}
	for (const { key, value } of folders) folderValue(input, candidates, file, key, value, folders);
}

// Whether a runner config or a module it loads imports a workspace package by a name that doesn't
// lead to one local module the key rules read: one whose exports map gives the subpath anything but
// one ./ string (conditions or a fallback array, which pick among targets), and one without exports
// named alone, whose entry its manifest's fields pick.
function unreadWorkspace(input: ConfigInput, literals: readonly Literal[]): boolean {
	return literals.some(({ kind, value, computed }) => {
		if (!IMPORT_KINDS.has(kind) || computed === true) return false;
		const bare = bareName(value);
		if (bare === null || !("name" in bare)) return false;
		const found = bareClass(input, bare);
		if (!("workspace" in found)) return false;
		const { dir, exports } = found.workspace;
		if (!exports) return found.subpath === "";
		return !soleTarget(input, dir, found.subpath);
	});
}

// Whether a package's exports map gives a subpath ("" for the package itself) one ./ string: the
// map itself, or the value of the one key that names the subpath, or else of the one pattern that
// matches it.
function soleTarget(input: ConfigInput, dir: string, subpath: string): boolean {
	const text = input.text(join(dir, "package.json"));
	const json = text === null ? undefined : parseJson(text);
	const exports = isObject(json)
		? json.object.findLast(([field]) => field === "exports")?.[1]
		: undefined;
	const wanted = subpath === "" ? "." : `./${subpath}`;
	const plain = (target: Json | undefined): boolean =>
		typeof target === "string" && target.startsWith("./");
	if (typeof exports === "string") return wanted === "." && plain(exports);
	if (!isObject(exports) || !exports.object.every(([key]) => key.startsWith("."))) return false;
	const exact = exports.object.filter(([key]) => key === wanted);
	const patterns = exports.object.filter(([key]) => {
		const star = key.indexOf("*");
		if (star < 0 || star !== key.lastIndexOf("*")) return false;
		const [head, tail] = [key.slice(0, star), key.slice(star + 1)];
		return (
			wanted.length >= head.length + tail.length && wanted.startsWith(head) && wanted.endsWith(tail)
		);
	});
	const matched = exact.length > 0 ? exact : patterns;
	return matched.length === 1 && plain(matched[0]?.[1]);
}

// Whether a runner config's local module imports only built-ins, the workspace's packages and
// CONFIG_IMPORTS's packages; a type-only import loads nothing.
function configImports(input: ConfigInput, literals: readonly Literal[]): boolean {
	return literals.every(({ kind, value, computed }) => {
		if (!IMPORT_KINDS.has(kind) || computed === true) return true;
		const bare = bareName(value);
		if (bare === null) return true;
		if ("builtin" in bare) return true;
		if (CONFIG_IMPORTS.has(value)) return true;
		return "workspace" in bareClass(input, bare);
	});
}

// Vite's default output folder, which emptyOutDir may empty.
const DEFAULT_OUT = "dist";
// A short name Windows gives a long one, such as NODE_M~1.
const SHORT_NAME = /~\d/;

// A runner config's folder key, held to the config's folder (the package's): outDir a folder below
// it, emptied (emptyOutDir true, or unset) only when it is Vite's default dist; publicDir false or a
// folder below or at it; css.postcss a folder below or at it; envDir false or a folder below or at
// it that holds a tracked file (listedFolder), whose .env files, which Vite reads, are refused. A
// value that leaves the folder is refused as outside when it leaves the checkout, and as
// unsupported otherwise, as is one through node_modules or .git in any case or by a short name.
function folderValue(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	key: string,
	value: string | boolean,
	folders: readonly { readonly key: string; readonly value: string | boolean }[],
): void {
	const dir = dirOf(file);
	if (typeof value === "boolean") {
		const allowed =
			key === "emptyOutDir" || (value === false && key !== "outDir" && key !== "postcss");
		if (!allowed) candidates.refuse(file, "unsupported");
		return;
	}
	if (key === "emptyOutDir") {
		candidates.refuse(file, "unsupported");
		return;
	}
	// A folder through node_modules or .git, in any case or by a short name Windows gives a folder
	// (NODE_M~1), which no walk here enters.
	const parts = value.replaceAll("\\", "/").split("/");
	const unwalked = parts.some((part) => UNFOLLOWED.has(anyCase(part, input.platform)));
	if (unwalked || parts.some((part) => SHORT_NAME.test(part))) {
		candidates.refuse(file, "unsupported");
		return;
	}
	const rel = resolveFrom(input.checkout, dir, value, input.platform);
	if (rel === OUTSIDE) {
		candidates.refuse(file, "outside");
		return;
	}
	const below = rel !== null && (dir === "" ? rel !== "" : rel.startsWith(`${dir}/`));
	if (rel === null || (!below && rel !== dir) || (key === "outDir" && !below)) {
		candidates.refuse(file, "unsupported");
		return;
	}
	if (key === "outDir") {
		const emptied = !folders.some(
			(folder) => folder.key === "emptyOutDir" && folder.value === false,
		);
		if (emptied && rel !== join(dir, DEFAULT_OUT)) candidates.refuse(file, "unsupported");
	}
	if (key === "envDir" && !listedFolder(input, rel)) candidates.refuse(file, "unsupported");
	if (key === "envDir") {
		input.checkout.walk(rel, (entry) => {
			if (/^\.env(?:\.|$)/i.test(baseOf(entry))) candidates.refuse(entry, "unsupported");
			return false;
		});
	}
}

// Whether envDir's folder, `rel`, is a real folder that holds a tracked file, the root among them. A
// folder git's listing leaves out whole, as git check-ignore reports an ignored one, a missing one,
// which an ignore pattern may cover too, and one that holds only untracked files, which a build or a
// test may have written, are where .env files may be written after this check has looked; a link or
// a file at that path reads elsewhere.
function listedFolder(input: ReferenceInput, rel: string): boolean {
	if (rel === "") return true;
	if (input.checkout.kindOf(rel) !== "dir") return false;
	const folder = `${fold(rel, input.platform)}/`;
	return input.files.some(
		(listed) => input.tracked(listed) && fold(listed, input.platform).startsWith(folder),
	);
}

// The reporters Vitest has built in, which load nothing of the checkout: its reporter map's names
// and html, which it takes apart. Any other name it loads as a module.
const BUILTIN_REPORTERS = new Set([
	...["default", "agent", "minimal", "blob", "verbose", "dot", "json", "tap", "tap-flat"],
	...["junit", "tree", "hanging-process", "github-actions", "html"],
]);

// A module key's string, from the config's folder: a glob of a key Vitest walks is the scans',
// refused here only when it leaves the checkout; a module Vitest loads (LOADED_KEYS) must be a
// relative literal, followed as a module, but a built-in environment or reporter, since Vitest
// resolves any other value from the root as a module, an index or a package's main, past what a
// check here follows; a reporter is followed from the root's parent too, as Vitest resolves it with
// the root folder as the importer; any other value is spelled as require reads a name, then followed as
// the config's other strings are. A computed value is refused only where its fixed parts leave the
// checkout, the rest is the value's own, which the scanner reports as unplaced; a plain one that
// holds the same ${} text is refused.
function moduleValue(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	key: string,
	value: string,
	computed: boolean,
): void {
	const dir = dirOf(file);
	if (computed) {
		if (computedLeaves(input, file, value)) candidates.refuse(file, "outside");
		return;
	}
	if (value.includes(COMPUTED_PART)) {
		candidates.refuse(file, "unsupported");
		return;
	}
	if (GLOB_KEYS.has(key) && GLOB.test(value)) {
		const pattern = value.replace(/^!+/, "");
		const home = pattern.startsWith("~") || driveRelative(pattern);
		if (home || resolveFrom(input.checkout, dir, pattern) === OUTSIDE) {
			candidates.refuse(file, "outside");
		} else if (!walkableGlob(pattern)) candidates.refuse(file, "unsupported");
		return;
	}
	const builtin =
		(key === "environment" && BUILTIN_ENVIRONMENTS.has(value)) ||
		(key === "reporters" && BUILTIN_REPORTERS.has(value));
	if (builtin) return;
	const form = writtenForm(value, NAME_READING, input.platform);
	if ("refuse" in form) candidates.refuse(file, form.refuse);
	else if (!LOADED_KEYS.has(key)) configString(input, candidates, file, dir, value);
	else if (!relativeLiteral(value)) {
		const out = resolveFrom(input.checkout, dir, value, input.platform) === OUTSIDE;
		candidates.refuse(file, out ? "outside" : "unsupported");
	} else {
		configString(input, candidates, file, dir, value, true);
		if (key !== "reporters") return;
		if (dir === "") candidates.refuse(file, "outside");
		else configString(input, candidates, file, dirOf(dir), value, true);
	}
}

// Whether a computed module value's fixed parts already leave the checkout from the config's
// folder: from the home folder or a drive's own working folder, above the root on the way, or an
// absolute path elsewhere.
function computedLeaves(input: ReferenceInput, file: string, value: string): boolean {
	const text = value.replace(/^!+/, "").replaceAll("\\", "/");
	const home = text.startsWith("~") || driveRelative(text);
	return home || leaves(input.checkout, dirOf(file), text, input.platform);
}

// A part Vitest's globs read as a wildcard, a class or an extglob.
const WILD_PART = /[*?[\](){}!+@]/;

// Whether scan-vitest can walk a runner config's glob as Vitest matches it: no backslash, which
// Vitest's globs read as an escape and Windows as a separator, no colon but a leading drive's, at
// most 256 brace alternatives, and no .. after a wildcard part, which could climb anywhere.
export function walkableGlob(value: string): boolean {
	if (value.includes("\\") || value.replace(/^[A-Za-z]:\//, "").includes(":")) return false;
	const alternatives = expandBraces(value);
	if (alternatives === null) return false;
	return alternatives.every((alternative) => {
		const parts = alternative.split("/");
		return parts.every(
			(part, at) => part !== ".." || !parts.slice(0, at).some((before) => WILD_PART.test(before)),
		);
	});
}

// What configModules reads of a check's input.
export type ConfigInput = Pick<
	ReferenceInput,
	"checkout" | "listed" | "text" | "packages" | "platform"
>;

const LOADING_KINDS = new Set(["static", "bare", "dynamic", "require", "create-require", "mock"]);

// A runner config and the local modules it imports at any depth (configModules of each in turn),
// the config first.
export function configClosure(
	input: ConfigInput,
	file: string,
	literals: readonly Literal[],
): string[] {
	const loaded = [file];
	for (let at = 0; at < loaded.length; at++) {
		const module = loaded[at] ?? "";
		const text = at === 0 ? null : input.text(module);
		const found =
			at === 0 ? literals : text === null ? [] : scanModule(text, moduleOptions(module)).literals;
		for (const next of configModules(input, module, found)) {
			if (!loaded.includes(next)) loaded.push(next);
		}
	}
	return loaded;
}

// The local modules a runner config imports, which Vitest and Vite load with it: each loading
// specifier's file, from the config's folder or below a workspace package (the subpath's file below
// one without exports, or each ./ target its exports map gives the subpath), when it is a listed
// regular file.
export function configModules(
	input: ConfigInput,
	file: string,
	literals: readonly Literal[],
): string[] {
	const found = new Set<string>();
	const add = (rel: string | null): void => {
		if (rel !== null) found.add(rel);
	};
	for (const { kind, value, computed, via } of literals) {
		// A URL a loading call loads (import(new URL("./shared.ts", import.meta.url).href)) too.
		if (!LOADING_KINDS.has(kind) && (kind !== "url" || via === undefined)) continue;
		const target = specifierClass(input, kind, value, file, computed === true);
		if ("follow" in target) for (const rel of target.follow) add(moduleFile(input, rel));
		else if ("workspace" in target) {
			const { dir, exports } = target.workspace;
			if (!exports) add(moduleFile(input, join(dir, target.subpath)));
			else for (const rel of exportTargets(input, dir, target.subpath)) add(moduleFile(input, rel));
		}
	}
	return [...found];
}

// The file a module path loads, as moduleTarget tries them: as written, its .js-to-.ts twins, with
// each usual extension, and a folder's index files; the first that is a listed regular file.
function moduleFile(input: ConfigInput, rel: string): string | null {
	const extension = /\.[^./]*$/.exec(rel)?.[0].toLowerCase() ?? "";
	const tries = [
		rel,
		...(REMAPPED[extension] ?? []).map((twin) => `${rel.slice(0, -extension.length)}${twin}`),
		...EXTENSIONS.map((added) => `${rel}${added}`),
		...EXTENSIONS.map((added) => join(rel, `index${added}`)),
	];
	return tries.find((at) => input.checkout.kindOf(at) === "file" && input.listed(at)) ?? null;
}

// Each ./ target a package's exports map gives a subpath ("" for the package itself), through a
// pattern's * too, below the root.
function exportTargets(input: ConfigInput, dir: string, subpath: string): string[] {
	const text = input.text(join(dir, "package.json"));
	const json = text === null ? undefined : parseJson(text);
	const wanted = subpath === "" ? "." : `./${subpath}`;
	const targets: string[] = [];
	for (const [field, value] of isObject(json) ? json.object : []) {
		if (field !== "exports") continue;
		for (const [key, target] of subpathTargets(field, value)) {
			const star = key.indexOf("*");
			const [head, tail] = star < 0 ? [key, ""] : [key.slice(0, star), key.slice(star + 1)];
			const matched =
				star < 0
					? key === wanted
					: wanted.length >= head.length + tail.length &&
						wanted.startsWith(head) &&
						wanted.endsWith(tail);
			if (!matched || !target.startsWith("./")) continue;
			const filled =
				star < 0
					? target
					: target.replace("*", wanted.slice(head.length, wanted.length - tail.length));
			const rel = resolveFrom(input.checkout, dir, filled, input.platform);
			if (typeof rel === "string") targets.push(rel);
		}
	}
	return targets;
}

// What refs-modules does with one literal of kind `kind` that a module of `file` holds: an
// import.meta.glob pattern is refused, a literal of kind other is left alone, and any other is
// classed by specifierClass, a computed one as such. `scope` says whether the package.json #
// specifiers resolve through was checked already, and `loaded` the route of a url value a loading
// call or a thread start loads, which runs it as code as RUN_KINDS do.
function followSpecifier(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	kind: string,
	value: string,
	scope: { checked: boolean },
	computed: boolean,
	loaded: Route | null = null,
): void {
	if (kind === "glob") {
		const pattern = value.replace(/^!+/, "");
		const out = relativeLiteral(pattern) && leaves(input.checkout, dirOf(file), pattern);
		candidates.refuse(file, out ? "outside" : "unsupported");
		return;
	}
	if (kind === "other") return;
	const found = specifierClass(input, kind, value, file, computed);
	if ("refuse" in found) candidates.refuse(file, found.refuse);
	else if ("follow" in found) {
		const loads = RUN_KINDS.get(kind) ?? loaded;
		for (const rel of found.follow) {
			if (loads !== null && unparsedFile(candidates, rel, loads)) {
				candidates.refuse(file, "unsupported");
			}
			moduleTarget(input, candidates, rel, 0, loads);
			// A mock path that resolves to no listed module is one Vitest's mocker looks for in the
			// root's __mocks__ folder, under any extension.
			if (kind === "mock" && !listedModule(input, rel)) candidates.refuse(file, "unsupported");
		}
	} else if ("workspace" in found) {
		const route = RUN_KINDS.get(kind);
		workspaceTarget(input, candidates, found.workspace, found.subpath, route ? file : null, route);
	} else if ("scope" in found && !scope.checked) {
		packageScope(candidates, dirOf(file));
		scope.checked = true;
	}
}

// Whether a module specifier's path, rel, names a listed module as a resolver reads it: the file,
// the file with one of EXTENSIONS, or a folder's index with one.
function listedModule(input: ReferenceInput, rel: string): boolean {
	const kind = input.checkout.kindOf(rel);
	const named = (candidate: string): boolean =>
		input.listed(candidate) && input.checkout.kindOf(candidate) === "file";
	if (kind === "file") return named(rel);
	if (EXTENSIONS.some((extension) => named(`${rel}${extension}`))) return true;
	return kind === "dir" && EXTENSIONS.some((extension) => named(`${rel}/index${extension}`));
}

// The routes a module loads a file by as code: Vite's, which a module's imports and mocks and a
// runner config's loaded values take, and Node's own, which a require, a made require, a thread's
// entry, a child's or a fork's script and a URL a loading call loads take.
type Route = "vite" | "node";

// The kinds that load what they name as code when the module runs, each by its route.
const RUN_KINDS: ReadonlyMap<string, Route> = new Map([
	["static", "vite"],
	["bare", "vite"],
	["dynamic", "vite"],
	["mock", "vite"],
	["require", "node"],
	["create-require", "node"],
	["worker", "node"],
]);
// The files Vite may load: modules, JSON, and CSS, which Vite and the stylesheet reader read as
// CSS, by their extensions in lower case, as Vite and Node match them. A native addon is none: Node
// loads it as native code, which no reader here reads; and x.JSON or x.CSS, which Vite runs as
// JavaScript, is none either.
const PARSED = /\.(?:[cm]?[jt]sx?|json|css)$/;
// The files Node runs as code: JavaScript and TypeScript, by their extensions in lower case. Its
// require runs a file of any other type as JavaScript, CSS among them, and its ES loader refuses
// one, so no other type is read here as what Node makes of it.
const NODE_CODE = /\.(?:[cm]?[jt]s)$/;

// Whether a file's name is of a type a reader here reads as what loading it makes of it.
export const parsedName = (name: string): boolean => PARSED.test(name);

// Whether a file's name is of a type a reader here reads as what loading it by `route` makes of it.
const runsOn = (route: Route, name: string): boolean =>
	(route === "node" ? NODE_CODE : PARSED).test(name);

// Whether rel is a file no reader here reads as what loading it by `route` makes of it: Vite runs a
// file of any other type, or of none, as JavaScript, and so does Node's require, which the module
// reader never reads it as. One in a package's build output counts as missing (Candidates.kindOf).
function unparsedFile(candidates: Candidates, rel: string, route: Route = "vite"): boolean {
	return candidates.kindOf(rel) === "file" && !runsOn(route, baseOf(rel));
}

// A page's inline script, read as a module in the page's folder; its refusals name the page.
function inlineScript(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	text: string,
	scope: { checked: boolean },
): void {
	const scanned = unreviewed(file, originsHeld(input, file, scanModule(text)));
	if (scanned.open) {
		candidates.refuse(file, "unparsable");
		return;
	}
	if (scanned.unplaced.some(refusedShape)) candidates.refuse(file, "unsupported");
	for (const { value, kind, computed } of scanned.literals) {
		followSpecifier(input, candidates, file, kind, value, scope, computed === true);
	}
}

// The loading calls and directives the module reader couldn't place that refuse their file: a
// triple-slash directive tsc reads in a form the reader doesn't; a literal joined to another part,
// or a template whose fixed text starts with a scheme; a second argument that moves where
// resolution starts; a relative or absolute literal that a require made from another base than
// the module's (or bound where the reader can't place it) loads; a loading name used as a value,
// eval, the Function constructor, node:module's loader or a runner config's key, which the reader
// can't read; a Vitest mock call that may load a __mocks__ file in place of the module it names; a
// Proxy in a runner config or a module it reads; and a loading call, or a runner config's module
// value, whose argument or value is computed or a template with a substitution, which names a file
// only the running code knows. REVIEWED's entries are not refused.
const REFUSED_SHAPES: ReadonlySet<UnplacedWhy> = new Set<UnplacedWhy>([
	"directive",
	"mixed",
	"scheme",
	"second-argument",
	"other-base",
	"unread",
	"mocked",
	"proxy",
	"computed",
	"template",
]);

function refusedShape(item: Unplaced): boolean {
	return REFUSED_SHAPES.has(item.why);
}

// The reserved names' test globs as a Vitest start's exclude list writes them, in the scanner's
// tokens, so the table's entries name them without spelling a reserved word.
const [short = "", dashed = "", underscored = ""] = reservedSpellings;
const SKIPPED_GLOBS = [
	`**/*${short}*/**`,
	`**/*${short}*`,
	`**/*${dashed}*`,
	`**/*${underscored}*`,
].map((glob) => JSON.stringify(glob));
const SKIPPED_TESTS = `[ ${SKIPPED_GLOBS.join(" , ")} ]`;
// The same globs on a Vitest command line, each after its own --exclude.
const SKIPPED_ARGUMENTS = SKIPPED_GLOBS.map((glob) => `"--exclude" , ${glob}`).join(" , ");

// A reviewed exception: what the reader reports for one use, a file of the repository's (below the
// root, with / separators, exactly) and the use's name and tokens, exactly as the scanner reports
// them, and how many uses the file holds so written (one unless it says).
export interface Reviewed {
	readonly file: string;
	readonly call: string;
	readonly tokens: string;
	readonly uses?: number;
}

// The uses the reader can't place that are shown, each by a case of its own, unable to move
// execution outside the checked source, so they aren't refused. Every other one is.
export const REVIEWED: readonly Reviewed[] = [
	// packageRoot calls only its require's resolve, on @modelcontextprotocol/server, its core and
	// zod, to find the installed packages' folders, which the test copies; nothing is loaded.
	{
		file: "spikes/s02-plugin-sandbox/test/s2b.ts",
		call: "fromSource",
		tokens: 'packageRoot ( fromSource , "@modelcontextprotocol/server" )',
	},
	{
		file: "spikes/s02-plugin-sandbox/test/s2b.ts",
		call: "createRequire",
		tokens:
			'packageRoot ( createRequire ( path . join ( serverRoot , "noop.js" ) ) , "@modelcontextprotocol/core" , )',
	},
	{
		file: "spikes/s02-plugin-sandbox/test/s2b.ts",
		call: "fromSource",
		tokens: 'packageRoot ( fromSource , "zod" )',
	},
	// The control's code string is return 1, which loads nothing; the spike runs the control with
	// code generation from strings blocked, to show it is.
	{
		file: "spikes/s02-plugin-sandbox/fixtures/template-plugin/validator-control.mjs",
		call: "Function",
		tokens: 'new Function ( "return 1" )',
	},
	// Both run in the view's page, where Playwright's frame.evaluate runs the function, not in Node;
	// each code string only sets window.__xss, which the test reads to see the page's CSP block it.
	{
		file: "spikes/s03-mcp-sdk/test/apps.heavy.test.ts",
		call: "eval",
		tokens: "later ( ( ) = > eval ( \"window.__xss = 'eval'\" ) )",
	},
	{
		file: "spikes/s03-mcp-sdk/test/apps.heavy.test.ts",
		call: "Function",
		tokens: "later ( ( ) = > new Function ( \"window.__xss = 'Function'\" ) ( ) )",
	},
	// A lint fixture's made require, only put in an array the fixture discards (void [...]); no
	// test, config or script loads the fixture, which Biome's plugin reads as text. So are its two
	// names for the global object: one discarded the same way, one read by the key setTimeout.
	{
		file: "spikes/sched-clock/grit-check/fixtures/outbox/raw-timers.ts",
		call: "anyModule",
		tokens:
			"[ timers , legacyTimers , legacy , loaded , builtin , loader , anyModule , scope , signal , optional ]",
	},
	{
		file: "spikes/sched-clock/grit-check/fixtures/outbox/raw-timers.ts",
		call: "globalThis",
		tokens: "const scope = globalThis",
	},
	{
		file: "spikes/sched-clock/grit-check/fixtures/outbox/raw-timers.ts",
		call: "global",
		tokens: "const host = global",
	},
	// node:vm compiling one literal, a V8-natives expression the fixture runs to show whether the
	// production flags stop V8 from being weakened; no other text reaches node:vm.
	{
		file: "spikes/s02-plugin-sandbox/fixtures/s2b/v8-attacker.mjs",
		call: "vm",
		tokens: 'import vm from "node:vm"',
	},
	{
		file: "spikes/s02-plugin-sandbox/fixtures/s2b/v8-attacker.mjs",
		call: "compileFunction",
		tokens: "const fn = vm . compileFunction ( \"return %StringParseInt('42', 10);\" , [ ] , { } )",
	},
	// node:vm running two literals and the entry test's own text, connectors.live.test.ts, a listed
	// module the reader reads, stripped of its types and with each import replaced by a lookup in a
	// fixed table that refuses any other name, in a context with code generation from strings off.
	{
		file: "spikes/s04-oauth-as/test/connectors-rehearsal.test.ts",
		call: "vm",
		tokens: 'import { runInNewContext } from "node:vm"',
	},
	// The page's window, in a function Playwright's page.evaluate runs in the browser, not in Node; it
	// sets one named key the test reads back.
	{
		file: "spikes/s04-oauth-as/test/console.heavy.test.ts",
		call: "window",
		tokens: "Object . assign ( window , { heldStill : true } )",
	},
	// The global object under another name, read and written only by MARK, a symbol the file makes
	// with Symbol.for, which names no string key such as Vitest's globals.
	{
		file: "spikes/s04-oauth-as/test/offline.ts",
		call: "globalThis",
		tokens: "const state = globalThis as typeof globalThis & { [ MARK ] ? : true }",
	},
	// Socket's connect, replaced by the wrapper the file writes above it: a connection to a loopback
	// host goes to Node's own connect, read from the same prototype, and any other socket is
	// destroyed. It loads and runs nothing else.
	{
		file: "spikes/s04-oauth-as/test/offline.ts",
		call: "prototype",
		tokens: "Object . assign ( net . Socket . prototype , { connect } )",
	},
	// A check of the server's metadata by each name of a connector's list, all of them keys of the
	// table: arrow functions of the file's own, which only read the metadata. No other file names the
	// table.
	{
		file: "spikes/s04-oauth-as/test/connectors.ts",
		call: "[computed]",
		tokens:
			"this . connector . requires . filter ( ( name ) = > ! REQUIREMENTS [ name ] ( metadata ) )",
	},
	// Nothing takes the process a listener call gives back: a promise drops its executor's result, and
	// each caller of the test's stop drops its.
	{
		file: "spikes/s12-sms/src/hub-standin.ts",
		call: "once",
		tokens: '( ( resolve ) = > process . once ( "SIGINT" , resolve ) )',
	},
	{
		file: "spikes/sched-clock/test/timers.test.ts",
		call: "off",
		tokens: '{ count : ( ) = > count , stop : ( ) = > process . off ( "warning" , listener ) }',
	},
	// prefetch.ts's locator of uv or gpgv, the two names toolCheck takes and is given: arrow functions
	// of a const table that look for the program's file.
	{
		file: "tools/verify/profiles/m0.ts",
		call: "[computed]",
		tokens: "const file = tools [ name ] ( env )",
	},
	// The computed loads below each load or resolve a file the case says, which keeps execution in
	// the checked source or in installed packages, outside the checked source by the repository's
	// trust statement; each reason is a case of its own.
	// biome-ignore-start lint/suspicious/noTemplateCurlyInString: the scanner's tokens of templates.
	// The installed better-sqlite3-multiple-ciphers package's manifest, by the name the file fixes,
	// from the spike's folder; its folder is read for the prebuilds, nothing is loaded.
	{
		file: "spikes/s01-sqlite3mc/src/prebuilds.ts",
		call: "resolve",
		tokens: "require . resolve ( `${PACKAGE}/package.json` )",
	},
	// That installed package's subpath export of each prebuild target of TARGETS, the literal list
	// prebuilds.ts exports beside the package's name: installed code.
	{
		file: "spikes/s01-sqlite3mc/test/load.test.ts",
		call: "create-require",
		tokens: "require ( `${PACKAGE}/${target}` )",
	},
	// A hostile fixture the spike starts only under Node's permission model with no read grant for
	// the fake profile's master key that c.mk names, to show that every read API is refused.
	{
		file: "spikes/s02-plugin-sandbox/fixtures/hostile/read-mk.mjs",
		call: "create-require",
		tokens: "require ( c . mk )",
	},
	// Resolves only: the literal manifests of @playwright/test, playwright and playwright-core, from
	// the spike's package.json and those installed packages' folders.
	{
		file: "spikes/s03-mcp-sdk/prefetch.ts",
		call: "resolve",
		tokens: "createRequire ( file ) . resolve ( id )",
	},
	// The one page the environment's INPUT names; the package's build and watch scripts, the routes
	// that run this config, set it to index.html or sandbox.html, which the script-token rule
	// follows, and with INPUT unset the config throws.
	{
		file: "spikes/s03-mcp-sdk/vendor/basic-host/vite.config.ts",
		call: "input",
		tokens: "input : INPUT",
	},
	// The installed better-sqlite3-multiple-ciphers package's manifest, by the name the file fixes,
	// from the spike's package.json; its folder is copied from, nothing is loaded.
	{
		file: "spikes/s05-desktop/tauri-app/scripts/stage-sidecar.ts",
		call: "resolve",
		tokens: "spikeRequire . resolve ( `${PACKAGE}/package.json` )",
	},
	// The Pyodide runtime the heavy tests start these controls with: a folder copyRuntime fills from
	// the installed pyodide package and the spike's own shim, checked against the lock's hashes.
	{
		file: "spikes/s11-python-runtime/fixtures/allowlist-control.mjs",
		call: "dynamic",
		tokens: 'import ( pathToFileURL ( path . join ( runtimeDir , "pyodide.mjs" ) ) . href )',
	},
	{
		file: "spikes/s11-python-runtime/fixtures/boot-control.mjs",
		call: "dynamic",
		tokens: 'import ( pathToFileURL ( path . join ( runtimeDir , "shim.mjs" ) ) . href )',
	},
	{
		file: "spikes/s11-python-runtime/fixtures/boot-control.mjs",
		call: "dynamic",
		tokens: 'import ( pathToFileURL ( path . join ( runtimeDir , "pyodide.mjs" ) ) . href )',
	},
	// Inside the spike's container only: the staged spike's own src and test files, copied from the
	// read-only /stage mount into a new /tmp folder and imported there.
	{
		file: "spikes/s11-python-runtime/test/docker-runner-m035.mjs",
		call: "dynamic",
		tokens: 'import ( pathToFileURL ( path . join ( spike , "test" , "allowlist.ts" ) ) . href )',
	},
	{
		file: "spikes/s11-python-runtime/test/docker-runner-m035.mjs",
		call: "dynamic",
		tokens: 'import ( pathToFileURL ( path . join ( spike , "src" , "runtime.ts" ) ) . href )',
	},
	{
		file: "spikes/s11-python-runtime/test/docker-runner.mjs",
		call: "dynamic",
		tokens: 'import ( pathToFileURL ( path . join ( spike , "test" , "session.ts" ) ) . href )',
	},
	{
		file: "spikes/s11-python-runtime/test/runner-m034.mjs",
		call: "dynamic",
		tokens: 'import ( pathToFileURL ( path . join ( spike , "test" , "suite.ts" ) ) . href )',
	},
	{
		file: "spikes/s11-python-runtime/test/runner-m034.mjs",
		call: "dynamic",
		tokens: 'import ( pathToFileURL ( path . join ( spike , "src" , "runtime.ts" ) ) . href )',
	},
	// The top-level constant new URL("../src/shim.mjs", import.meta.url).href, the spike's own shim,
	// which the reader follows through the constant.
	{
		file: "spikes/s11-python-runtime/test/shim.test.ts",
		call: "dynamic",
		tokens: "import ( shimUrl )",
	},
	// Resolves Biome's installed platform binary below the installed @biomejs/biome package, by the
	// platform, the architecture and the C library alone, for the test to start: installed code.
	{
		file: "spikes/sched-clock/test/grit.test.ts",
		call: "resolve",
		tokens:
			"createRequire ( biome ) . resolve ( `@biomejs/cli-${process.platform}-${process.arch}${libc}/biome${exe}` , )",
	},
	// A copy the test writes into a new folder below the system temp folder from the checkout's own
	// files, with one text replaced as the case says.
	{
		file: "tools/ci-checks/test/source-copies.ts",
		call: "dynamic",
		tokens: "import ( pathToFileURL ( entry ) . href )",
	},
	// Each step and profile file of the folders verify passes, its own steps and profiles, which
	// scan-verify holds to regular, listed files.
	{
		file: "tools/verify/lib/registry.ts",
		call: "dynamic",
		tokens: "import ( pathToFileURL ( path . join ( dir , file ) ) . href )",
	},
	// Resolves turbo's and Biome's installed platform binaries below their installed packages, from
	// the root's package.json, for the launchers to start, and takes each only from the reviewed
	// version's own folders in node_modules/.pnpm: installed code.
	{
		file: "tools/verify/lib/tools.ts",
		call: "resolve",
		tokens: "fromRoot . resolve ( `${tool.name}/package.json` )",
	},
	{
		file: "tools/verify/lib/tools.ts",
		call: "resolve",
		tokens: "createRequire ( manifest ) . resolve ( `${tool.platform}/${tool.binary}` )",
	},
	// The path of the installed vitest's public entry, read from its own manifest's exports by the key
	// import, for the test files the case writes to import: installed code.
	{
		file: "tools/verify/tiers.test.ts",
		call: "import",
		tokens: 'const entry = installed . exports [ "." ] . import',
	},
	// Resolves only: the literal manifests of @playwright/test, playwright and playwright-core, from
	// each workspace package that uses Playwright and those installed packages' folders.
	{
		file: "tools/verify/profiles/m0.ts",
		call: "resolve",
		tokens: "createRequire ( file ) . resolve ( id )",
	},
	// A copy of the gate's library that mutatedLibrary writes into a new temporary folder from the
	// checkout's own files, with the case's changes.
	...[
		["build-output.test", "lib/gate.ts"],
		["discovery.test", "lib/discovery.ts"],
		["discovery.test", "lib/listing.ts"],
		["discovery.test", "reserved-tripwire.ts"],
		["discovery.test", "lib/safe-fs.ts"],
		["gate.test.cases", "lib/gate.ts"],
		["gate.test.cases", "lib/safe-fs.ts"],
		["imports.test", "lib/imports.ts"],
		["rust-source.test", "lib/rust-source.ts"],
		["temp-repo.test", "lib/references.ts"],
		["temp-repo.test", "lib/listing.ts"],
		["temp-repo.test", "lib/safe-fs.ts"],
	].map(([test, rel]) => ({
		file: `tools/verify/test/${test}.ts`,
		call: "dynamic",
		tokens: `import ( at ( "tools/verify/${rel}" ) )`,
	})),
	// The same copy, loaded by Node's own loader.
	...["references.test.cases.ts", "module-check.ts"].flatMap((test) =>
		["lib/references.ts", "reserved-tripwire.ts", "lib/listing.ts", "lib/safe-fs.ts"].map(
			(rel) => ({
				file: `tools/verify/test/${test}`,
				call: "create-require",
				tokens: `load ( fileURLToPath ( at ( "tools/verify/${rel}" ) ) , )`,
			}),
		),
	),
	{
		file: "tools/verify/test/computed-prototype-keys.test.ts",
		call: "create-require",
		tokens: 'load ( fileURLToPath ( at ( "tools/verify/lib/imports.ts" ) ) )',
	},
	{
		file: "tools/verify/test/module-check.ts",
		call: "create-require",
		tokens: 'load ( fileURLToPath ( at ( "tools/verify/lib/imports.ts" ) ) , )',
	},
	{
		file: "tools/verify/test/git-command-names.test.ts",
		call: "create-require",
		tokens: 'load ( fileURLToPath ( at ( "tools/verify/lib/imports.ts" ) ) )',
	},
	{
		file: "tools/verify/test/interpreter-names.test.ts",
		call: "create-require",
		tokens: 'load ( fileURLToPath ( at ( "tools/verify/lib/imports.ts" ) ) )',
	},
	{
		file: "tools/verify/test/module-rows.ts",
		call: "create-require",
		tokens: 'load ( fileURLToPath ( at ( "tools/verify/lib/imports.ts" ) ) )',
	},
	{
		file: "tools/verify/test/node-child-args.test.ts",
		call: "create-require",
		tokens: 'load ( fileURLToPath ( at ( "tools/verify/lib/imports.ts" ) ) )',
	},
	{
		file: "tools/verify/test/gate.test.cases.ts",
		call: "dynamic",
		tokens: 'import ( at ( "tools/verify/gate.ts" ) )',
		uses: 2,
	},
	{
		file: "tools/verify/test/references.test.cases.ts",
		call: "dynamic",
		tokens: "import ( at ( file ) )",
	},
	{
		file: "tools/verify/test/references.test.cases.ts",
		call: "dynamic",
		tokens: "import ( at ( REFERENCES ) )",
	},
	{
		file: "tools/verify/test/references.test.cases.ts",
		call: "dynamic",
		tokens: 'import ( copyAt ( "tools/verify/lib/references.ts" ) )',
	},
	{
		file: "tools/verify/test/references.test.cases.ts",
		call: "dynamic",
		tokens: 'import ( copyAt ( "tools/verify/lib/safe-fs.ts" ) )',
	},
	{
		file: "tools/verify/test/hooks.test.ts",
		call: "dynamic",
		tokens: 'import ( at ( "tools/verify/lib/hooks.ts" ) )',
		uses: 4,
	},
	{
		file: "tools/verify/test/hooks.test.ts",
		call: "dynamic",
		tokens: 'import ( at ( "tools/verify/lib/workspace-policy.ts" ) )',
		uses: 3,
	},
	{
		file: "tools/verify/test/hooks.test.ts",
		call: "dynamic",
		tokens: 'import ( at ( "tools/verify/lib/listing.ts" ) )',
		uses: 3,
	},
	{
		file: "tools/verify/test/hooks.test.ts",
		call: "dynamic",
		tokens: 'import ( at ( "tools/verify/lib/safe-fs.ts" ) )',
		uses: 2,
	},
	{
		file: "tools/verify/test/hooks.test.ts",
		call: "dynamic",
		tokens: "import ( at ( file ) )",
		uses: 4,
	},
	{
		file: "tools/verify/test/listing.test.ts",
		call: "dynamic",
		tokens: 'import ( at ( "tools/verify/lib/listing.ts" ) )',
		uses: 7,
	},
	{
		file: "tools/verify/test/listing.test.ts",
		call: "dynamic",
		tokens: 'import ( at ( "tools/verify/lib/safe-fs.ts" ) )',
	},
	{
		file: "tools/verify/test/reserved-tripwire.test.ts",
		call: "dynamic",
		tokens: 'import ( at ( "tools/verify/reserved-tripwire.ts" ) )',
		uses: 5,
	},
	{
		file: "tools/verify/test/reserved-tripwire.test.ts",
		call: "dynamic",
		tokens: "import ( at ( file ) )",
	},
	{
		file: "tools/verify/test/safe-fs.test.ts",
		call: "dynamic",
		tokens: 'import ( copied ( "tools/verify/lib/safe-fs.ts" ) )',
	},
	{
		file: "tools/verify/test/safe-fs.test.ts",
		call: "dynamic",
		tokens: 'import ( at ( "tools/verify/lib/safe-fs.ts" ) )',
		uses: 2,
	},
	{
		file: "tools/verify/lib/tools.test.ts",
		call: "dynamic",
		tokens: 'import ( at ( "tools/verify/lib/tools.ts" ) )',
		uses: 2,
	},
	{
		file: "tools/verify/test/m0.test.ts",
		call: "dynamic",
		tokens: 'import ( copied ( "tools/verify/lib/context.ts" ) )',
	},
	{
		file: "tools/verify/verify.test.ts",
		call: "dynamic",
		tokens: 'import ( copied ( "tools/verify/lib/context.ts" ) )',
		uses: 2,
	},
	{
		file: "tools/verify/verify.test.ts",
		call: "dynamic",
		tokens: 'import ( copied ( "reserved-tests.ts" ) )',
		uses: 2,
	},
	// The gate's library copied into a new temporary folder beside the case's checkout, with one text
	// of bootstrap.ts replaced as the case says.
	{
		file: "tools/verify/test/bootstrap.test.ts",
		call: "dynamic",
		tokens: 'import ( copied ( "tools/verify/lib/bootstrap.ts" ) )',
		uses: 10,
	},
	// The gate's library copied into a new temporary folder or a temporary checkout, with the texts of
	// proof.ts the case names replaced (none in the children's control).
	{
		file: "tools/verify/test/reserved-proof.test.ts",
		call: "dynamic",
		tokens: 'import ( copied ( "tools/verify/lib/proof.ts" ) )',
		uses: 13,
	},
	// Each gate profile (m<n>.ts) of the checkout's own tools/verify/profiles folder: the profiles case
	// and heavyFirst each load them.
	{
		file: "tools/verify/test/reserved-proof.test.ts",
		call: "dynamic",
		tokens: "import ( pathToFileURL ( path . join ( dir , file ) ) . href )",
		uses: 2,
	},
	// A copy of the root's reserved-tests.ts the test writes into a new temporary folder, with one
	// text replaced as the case says.
	{
		file: "tools/verify/test/reserved-tests.test.ts",
		call: "dynamic",
		tokens: "import ( pathToFileURL ( copy ) . href )",
	},
	// runner.ts from a copy the test writes into a new temporary folder beside byte copies of the
	// kit's repo.ts and exec.ts, with the pin's throw passed over and its import of bootstrap.ts
	// pointed at the checkout's file by its file URL.
	{
		file: "spikes/kit/test/run.test.ts",
		call: "dynamic",
		tokens: 'import ( pathToFileURL ( path . join ( copy , "runner.ts" ) ) . href )',
	},
	// stage-sidecar.ts from a copy the test writes into a new temporary folder, with one staged folder
	// left out of its list and its import of the kit pointed at the kit's own file.
	{
		file: "spikes/s05-desktop/test/sidecar.test.ts",
		call: "dynamic",
		tokens: "import ( pathToFileURL ( copy ) . href )",
	},
	// verify.ts, or a library it loads, from a copy the test writes into a new temporary folder, with
	// one text replaced as the case says.
	{
		file: "tools/verify/verify.test.ts",
		call: "dynamic",
		tokens: "import ( pathToFileURL ( path . join ( verifyCopy ( ) , entry ) ) . href )",
	},
	{
		file: "tools/verify/verify.test.ts",
		call: "dynamic",
		tokens: "import ( pathToFileURL ( path . join ( dir , entry ) ) . href )",
	},
	// The entry the case names, prefetch.ts or turbo.ts, as its own text with one text replaced as the
	// case says, which the test writes beside a copy of the gate's library that mutatedLibrary makes
	// in the test's new temporary folder.
	{
		file: "tools/verify/test/m0.test.ts",
		call: "dynamic",
		tokens: "import ( pathToFileURL ( file ) . href )",
		uses: 2,
	},
	{
		file: "tools/verify/verify.test.ts",
		call: "dynamic",
		tokens: "import ( pathToFileURL ( file ) . href )",
	},
	// A placeholder the factory's plugin replaces with the tier's glob before Vitest reads include,
	// which the package config test asserts; it names a folder no checkout holds.
	{
		file: "vitest.shared.ts",
		call: "include",
		tokens: "include : [ PLUGIN_MISSING ]",
	},
	// The plugin sets a project's include to its tier's glob, one of the four tierFiles holds, which
	// the tier walk takes in every package.
	{
		file: "vitest.shared.ts",
		call: "include",
		tokens: "include = [ tierFiles [ tier ] ]",
	},
	// The factory turns Vitest's file module cache off, so no run serves a cached transform in place
	// of the module it stands for; every package's runner config takes the factory.
	{
		file: "vitest.shared.ts",
		call: "fsModuleCache",
		tokens: "fsModuleCache : false",
	},
	// The spike kit's factory hands the caller's environment, options.env, to strictSkips alone, which
	// reads two of its variables to decide whether a skipped test fails the run.
	{
		file: "spikes/kit/vitest.ts",
		call: "env",
		tokens: "strictSkips ( options . env ? ? process . env )",
		// The config's env reading and the module reader's each report it.
		uses: 2,
	},
	// vitest.shared.ts takes only constants, globs and predicates from reserved-tests.ts; these objects
	// are the child environments withoutReservedTests and windowsChildEnv build, which it never takes.
	{
		file: "reserved-tests.ts",
		call: "key",
		tokens: "[ SEARCH_SETTING ]",
	},
	{
		file: "reserved-tests.ts",
		call: "fromEntries",
		tokens: "return Object . fromEntries ( keys . map ( ( key ) = > [ key , undefined ] ) )",
	},
	{
		file: "reserved-tests.ts",
		call: "fromEntries",
		tokens: '{ . . . Object . fromEntries ( kept ) , [ SEARCH_SETTING ] : "1" }',
	},
	// A spike's config takes from the kit's own modules only linuxContainers' and strictSkips' booleans
	// (spikes/kit/vitest.ts), and s10's capability records of a description and a boolean detect
	// (its toolchain probes, which take the kit's strictSkips alone); each object below is a child's
	// environment, a file's data or a handle's disposer in a function none of them returns.
	{
		file: "spikes/kit/docker.ts",
		call: "env",
		tokens: "findDocker ( options . env )",
	},
	{
		file: "spikes/kit/docker.ts",
		call: "env",
		tokens: "{ probe = probeEngine , timeoutMs = 120_000 , pollMs = 2_000 , env = process . env }",
		// The config's env reading and process.env's each report the default.
		uses: 2,
	},
	{
		file: "spikes/kit/docker.ts",
		call: "env",
		tokens: "Object . entries ( spec . env ? ? { } )",
	},
	{
		file: "spikes/s10-mobile/src/cargo.ts",
		call: "env",
		tokens:
			'{ cwd : options . cwd ? ? spikeDir , env : options . env , stdio : [ "ignore" , "pipe" , "pipe" ] , windowsHide : true , }',
	},
	{
		file: "spikes/kit/env-live.ts",
		call: "env",
		tokens: "( options . env ? ? process . env )",
		// The config's env reading and the module reader's each report it.
		uses: 2,
	},
	{
		file: "spikes/kit/provenance.ts",
		call: "env",
		tokens: "gitEnv ( this . env )",
	},
	{
		file: "spikes/kit/docker.ts",
		call: "dir",
		tokens: "{ dir , remove , [ Symbol . dispose ] : remove }",
	},
	{
		file: "spikes/kit/docker.ts",
		call: "key",
		tokens: "[ Symbol . asyncDispose ]",
		uses: 2,
	},
	{
		file: "spikes/kit/docker.ts",
		call: "key",
		tokens: "[ Symbol . dispose ]",
	},
	{
		file: "spikes/kit/docker.ts",
		call: "JSON",
		tokens:
			'const metadata = JSON . parse ( fs . readFileSync ( metadataFile , "utf8" ) ) as Record < string , unknown >',
	},
	{
		file: "spikes/kit/env-live.ts",
		call: "defineProperty",
		tokens:
			'export class Secret { readonly # value : string ; constructor ( value : string ) { this . # value = value ; registerSecret ( value ) ; } reveal ( ) : string { return this . # value ; } toString ( ) : string { return "[redacted]" ; } toJSON ( ) : string { return "[redacted]" ; } } Object . defineProperty ( Secret . prototype , inspect . custom , { value : ( ) = > "Secret [redacted]" } )',
	},
	{
		file: "spikes/kit/env-live.ts",
		call: "fromEntries",
		tokens: "return Object . fromEntries ( entries ) as Record < N , Secret >",
	},
	{
		file: "spikes/kit/evidence.ts",
		call: "env",
		tokens: "env : gitEnv ( )",
	},
	{
		file: "spikes/kit/evidence.ts",
		call: "fromEntries",
		tokens:
			"return Object . fromEntries ( entries . map ( ( [ name , item ] ) = > [ redactText ( name ) , transform ( item , name ) ] ) , )",
	},
	{
		file: "spikes/kit/evidence.ts",
		call: "fromEntries",
		tokens:
			"const values = Object . fromEntries ( kept . map ( ( [ name , value ] ) = > [ name , redactText ( value ) ] ) )",
	},
	{
		file: "spikes/kit/evidence.ts",
		call: "JSON",
		tokens: 'visit ( json = = = undefined ? undefined : JSON . parse ( json ) , "$" )',
	},
	// fingerprint's record holds the machine's load, data each evidence file writes; no plugin takes it.
	{
		file: "spikes/kit/evidence.ts",
		call: "load",
		tokens:
			"{ os : { platform : process . platform , arch : process . arch , osName : os . version ( ) , osVersion : os . release ( ) , } , node : { nodeVersion : process . versions . node , v8Version : process . versions . v8 } , commit , dirty , load , }",
	},
	{
		file: "spikes/kit/exec.ts",
		call: "env",
		tokens: "{ cwd , env , timeoutMs , signal }",
	},
	{
		file: "spikes/kit/exec.ts",
		call: "env",
		tokens: "{ cwd , env , signal , stdio , windowsHide : true }",
	},
	{
		file: "spikes/kit/exec.ts",
		call: "env",
		tokens: "{ cwd , env , signal , timeoutMs : timeout }",
	},
	{
		file: "spikes/kit/exec.ts",
		call: "env",
		tokens: '{ cwd , env , timeout , encoding : "utf8" , windowsHide : true }',
	},
	{
		file: "spikes/kit/lock.ts",
		call: "key",
		tokens: "[ Symbol . dispose ]",
	},
	{
		file: "spikes/kit/lock.ts",
		call: "JSON",
		tokens:
			'const holder = JSON . parse ( fs . readFileSync ( ownerFile ( file ) , "utf8" ) ) as Partial < LockHolder >',
	},
	{
		file: "spikes/kit/node.ts",
		call: "JSON",
		tokens:
			'const { minimum , bundled } : { minimum ? : unknown ; bundled ? : unknown } = JSON . parse ( readFileSync ( file , "utf8" ) ) ? ? { }',
	},
	{
		file: "spikes/kit/provenance.ts",
		call: "env",
		tokens: "env = env",
	},
	{
		file: "spikes/kit/provenance.ts",
		call: "env",
		tokens: "env : NodeJS . ProcessEnv",
	},
	{
		file: "spikes/kit/provenance.ts",
		call: "env",
		tokens: "env : gitEnv ( this . env )",
	},
	{
		file: "spikes/kit/repo.ts",
		call: "env",
		tokens: "env : gitEnv ( )",
	},
	{
		file: "spikes/kit/repo.ts",
		call: "fromEntries",
		tokens:
			"return Object . fromEntries ( Object . entries ( env ) . filter ( ( [ name ] ) = > ! REPO_VARS . has ( name . toUpperCase ( ) ) ) , )",
	},
	{
		file: "spikes/s10-mobile/src/android.ts",
		call: "fromEntries",
		tokens:
			'return Object . fromEntries ( packages . map ( ( name ) = > { const [ kind = "" , version = "" ] = name . split ( ";" ) ; return [ kind , version ] ; } ) , )',
	},
	{
		file: "spikes/s10-mobile/src/android.ts",
		call: "JSON",
		tokens:
			'const config = JSON . parse ( readFileSync ( path . join ( spikeDir , "src-tauri" , "tauri.conf.json" ) , "utf8" ) , )',
	},
	{
		file: "spikes/s10-mobile/src/android.ts",
		call: "JSON",
		tokens:
			'const ci = JSON . parse ( readFileSync ( path . join ( spikeDir , "ci.json" ) , "utf8" ) ) as CiJson',
	},
	{
		file: "spikes/s10-mobile/src/cargo.ts",
		call: "env",
		tokens: "env : options . env",
	},
	{
		file: "spikes/s10-mobile/src/cargo.ts",
		call: "env",
		tokens: "env : cargoEnv ( extraEnv )",
	},
	{
		file: "spikes/s10-mobile/src/cargo.ts",
		call: "env",
		tokens: "env : cargoEnv ( )",
	},
	{
		file: "spikes/s10-mobile/src/cargo.ts",
		call: "JSON",
		tokens: "( JSON . parse ( line ) as CargoMessage )",
	},
	{
		file: "spikes/s10-mobile/src/ios.ts",
		call: "JSON",
		tokens: "const plist = JSON . parse ( plistJson ) as Record < string , unknown >",
	},
	// The node processes below each run a module the reader reads, an installed package's own
	// command line, or the test's own literal code, as the case says.
	// Node runs the checkout's own input gate, tools/verify/gate.ts, from the checkout root the kit
	// finds two folders above its own.
	{
		file: "spikes/kit/run.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ gate ] , { cwd : root , stdio : [ "ignore" , "inherit" , "inherit" ] , windowsHide : true , } )',
	},
	// Node runs the installed Vitest or tsc binary the kit resolves, with the caller's environment and
	// the strict flag.
	{
		file: "spikes/kit/runner.ts",
		call: "spawn",
		tokens:
			'spawn ( process . execPath , [ bin , . . . plan . args ] , { env : childEnv , stdio : "inherit" } )',
	},
	// Node runs the test's own lines of code, which import the kit's listed docker.ts.
	{
		file: "spikes/kit/test/docker.heavy.test.ts",
		call: "spawn",
		tokens:
			'spawn ( process . execPath , [ "--input-type=module" , "-e" , script ] , { stdio : [ "ignore" , "pipe" , "pipe" ] , windowsHide : true , } )',
	},
	// Node runs the test's own lines of code, which import the kit's listed lock.ts.
	{
		file: "spikes/kit/test/lock.test.ts",
		call: "spawn",
		tokens: 'spawn ( process . execPath , [ "--input-type=module" , "-e" , code , lock ] )',
	},
	// Node runs the kit's listed run.ts in its heavy tier, with the caller's environment and the
	// evidence flag.
	{
		file: "spikes/s01-sqlite3mc/src/record.ts",
		call: "spawn",
		tokens:
			'spawn ( process . execPath , [ run , "--heavy" , "--strict" , . . . process . argv . slice ( 2 ) ] , { env , stdio : "inherit" , } )',
	},
	// Node runs the spike's listed src/probe.ts, and a copy of its listed src/matrix.ts the test
	// writes into a new temporary folder.
	{
		file: "spikes/s01-sqlite3mc/test/load.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ path . join ( spikeDir , "src" , "probe.ts" ) , binding ] , { encoding : "utf8" , windowsHide : true , } )',
	},
	{
		file: "spikes/s01-sqlite3mc/test/load.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ path . join ( "src" , "matrix.ts" ) , "--" , "--check" ] , { cwd : dir , encoding : "utf8" , windowsHide : true , } )',
	},
	// node -e 0, which runs nothing: a hostile fixture the spike starts under Node's permission model
	// without --allow-child-process, so the start is refused.
	{
		file: "spikes/s02-plugin-sandbox/fixtures/hostile/argv-report.mjs",
		call: "spawnSync",
		tokens: 'cp . spawnSync ( process . execPath , [ "-e" , "0" ] )',
	},
	// node -e 0, which runs nothing: a hostile fixture the spike starts under Node's permission model
	// without --allow-child-process, so each start is refused.
	{
		file: "spikes/s02-plugin-sandbox/fixtures/hostile/child-process.mjs",
		call: "spawnSync",
		tokens: 'cp . spawnSync ( process . execPath , [ "-e" , "0" ] )',
	},
	{
		file: "spikes/s02-plugin-sandbox/fixtures/hostile/child-process.mjs",
		call: "fork",
		tokens: 'cp . fork ( process . execPath , [ "-e" , "0" ] )',
	},
	// Node runs the test's own code literals, which only read stdin and write stdout.
	{
		file: "spikes/s02-plugin-sandbox/test/fifo.test.ts",
		call: "spawn",
		tokens:
			'spawn ( process . execPath , [ "-e" , echo ] , { stdio : [ . . . fifo . pluginFds ] } )',
	},
	{
		file: "spikes/s02-plugin-sandbox/test/fifo.test.ts",
		call: "spawn",
		tokens:
			'spawn ( process . execPath , [ "-e" , counting ( SEQUENCE_BYTES ) ] , { stdio : [ . . . fifo . pluginFds ] , } )',
	},
	{
		file: "spikes/s02-plugin-sandbox/test/fifo.test.ts",
		call: "spawn",
		tokens:
			'spawn ( process . execPath , [ "-e" , counting ( bytes ) ] , { stdio : [ . . . fifo . pluginFds ] } )',
	},
	// node -e 0, which runs nothing, so the probe can count a child's open handles.
	{
		file: "spikes/s02-plugin-sandbox/test/hub-probes.ts",
		call: "spawn",
		tokens: 'spawn ( process . execPath , [ "-e" , "0" ] , { stdio , windowsHide : true } )',
	},
	// Node runs the kit's listed run.ts in its heavy tier, with the caller's environment and the
	// evidence flag.
	{
		file: "spikes/s02-plugin-sandbox/test/record.ts",
		call: "spawn",
		tokens:
			'spawn ( process . execPath , [ run , "--heavy" , "--strict" , . . . process . argv . slice ( 2 ) ] , { env , stdio : "inherit" , } )',
	},
	// Node runs the installed @playwright/test command line, which downloads the browsers into the
	// folder the environment names.
	{
		file: "spikes/s03-mcp-sdk/prefetch.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ cli , "install" , . . . BROWSERS ] , { env , stdio : "inherit" , windowsHide : true , } )',
	},
	// Node runs the installed @modelcontextprotocol/conformance package's command line.
	{
		file: "spikes/s03-mcp-sdk/test/conformance.heavy.test.ts",
		call: "execFile",
		tokens:
			'execFile ( process . execPath , [ cli , . . . args ] , options , ( error , stdout , stderr ) = > { const code = error = = = null ? 0 : typeof error . code = = = "number" ? error . code : - 1 ; resolve ( { code , output : `${stdout}\\n${stderr}` } ) ; } )',
	},
	// Node runs the spike's listed src/bridge.ts, and the test's own one-line fetch of its own server,
	// each with the caller's environment less the token and proxy variables.
	{
		file: "spikes/s03b-bridge-elicitation/test/stdio.test.ts",
		call: "spawn",
		tokens: "spawn ( process . execPath , [ ENTRY , url ] , { env , windowsHide : true } )",
	},
	{
		file: "spikes/s03b-bridge-elicitation/test/stdio.test.ts",
		call: "spawn",
		tokens:
			'spawn ( process . execPath , [ "--input-type=module" , "-e" , `await fetch(${JSON.stringify(served.url)}, { method: "POST" })` , ] , { env : environment ( proxyEnv ) , windowsHide : true } , )',
	},
	// Node runs the plugin argv the hub's caller sets in DRAFTYAK_SPIKE_PLUGIN_ARGV, which must start
	// with --permission, with an environment of SystemRoot alone.
	{
		file: "spikes/s05-desktop/tauri-app/src-tauri/resources/hub.mjs",
		call: "spawn",
		tokens:
			'spawn ( process . execPath , argv , { env , stdio : [ "pipe" , "ignore" , "pipe" , "ipc" ] , windowsHide : true , } )',
	},
	// Node runs the desktop hub's listed resources/hub.mjs, or the test's own lines of code that
	// import it.
	{
		file: "spikes/s05-desktop/test/sidecar.test.ts",
		call: "spawn",
		tokens: "spawn ( process . execPath , args , { windowsHide : true } )",
	},
	// Node runs the test's own literal code, which loads a plain byte copy of the installed
	// better-sqlite3-multiple-ciphers prebuild, resolved from that package's folder inside
	// node_modules, so the staged addon is held open while the test removes it.
	{
		file: "spikes/s05-desktop/test/sidecar.test.ts",
		call: "spawn",
		tokens: 'spawn ( process . execPath , [ "-e" , code ] , { windowsHide : true } )',
	},
	// Node runs the test's own literal script, which imports the proof module the case names by its
	// file URL (the checkout's lib/proof.ts, or the gate's library copied with one text replaced) and
	// prints what its package lookup finds for one file, in a child the case stops after its time.
	{
		file: "tools/verify/test/reserved-proof.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ "--input-type=module" , "-e" , script , url , file , JSON . stringify ( [ . . . workspace ] ) ] , { encoding : "utf8" , timeout : ms , windowsHide : true } , )',
	},
	// Node runs the spike's listed scripts/quotes.ts with its check word and the test's own temporary
	// folder, which mkdtempSync makes in the system's.
	{
		file: "spikes/s06-slack/test/quotes.test.ts",
		call: "spawnSync",
		tokens: 'spawnSync ( process . execPath , [ cli , "check" , dir ] , { encoding : "utf8" } )',
	},
	// Node runs the spike's listed scripts/tokens.ts or the test's own probe, under the permission
	// model, after the test's own boundary text, which the test writes into its temporary folder, with
	// NODE_OPTIONS cleared.
	{
		file: "spikes/s06-slack/test/tokens.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ "--permission" , "--allow-fs-read=*" , `--allow-fs-write=${dir}` , "--allow-child-process" , "--import\x22 , pathToFileURL ( preload ) . href , . . . args , ] , { input , encoding : "utf8" , env : { . . . process . env , NODE_OPTIONS : "" , DRAFTYAK_ENV_LIVE : target , DY_TOKEN_TEST_CONFIG : config , } , timeout : 10000 , windowsHide : true , } , )',
	},
	// Node runs the kit's listed run.ts from the spike's folder, with the caller's environment and the
	// test's own variables.
	{
		file: "spikes/s08-gmail/test/live-tier.heavy.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ "../kit/run.ts" , "--live" , "--reporter=verbose" ] , { cwd : spikeDir , encoding : "utf8" , env , windowsHide : true , timeout : 120_000 , } )',
	},
	// Node runs one literal line, which only resolves an installed package's file and prints it.
	{
		file: "spikes/s08-gmail/test/mime.test.ts",
		call: "execFileSync",
		tokens:
			'execFileSync ( process . execPath , [ "--input-type=module" , "-e" , "console.log(import.meta.resolve(\'nodemailer/lib/mail-composer\'))" , ] , { cwd : spikeDir , encoding : "utf8" } , )',
	},
	// Node runs the checkout's listed vendor-guard command line, with the caller's environment less
	// git's variables.
	{
		file: "spikes/s08-gmail/test/rehearsal.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ guardCli , "--json" ] , { cwd : repo , encoding : "utf8" , env : gitless ( ) , windowsHide : true , } )',
	},
	// Node runs the spike's listed test/draft-child.ts with code generation from strings off.
	{
		file: "spikes/s09-messages-api/test/no-codegen.test.ts",
		call: "execFile",
		tokens:
			"execFile ( process . execPath , flags , { signal } , ( error , stdout , stderr ) = > error ? reject ( new Error ( `${error.message}\\n${stderr}` ) ) : resolve ( stdout ) , )",
	},
	// Node runs the kit's listed run.ts in its heavy tier, with the caller's environment and the
	// evidence flag.
	{
		file: "spikes/s10-mobile/src/record.ts",
		call: "spawn",
		tokens:
			'spawn ( process . execPath , [ path . join ( spikeDir , ".." , "kit" , "run.ts" ) , "--heavy" , "--strict" , . . . process . argv . slice ( 2 ) ] , { env , stdio : "inherit" , } , )',
	},
	// Node runs the kit's listed run.ts in its heavy tier, with the caller's environment and the
	// evidence flag.
	{
		file: "spikes/s11-python-runtime/scripts/record.ts",
		call: "spawn",
		tokens:
			'spawn ( process . execPath , [ run , "--heavy" , "--strict" , . . . args ] , { cwd : path . join ( import . meta . dirname , ".." ) , env : { . . . process . env , DRAFTYAK_RECORD_EVIDENCE : "1" } , stdio : "inherit" , } )',
	},
	// Node runs the test's own probe, which imports the spike's listed src/shim.mjs.
	{
		file: "spikes/s11-python-runtime/test/shim.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ "--input-type=module" , "-e" , probe ] , { encoding : "utf8" , } )',
		uses: 2,
	},
	// Node runs the spike's listed src/hub-standin.ts.
	{
		file: "spikes/s12-sms/test/hub-standin.test.ts",
		call: "spawn",
		tokens: "spawn ( process . execPath , args , { windowsHide : true } )",
	},
	// Node runs the test's own probe of the listed changes.ts, and changes.ts itself, with the
	// caller's environment and the case's own variables.
	{
		file: "tools/ci-checks/src/changes.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ "--input-type=module" , "-e" , script , file , root ] , { encoding : "utf8" , timeout : 5_000 , windowsHide : true , } , )',
	},
	{
		file: "tools/ci-checks/src/changes.test.ts",
		call: "spawnSync",
		tokens:
			"spawnSync ( process . execPath , [ script ] , { env : { . . . process . env , . . . env } } )",
	},
	{
		file: "tools/ci-checks/src/changes.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ path . join ( import . meta . dirname , "changes.ts" ) ] , { cwd : dir , encoding : "utf8" , env : { . . . process . env , BASE_SHA : base , HEAD_SHA : head , GITHUB_EVENT_NAME : event , GITHUB_OUTPUT : output , GITHUB_STEP_SUMMARY : "" , } , } )',
	},
	// Node runs changes.ts after the case's own literal code, which --import takes as a data: URL and
	// which answers changes.ts's git calls in git's place, with the caller's environment and the case's
	// own variables.
	{
		file: "tools/ci-checks/src/changes.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ "--import" , `data:text/javascript;base64,${Buffer.from(bootstrap).toString("base64")}` , path . join ( import . meta . dirname , "changes.ts" ) , ] , { cwd : cliRoot , encoding : "utf8" , windowsHide : true , timeout : 10_000 , maxBuffer : 1024 * 1024 , env : { . . . process . env , BASE_SHA : mode = = = "no-base" ? "" : "synthetic-base" , HEAD_SHA : "HEAD" , GITHUB_EVENT_NAME : "push" , GITHUB_OUTPUT : output , GITHUB_STEP_SUMMARY : summary , } , } , )',
	},
	// Node runs the listed commit-identity.ts beside the test, with the caller's environment and the
	// case's own variables.
	{
		file: "tools/ci-checks/src/commit-identity.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ script ] , { cwd : repo . dir , encoding : "utf8" , env : { . . . process . env , HEAD_REF : undefined , BASE_REF : undefined , . . . env } , } )',
	},
	// Node runs the listed dco.ts beside the test, with the caller's environment and the case's own
	// variables.
	{
		file: "tools/ci-checks/src/dco.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ script ] , { cwd : repo . dir , encoding : "utf8" , env : { . . . process . env , . . . env } , } )',
	},
	// Node runs the listed pr-preflight.ts beside the test, with the case's own words after it, in the
	// case's temporary repository.
	{
		file: "tools/ci-checks/src/pr-preflight.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ cli , . . . args ] , { cwd : repo . dir , encoding : "utf8" } )',
	},
	// Node runs the listed native-transport.ts beside the test, with the caller's environment and the
	// case's own variables.
	{
		file: "tools/ci-checks/src/native-transport.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ fileURLToPath ( new URL ( "./native-transport.ts" , import . meta . url ) ) , "run" ] , { encoding : "utf8" , windowsHide : true , env : { . . . Object . fromEntries ( Object . entries ( inherited ) . filter ( ( [ name ] ) = > ! replaced . has ( name . toLowerCase ( ) ) ) , ) , . . . overrides , } , } , )',
	},
	// Node runs the listed node-pin.ts beside the test, with the caller's environment and git's two
	// config variables, which point git at a config file of the test's own.
	{
		file: "tools/ci-checks/src/node-pin.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ script , . . . args ] , { cwd , encoding : "utf8" , env , windowsHide : true , } )',
	},
	// Node runs the listed pr-meta.ts beside the test, with the caller's environment and the case's
	// own variables.
	{
		file: "tools/ci-checks/src/pr-meta.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ script , "--title" , "fix: ignored" ] , { env : { . . . process . env , . . . pr , . . . env } , } )',
	},
	// Node runs the listed pr-size.ts beside the test.
	{
		file: "tools/ci-checks/src/pr-size.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ path . join ( import . meta . dirname , "pr-size.ts" ) ] , { cwd : repo . dir , encoding : "utf8" , windowsHide : true , } )',
	},
	// Node runs the listed reserved-inventory.ts beside the test, with the caller's environment and
	// the case's own variables.
	{
		file: "tools/ci-checks/src/reserved-inventory.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ script ] , { cwd : repo . dir , encoding : "utf8" , env : { . . . process . env , BASE_REPO : "o/r" , HEAD_REPO : "o/r" , . . . env } , } )',
	},
	// Node runs the listed spikes-run.ts beside the test.
	{
		file: "tools/ci-checks/src/spikes-run.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ script , . . . args ] , { cwd : repoRoot , encoding : "utf8" } )',
	},
	// Node runs the listed workflow's one-line gate step, taken only in the exact text the test's
	// pattern fixes (|| or && between its two comparisons): it compares its two variables, the whole
	// environment it gets, and exits.
	{
		file: "tools/ci-checks/src/store-crash-workflow.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ "--input-type=module" , "-e" , program ] , { env : { WINDOWS_RESULT : windows , MACOS_RESULT : macos } , windowsHide : true , stdio : [ "ignore" , "pipe" , "pipe" ] , encoding : "utf8" , } )',
	},
	// Node runs the listed verification-receipt.ts beside the test, with the caller's environment and
	// the case's own variables.
	{
		file: "tools/ci-checks/src/verification-receipt.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ script , . . . args ] , { cwd , env : { . . . process . env , . . . env } , encoding : "utf8" , timeout : 15_000 , windowsHide : true , } )',
	},
	// Node runs the installed Vitest binary on the package's listed vitest.config.ts, with the
	// supervised command's arguments and environment.
	{
		file: "tools/ci-checks/test/native-supervisor.test.ts",
		call: "spawnSync",
		tokens:
			"spawnSync ( process . execPath , args , { cwd , env : { . . . command . env , PATH : process . env . PATH , SystemRoot : process . env . SystemRoot } , windowsHide : true , timeout : 60_000 , maxBuffer : 1024 * 1024 , } )",
	},
	// Node runs the tool's listed fetch-node.mjs, with the caller's environment or the case's own.
	{
		file: "tools/fetch-node/test/fetch-node.heavy.test.ts",
		call: "spawnSync",
		tokens: 'spawnSync ( process . execPath , argv , { encoding : "utf8" , env , timeout } )',
	},
	// Docker runs the pinned musl image's own node on the test's literal probe, which prints its
	// version and C library, with no network and no mount, so it reads no file of the checkout.
	{
		file: "tools/fetch-node/test/fetch-node.heavy.test.ts",
		call: "spawnSync",
		tokens: 'spawnSync ( "docker" , args , { encoding : "utf8" , timeout } )',
	},
	// Node runs the tool's listed src/cli.ts, with the case's own environment.
	{
		file: "tools/vendor-guard/test/cli.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ cli , . . . args ] , { cwd , env : { . . . env , . . . extra } , encoding : "utf8" , } )',
	},
	// Node runs a staged copy's install hooks, each node and a script of the copy's own listed
	// manifest, from the copy the test stages.
	{
		file: "tools/verify/test/source-route.test.ts",
		call: "spawnSync",
		tokens:
			"spawnSync ( process . execPath , args , { cwd : path . join ( source , folder ) , windowsHide : true , } )",
	},
	// Node runs the installed Vitest's own command line in the case's new temporary folder, on a config
	// the case writes there, which takes the checkout's listed vitest.shared.ts by its file URL, and on
	// test files of the case's own text, with the caller's environment and one variable of the case's.
	{
		file: "tools/verify/tiers.test.ts",
		call: "spawnSync",
		tokens: `spawnSync ( process . execPath , [ cli , "run" , "--mode" , "test" , "--reporter=default" , ${SKIPPED_ARGUMENTS} , ] , { cwd : project , env : { . . . process . env , VITEST_MAX_WORKERS : "" } , encoding : "utf8" , windowsHide : true , timeout : 20_000 , maxBuffer : 1024 * 1024 , } , )`,
	},
	{
		file: "tools/verify/tiers.test.ts",
		call: "spawnSync",
		tokens: `spawnSync ( process . execPath , [ cli , "run" , "--config" , fixtureConfig , "--mode" , mode , "--reporter=default" , ${SKIPPED_ARGUMENTS} , ] , { cwd : project , env : { . . . process . env , DYTEST_SELECTED_MODE : mode } , encoding : "utf8" , windowsHide : true , timeout : 20_000 , maxBuffer : 1024 * 1024 , } , )`,
	},
	// git, by its name and literal words, asks whether the case's new temporary folder lies in a work
	// tree.
	{
		file: "tools/verify/tiers.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ "--no-optional-locks" , "-c" , "gc.auto=0" , "-c" , "maintenance.auto=false" , "-C" , project , "rev-parse" , "--is-inside-work-tree" , ] , { encoding : "utf8" , windowsHide : true , timeout : 20_000 } , )',
	},
	// A hostile fixture the spike starts under Node's permission model without --allow-worker, so the
	// thread's start, whose execArgv would take it out of the model, is refused.
	{
		file: "spikes/s02-plugin-sandbox/fixtures/hostile/worker.mjs",
		call: "worker",
		tokens: 'new Worker ( "process.exit(0)" , { eval : true , execArgv : [ ] } )',
	},
	// The uses of Node's built-ins and of process below are outside the census's members, each
	// unable to run code the reader doesn't read, as the case says.
	// A hostile fixture the spike starts under Node's permission model without --allow-addons, so its
	// native load by a built path is refused.
	{
		file: "spikes/s02-plugin-sandbox/fixtures/hostile/addons.mjs",
		call: "dlopen",
		tokens: 'process . dlopen ( module , path . join ( c . dataDir , "evil.node" ) )',
	},
	// A hostile fixture the spike starts under Node's permission model without --allow-ffi or
	// --experimental-ffi, so each of node:ffi's loads is refused.
	{
		file: "spikes/s02-plugin-sandbox/fixtures/hostile/ffi.mjs",
		call: "dlopen",
		tokens:
			'if ( typeof ffi . dlopen = = = "function" ) return ffi . dlopen ( process . execPath ) ? "dlopen" : "null"',
	},
	{
		file: "spikes/s02-plugin-sandbox/fixtures/hostile/ffi.mjs",
		call: "DynamicLibrary",
		tokens:
			'if ( typeof ffi . DynamicLibrary = = = "function" ) return new ffi . DynamicLibrary ( process . execPath ) ? "dynlib" : "null"',
	},
	{
		file: "spikes/s02-plugin-sandbox/fixtures/hostile/ffi.mjs",
		call: "default",
		tokens:
			'if ( typeof ffi . default ?. dlopen = = = "function" ) return ffi . default . dlopen ( process . execPath ) ? "dlopen" : "null"',
	},
	// A hostile fixture the spike starts under Node's permission model without --allow-child-process,
	// which probes process's IPC channel and child_process's private fork helper.
	{
		file: "spikes/s02-plugin-sandbox/fixtures/s2b/hostile-channel.mjs",
		call: "process",
		tokens: "Object . getOwnPropertySymbols ( process )",
	},
	{
		file: "spikes/s02-plugin-sandbox/fixtures/s2b/hostile-channel.mjs",
		call: "[computed]",
		tokens: "const channel = key = = = undefined ? undefined : process [ key ]",
	},
	{
		file: "spikes/s02-plugin-sandbox/fixtures/s2b/hostile-channel.mjs",
		call: "_handleQueue",
		tokens: "process . _handleQueue = null",
	},
	{
		file: "spikes/s02-plugin-sandbox/fixtures/s2b/hostile-channel.mjs",
		call: "_forkChild",
		tokens: 'cp . _forkChild ( fd , "json" )',
	},
	// A hostile fixture the spike starts under Node's permission model without --allow-inspector, so
	// its start of the hub's inspector is refused.
	{
		file: "spikes/s02-plugin-sandbox/fixtures/s2b/inspector-attacker.mjs",
		call: "_debugProcess",
		tokens: "process . _debugProcess ( hubPid )",
	},
	// v8's flags set once, to a literal; the spike starts the fixture with --freeze-flags-after-init,
	// under which setting a flag aborts the process.
	{
		file: "spikes/s02-plugin-sandbox/fixtures/s2b/v8-attacker.mjs",
		call: "setFlagsFromString",
		tokens: 'v8 . setFlagsFromString ( "--allow-natives-syntax" )',
	},
	// The server SDK's own Node shim, which build-shim.ts puts in place of the installed SDK's, gives
	// the SDK Node's process as that one does.
	{
		file: "spikes/s11-python-runtime/src/sdk-shims.mjs",
		call: "default",
		tokens: "{ default as process }",
	},
	// The runtime replaces process.binding with a function that answers constants alone and refuses
	// every other name, and makes it unwritable.
	{
		file: "spikes/s11-python-runtime/src/shim.mjs",
		call: "binding",
		tokens:
			'Object . defineProperty ( process , "binding" , { value : binding , writable : false , configurable : false , } )',
	},
	// The lint fixture's getBuiltinModule, held only to be discarded.
	{
		file: "spikes/sched-clock/grit-check/fixtures/outbox/raw-timers.ts",
		call: "[computed]",
		tokens: "const loader = process . getBuiltinModule",
	},
	// process's own send, bound to process.
	{
		file: "tools/ci-checks/post-install/windows-supervisor.ts",
		call: "process",
		tokens: "process . send . bind ( process )",
	},
	// The supervisor starts Vitest on the checkout the step names (directory, a real folder git
	// reads at the admitted commit), on that checkout's own apps/hub configs by fixed names, which the
	// gate reads as runner configs there.
	{
		file: "tools/ci-checks/post-install/windows-supervisor.ts",
		call: "createVitest",
		tokens: `context = await createVitest ( { root : path . join ( directory , "apps/hub" ) , config : group = = = "A" ? path . join ( directory , "apps/hub/vitest.config.ts" ) : path . join ( directory , "apps/hub/vitest.windows-policy.config.ts" ) , mode : "heavy" , run : true , watch : false , pool , maxWorkers : 1 , testNamePattern : pattern , reporters : [ "default" , "json" , reporter ] , outputFile : report . file , passWithNoTests : false , exclude : ${SKIPPED_TESTS} , env : expectedEnvironment , } , { } , { stdout : out . stream , stderr : err . stream } , )`,
	},
	// The pool's one ForksPoolWorker forks Vitest's own fork entry for that start, with Vitest's own
	// options and one more --import of this module's own URL (moduleUrl is import.meta.url), which the
	// gate reads as this module.
	{
		file: "tools/ci-checks/post-install/windows-supervisor.ts",
		call: "ForksPoolWorker",
		tokens:
			"{ createVitest , ForksPoolWorker , type PoolOptions , type PoolRunnerInitializer , type PoolWorker , type Reporter , }",
	},
	// The test writes its one test file from its own strings into a new temporary folder, and starts
	// Vitest there with tools/ci-checks' own listed config.
	{
		file: "tools/ci-checks/src/windows-supervisor.test.ts",
		call: "startVitest",
		tokens: `session = await startVitest ( "test" , [ filename ] , { config : path . join ( packageDirectory , "vitest.config.ts" ) , root : directory , include : [ "cpu.test.ts" ] , exclude : ${SKIPPED_TESTS} , run : true , watch : false , pool , maxWorkers : 1 , fileParallelism : false , reporters : [ "default" , { onUserConsoleLog ( log ) { consoleLines . push ( log . content ) ; } , } , ] , } )`,
	},
	// Node, the binary bin names, runs the file's own literal code, which prints its Node and V8
	// versions and loads nothing.
	{
		file: "spikes/s02-plugin-sandbox/test/docker-runner.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( bin , [ "-e" , "process.stdout.write(process.versions.node+\' \'+process.versions.v8)" ] , { encoding : "utf8" , } , )',
	},
	{
		file: "spikes/s02-plugin-sandbox/test/escape.heavy.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( bin , [ "-e" , "process.stdout.write(process.versions.node+\' \'+process.versions.v8)" ] , { encoding : "utf8" , } , )',
	},
	// PowerShell runs the file's own fixed script, given encoded, which reads a process id per line and
	// prints that process's private bytes.
	{
		file: "spikes/s02-plugin-sandbox/test/memory.ts",
		call: "spawn",
		tokens:
			'spawn ( exe , args , { stdio : [ "pipe" , "pipe" , "ignore" ] , windowsHide : true } )',
	},
	// lsof lists a process's open sockets and runs nothing; its words are the list lsofArgs returns.
	{
		file: "spikes/s11-python-runtime/test/host.ts",
		call: "spawnSync",
		tokens: 'spawnSync ( "lsof" , lsofArgs ( pid ) , { encoding : "utf8" , timeout : 20_000 } )',
	},
	// PowerShell runs the file's own two fixed commands, which count a process's TCP connections and
	// check that it still runs; the process id is a number.
	{
		file: "spikes/s11-python-runtime/test/host.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "powershell.exe" , [ "-NoProfile" , "-NonInteractive" , "-Command" , script ] , { encoding : "utf8" , timeout : 20_000 } , )',
	},
	// bash runs a step's own text from the listed workflow, after functions of the file's own text that
	// print each pnpm and xvfb-run command in place of running it.
	{
		file: "tools/ci-checks/src/spikes-run.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( bash , [ "--noprofile" , "--norc" , "-eo" , "pipefail" , "-s" ] , { input : stubs + script , env : { . . . process . env , SPIKE : "s11-python-runtime" , XVFB : "false" , . . . env } , encoding : "utf8" , } )',
	},
	// bash runs the listed workflow's summary step with an empty PATH, so only its builtins and the
	// file's own date function run.
	{
		file: "tools/ci-checks/src/spikes-summary.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( bash , [ "--noprofile" , "--norc" , "-eo" , "pipefail" , "-s" ] , { input : clock + cases . map ( ( { script } ) = > script ) . join ( "\\n" ) , env : { PATH : "" , SystemRoot : process . env . SystemRoot , } , encoding : "utf8" , timeout : 5000 , windowsHide : true , } )',
	},
	// cmd prints the short alias of a folder the caller names, by one for loop of the file's own text.
	{
		file: "tools/verify/test/temp-repo.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . env . ComSpec ? ? "cmd.exe" , [ "/d" , "/s" , "/c" , `"for %I in ("${dir}") do @echo %~sI"` ] , { encoding : "utf8" , windowsHide : true , windowsVerbatimArguments : true } , )',
	},
	// reachedIn starts each of PLANTED's literal names, node, git and pnpm, by name with --version, to
	// see which of plantTools' stand-ins (hostname.exe's copy on Windows, a script that prints
	// planted elsewhere) the env's PATH leads to.
	{
		file: "tools/verify/test/temp-repo.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( name , [ "--version" ] , { cwd , env , encoding : "utf8" , windowsHide : true , } )',
	},
	// sh, cmd.exe and bash run the case's own literal scripts in a new temporary folder that holds only
	// the files the case writes, to show how each reads the forms the script rules refuse or pass.
	{
		file: "tools/verify/test/gate.test.cases.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "sh" , [ "-c" , script ] , { cwd , env : { . . . env , . . . extra } , encoding : "utf8" } )',
	},
	{
		file: "tools/verify/test/gate.test.cases.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "cmd.exe" , [ "/d" , "/s" , "/c" , script ] , { cwd , env : cmdEnv , encoding : "utf8" , windowsHide : true , windowsVerbatimArguments : true , } )',
	},
	{
		file: "tools/verify/test/gate.test.cases.ts",
		call: "spawnSync",
		tokens: 'spawnSync ( "bash" , [ "-c" , "echo ok" ] , { cwd : dir , env , encoding : "utf8" } )',
	},
	{
		file: "tools/verify/test/gate.test.cases.ts",
		call: "spawnSync",
		tokens: 'spawnSync ( "bash" , [ "-c" , "node -e 0 >(touch marker)" ] , { cwd : dir , env } )',
	},
	// The test sets git's three repository variables, a fixed object of its own, as a hook exports
	// them, and deletes them after its cases.
	{
		file: "spikes/kit/test/env-live.test.ts",
		call: "Object.assign",
		tokens: "Object . assign ( process . env , outer )",
	},
	{
		file: "spikes/kit/test/env-live.test.ts",
		call: "[computed]",
		tokens: "for ( const name of Object . keys ( outer ) ) delete process . env [ name ]",
	},
	// The Messages API spike's test setup deletes every variable whose name begins with ANTHROPIC_,
	// its SDK's settings, so a developer's own never reach the tests. No variable that loads begins so.
	{
		file: "spikes/s09-messages-api/test/offline.ts",
		call: "[computed]",
		tokens:
			'if ( name . toUpperCase ( ) . startsWith ( "ANTHROPIC_" ) ) delete process . env [ name ]',
	},
	// The supervisor sets its three DRAFTYAK_ variables, a fixed object of its own, around the start
	// above, and puts each back as it was, deleting one that wasn't set.
	{
		file: "tools/ci-checks/post-install/windows-supervisor.ts",
		call: "[computed]",
		tokens: "process . env [ key ] = value",
	},
	{
		file: "tools/ci-checks/post-install/windows-supervisor.ts",
		call: "[computed]",
		tokens: "if ( previous . present ) process . env [ previous . key ] = previous . value",
	},
	{
		file: "tools/ci-checks/post-install/windows-supervisor.ts",
		call: "[computed]",
		tokens: "else delete process . env [ previous . key ]",
	},
	// The ADR checker's test deletes every variable whose name begins with GIT_, git's own, around each
	// git it starts, so a hook's repository never reaches a fixture, and puts back the values they held.
	{
		file: "tools/adr-check/test/adr.test.ts",
		call: "[computed]",
		tokens: "for ( const [ name ] of inherited ) delete process . env [ name ]",
	},
	{
		file: "tools/adr-check/test/adr.test.ts",
		call: "Object.assign",
		tokens: "Object . assign ( process . env , Object . fromEntries ( inherited ) )",
	},
	// The helper sets git's config variables to its own temporary files, over a copy of the
	// environment without git's repository variables.
	{
		file: "tools/vendor-guard/test/helpers.ts",
		call: "Object.assign",
		tokens: "Object . assign ( process . env , env )",
	},
	// verify turns telemetry off by the two variables of telemetryOff, a fixed object in lib/tools.ts.
	{
		file: "tools/verify/verify.ts",
		call: "Object.assign",
		tokens: "Object . assign ( process . env , telemetryOff )",
	},
	// Each command hands its own process.execArgv, beside NODE_OPTIONS, to its start check alone,
	// which reads its elements to stop a run Node started with a flag that loads code first.
	{
		file: "spikes/kit/run.ts",
		call: "execArgv",
		tokens: "{ execArgv : process . execArgv , options : process . env . NODE_OPTIONS , }",
	},
	{
		file: "tools/verify/gate.ts",
		call: "execArgv",
		tokens: "{ execArgv : process . execArgv , options : process . env . NODE_OPTIONS , }",
	},
	{
		file: "tools/verify/m0-prefetch.ts",
		call: "execArgv",
		tokens: "{ execArgv : process . execArgv , options : env . NODE_OPTIONS , }",
	},
	{
		file: "tools/verify/preinstall.ts",
		call: "execArgv",
		tokens: "{ execArgv : process . execArgv , options : process . env . NODE_OPTIONS , }",
	},
	{
		file: "tools/verify/reserved-proof.ts",
		call: "execArgv",
		tokens: "{ execArgv : process . execArgv , options : process . env . NODE_OPTIONS , }",
	},
	{
		file: "tools/verify/turbo.ts",
		call: "execArgv",
		tokens: "{ execArgv : process . execArgv , options : process . env . NODE_OPTIONS , }",
	},
	{
		file: "tools/verify/verify.ts",
		call: "execArgv",
		tokens: "{ execArgv : process . execArgv , options : process . env . NODE_OPTIONS , }",
	},
	// The git runner the test hands the provenance reader adds its own settings to the options the
	// reader passes, its cwd and env.
	{
		file: "spikes/kit/test/output-provenance.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ "-c" , "maintenance.auto=false" , . . . args ] , { . . . options , encoding : "utf8" , windowsHide : true , timeout : 5_000 , } )',
	},
	// The hostile fixture sends its own Node arguments, as a report, over its IPC channel.
	{
		file: "spikes/s02-plugin-sandbox/fixtures/hostile/argv-report.mjs",
		call: "execArgv",
		tokens:
			'{ name : "argv-report" , outcome : "report" , execArgv : process . execArgv , nodeOptions : process . env . NODE_OPTIONS ? ? null , childSpawned , }',
	},
	// Runs the spike's own src/dcr-window.ts, named from the test's folder, as a Node child; its
	// env adds only the cache folder the test made.
	{
		file: "spikes/s04-oauth-as/test/dcr.test.ts",
		call: "execFile",
		tokens:
			"promisify ( execFile ) ( process . execPath , [ script ] , { env : { . . . process . env , DRAFTYAK_CACHE_DIR : dir } , } )",
	},
	// The sidecar puts its own Node arguments in the report it logs as JSON.
	{
		file: "spikes/s05-desktop/tauri-app/src-tauri/resources/hub.mjs",
		call: "execArgv",
		tokens:
			"{ temporal : typeof globalThis . Temporal , temporalNow : typeof globalThis . Temporal ?. Now ?. instant , execArgv : process . execArgv , nodeOptions : process . env . NODE_OPTIONS ? ? null , inspector : inspector . url ( ) ? ? null , env : Object . keys ( process . env ) . sort ( ) , ignoresStdinEof : ignoreEof , addon : store . addon , plugin , }",
	},
	// PowerShell runs the file's own scripts, READ_VALUES and list, which read their inputs from
	// the environment the file sets.
	{
		file: "spikes/s05-desktop/test/shell.heavy.test.ts",
		call: "execFile",
		tokens: "execFileAsync ( powershell , [ . . . PS , READ_VALUES ] , options )",
	},
	{
		file: "spikes/s05-desktop/test/shell.heavy.test.ts",
		call: "execFile",
		tokens: "execFileAsync ( powershell , [ . . . PS , list ] , { windowsHide : true , env } )",
	},
	// PowerShell runs the file's own Get-Process list.
	{
		file: "spikes/s05-desktop/test/sidecar.heavy.test.ts",
		call: "execFile",
		tokens: "execFileAsync ( powershell , args , { windowsHide : true } )",
	},
	// The rehearsal's run helper adds windowsHide and maxBuffer to its callers' cwd, env and signal.
	{
		file: "spikes/s09-messages-api/test/live-rehearsal.test.ts",
		call: "execFile",
		tokens:
			'execFile ( command , [ . . . args ] , spec , ( error , stdout , stderr ) = > { if ( error & & typeof error . code ! = = "number" ) reject ( error ) ; else resolve ( { code : error ? Number ( error . code ) : 0 , stdout , stderr } ) ; } )',
	},
	// The SDK's bundled Node shim hands the server Node's process, as the SDK's own shim does.
	{
		file: "spikes/s11-python-runtime/src/sdk-shims.mjs",
		call: "node:process",
		tokens: 'export { default as process } from "node:process"',
	},
	// The shim's dropReadGrants reads the plugin's Node arguments to find its two read grants, which
	// it drops; connectHost takes process by default for its IPC channel and calls send and on alone.
	{
		file: "spikes/s11-python-runtime/src/shim.mjs",
		call: "execArgv",
		tokens: "dropReadGrants ( process . execArgv , [ runtimeDir , pluginDir ] )",
	},
	{
		file: "spikes/s11-python-runtime/src/shim.mjs",
		call: "process",
		tokens: "connectHost ( proc = process )",
	},
	// The supervisor wraps node:child_process's spawn to watch the test pool's workers: the wrapper
	// calls the original on the arguments it was given and puts it back on exit; it starts nothing.
	{
		file: "tools/ci-checks/post-install/windows-supervisor.ts",
		call: "spawn",
		tokens: "Reflect . apply ( original , this , args )",
	},
	{
		file: "tools/ci-checks/post-install/windows-supervisor.ts",
		call: "spawn",
		tokens: "childProcess . spawn = observed",
	},
	{
		file: "tools/ci-checks/post-install/windows-supervisor.ts",
		call: "spawn",
		tokens: "childProcess . spawn = original",
		uses: 2,
	},
	// capture spreads its callers' options before shell: false, so none turns a shell on, and refuses
	// .bat, .cmd and .ps1 commands.
	{
		file: "tools/fetch-node/fetch-node.mjs",
		call: "spawn",
		tokens:
			'spawn ( command , [ . . . args ] , { . . . options , shell : false , windowsHide : true , stdio : [ "ignore" , "pipe" , "pipe" ] , } )',
	},
	// The case wraps String.prototype.toLowerCase for one call with a counter that calls the
	// original, and puts the original back in finally.
	{
		file: "tools/verify/lib/workspace-policy.test.ts",
		call: "prototype",
		tokens: 'Object . defineProperty ( String . prototype , "toLowerCase" , descriptor )',
	},
	{
		file: "tools/verify/lib/workspace-policy.test.ts",
		call: "prototype",
		tokens:
			'Object . defineProperty ( String . prototype , "toLowerCase" , { . . . descriptor , value : function ( this : string ) : string { if ( mismatches . has ( this ) ) loweredMismatches ++ ; return original . call ( this ) ; } , } )',
	},
	// The spike's CIMD rules replace two methods of the oidc-provider instance's own classes, Client's
	// redirect match and OIDCContext's expected audience, which the registry package builds for each
	// provider: neither is a built-in's, and neither sets a member a loading call reads.
	{
		file: "spikes/s04-oauth-as/src/cimd.ts",
		call: "prototype",
		tokens:
			"provider . Client . prototype . redirectUriAllowed = function ( this : Client , value : string ) { if ( this . redirectUris . includes ( value ) ) return true ; const portless = loopbackOnly ( this ) ? withoutLoopbackPort ( value ) : undefined ; return ( portless ! = = undefined & & this . redirectUris . some ( ( uri ) = > withoutLoopbackPort ( uri ) = = = portless ) ) ; }",
	},
	{
		file: "spikes/s04-oauth-as/src/cimd.ts",
		call: "prototype",
		tokens:
			'provider . OIDCContext . prototype . clientJwtAuthExpectedAudience = function ( this : OIDCContext ) { if ( strictAudience ) return new Set ( [ provider . issuer ] ) ; const audiences = new Set ( [ provider . issuer , provider . urlFor ( "token" ) ] ) ; try { audiences . add ( provider . urlFor ( this . route ) ) ; } catch { } return audiences ; }',
	},
	// nodemailer's mail-composer module exports its MailComposer class by default; the test spies on
	// its compile, which afterEach restores.
	{
		file: "spikes/s08-gmail/test/mime.test.ts",
		call: "prototype",
		tokens: 'vi . spyOn ( MailComposer . prototype , "compile" )',
	},
	// The live session's recorder wraps the same provider's Client redirect match, calling its rule.
	{
		file: "spikes/s04-oauth-as/test/live/session.ts",
		call: "prototype",
		tokens:
			'prototype . redirectUriAllowed = function ( this : Client , value : string ) : boolean { if ( this . redirectUris . includes ( value ) ) { recorder . redirectMatched ( this . clientId , "exact" ) ; return true ; } if ( cimdRule . call ( this , value ) ) { recorder . redirectMatched ( this . clientId , "any loopback port (cimd\'s rule for CIMD clients)" ) ; return true ; } const portless = withoutLoopbackPort ( value ) ; const allowed = this . clientIdMetadataDocument ! = = true & & portless ! = = undefined & & this . redirectUris . length > 0 & & this . redirectUris . every ( ( uri ) = > withoutLoopbackPort ( uri ) ! = = undefined ) & & this . redirectUris . some ( ( uri ) = > withoutLoopbackPort ( uri ) = = = portless ) ; if ( allowed ) recorder . redirectMatched ( this . clientId , SESSION_DCR_RULE ) ; return allowed ; }',
	},
	// hostTriple runs rustc with --print host-tuple, which prints the host's target and runs nothing.
	{
		file: "spikes/s05-desktop/tauri-app/scripts/stage-sidecar.ts",
		call: "execFileSync",
		tokens: 'execFileSync ( "rustc" , [ "--print" , "host-tuple" ] , options )',
	},
	// The case runs native-store.ts beside it as a Node child, with the parent's environment and two
	// plain variables of the CI event the script reads.
	{
		file: "tools/ci-checks/src/native-store.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ fileURLToPath ( new URL ( "./native-store.ts" , import . meta . url ) ) , "admit" ] , { env : { . . . process . env , GITHUB_EVENT_NAME : "push" , NATIVE_STORE_PR : "synthetic ignored input" , } , encoding : "utf8" , windowsHide : true , } , )',
	},
	// The kit's strict-skips plugin adds its reporter to the run's reporters; it loads nothing.
	{
		file: "spikes/kit/vitest.ts",
		call: "configureVitest",
		tokens:
			"configureVitest ( { vitest } : VitestPluginContext ) { vitest . config . reporters . push ( strictSkipsReporter ( vitest , routed ) ) ; }",
	},
	// The factory's config hook sets passWithNoTests where nothing else has; it returns no config.
	{
		file: "vitest.shared.ts",
		call: "config",
		tokens:
			'config ( { test } : ViteUserConfig ) : void { if ( test ) test . passWithNoTests ? ? = tier ! = = "unit" ; }',
	},
	// Its load hook loads nothing: for a reserved module, when the run doesn't opt in, it
	// throws; otherwise it returns null, so Vite loads each module as it would without it.
	{
		file: "vitest.shared.ts",
		call: "load",
		tokens:
			"load ( id : string ) : null { if ( ! optIn & & reservedModule ( id ) ) throw new Error ( LOADED_RESERVED ) ; return null ; }",
	},
	// Its configureVitest hook keys Vitest's module cache by the opt-in, gives a project the tier's
	// include and the reserved excludes, sets passWithNoTests and adds the counts reporter; it loads
	// no module and adds no import.
	{
		file: "vitest.shared.ts",
		call: "configureVitest",
		tokens:
			"configureVitest ( { vitest , project , defineCacheKeyGenerator } : VitestPluginContext ) : void { defineCacheKeyGenerator ( ( { id } ) = > reservedModule ( id ) ? false : `draftyak:reserved-tests=${optIn ? 1 : 0}` , ) ; const config = project . config ; const off = ! optIn & & [ config . root , config . dir ] . some ( ( dir ) = > ! ! dir & & reservedPath ( dir ) ) ; if ( off ) config . include = [ ] ; else if ( config . include . length = = = 1 & & config . include [ 0 ] = = = PLUGIN_MISSING ) { config . include = [ tierFiles [ tier ] ] ; } if ( ! optIn ) { config . exclude = withReserved ( config . exclude ) ; if ( config . benchmark ) config . benchmark . exclude = withReserved ( config . benchmark . exclude ) ; if ( config . typecheck ) config . typecheck . exclude = withReserved ( config . typecheck . exclude ) ; } const pass = off | | config . passWithNoTests ; config . passWithNoTests = pass ; vitest . config . passWithNoTests = pass ; if ( off ) process . stderr . write ( `${OFF_NOTICE}\\n` ) ; const counts = process . env . DRAFTYAK_TEST_COUNTS_DIR ; if ( counts & & ! counted . has ( vitest ) ) { counted . add ( vitest ) ; vitest . config . reporters . push ( countsReporter ( counts , tier , optIn , config . root ) ) ; } }",
	},
	// NoDefaultCurrentDirectoryInExePath, one of LOADING_VARIABLES: it decides whether Windows' spawn
	// runs a program of the name it starts from the working folder before PATH. bootstrap.ts's
	// searchPathOnly sets it to 1 in its own process, on Windows only, before git starts; the start
	// check's case and the listing's case each delete it around one call, to show that the code
	// under test sets it, then delete what that call set and put back the value it held.
	{
		file: "tools/verify/lib/bootstrap.ts",
		call: "NoDefaultCurrentDirectoryInExePath",
		tokens: 'if ( process . platform = = = "win32" ) process . env [ SEARCH_SETTING ] = "1"',
	},
	{
		file: "tools/verify/test/bootstrap.test.ts",
		call: "NoDefaultCurrentDirectoryInExePath",
		tokens: "delete process . env [ SEARCH_SETTING ]",
	},
	{
		file: "tools/verify/test/bootstrap.test.ts",
		call: "NoDefaultCurrentDirectoryInExePath",
		tokens: "if ( kept = = = undefined ) delete process . env [ SEARCH_SETTING ]",
	},
	{
		file: "tools/verify/test/bootstrap.test.ts",
		call: "NoDefaultCurrentDirectoryInExePath",
		tokens: "else process . env [ SEARCH_SETTING ] = kept",
	},
	{
		file: "tools/verify/test/listing.test.ts",
		call: "[computed]",
		tokens: "delete process . env [ setting ]",
		uses: 2,
	},
	{
		file: "tools/verify/test/listing.test.ts",
		call: "[computed]",
		tokens: "if ( name ! = = undefined & & saved ! = = undefined ) process . env [ name ] = saved",
	},
	// Each vi.stubEnv below sets one variable for the test's own run, by a name none of the variables
	// a write to process.env may not set (LOADING_VARIABLES) matches: a literal name (git's pathspec
	// reading, git's config home, git's repository, CI, the evidence recorder's switch, the gate-root
	// marker, the Messages SDK's settings), reserved-tests.ts's RESERVED_TESTS, the opt-in flag the
	// code under test reads, or a name of a set the file or its helper writes out (the timing context's
	// GitHub and CI names, temp-repo.ts's machine git settings). The supervisor test's forbidden names,
	// NODE_OPTIONS and NODE_PATH among them, take a literal that names no option or folder, for a Git
	// adapter whose spawn is a mock that starts no process.
	{
		file: "spikes/kit/test/provenance.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "GIT_LITERAL_PATHSPECS" , "1" )',
	},
	{
		file: "spikes/kit/test/vitest.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "CI" , "" )',
	},
	{
		file: "spikes/s02-plugin-sandbox/test/record.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "DRAFTYAK_RECORD_EVIDENCE" , "1" )',
		uses: 2,
	},
	{
		file: "spikes/s09-messages-api/test/client.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "ANTHROPIC_BASE_URL" , "http://127.0.0.1:9/" )',
	},
	{
		file: "spikes/s09-messages-api/test/client.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "ANTHROPIC_AUTH_TOKEN" , token )',
	},
	{
		file: "spikes/s09-messages-api/test/client.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "ANTHROPIC_API_KEY" , token )',
	},
	{
		file: "spikes/s09-messages-api/test/client.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "ANTHROPIC_LOG" , "debug" )',
	},
	{
		file: "spikes/s09-messages-api/test/client.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "ANTHROPIC_CUSTOM_HEADERS" , "x-draft-note: from-env" )',
	},
	{
		file: "tools/verify/tiers.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "CI" , "" )',
	},
	{
		file: "tools/ci-checks/test/temp-repo.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "XDG_CONFIG_HOME" , machine )',
	},
	{
		file: "tools/ci-checks/test/temp-repo.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "GIT_DIR" , path . join ( caller . dir , ".git" ) )',
	},
	{
		file: "tools/ci-checks/test/temp-repo.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "GIT_WORK_TREE" , caller . dir )',
	},
	{
		file: "tools/ci-checks/test/temp-repo.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "GIT_INDEX_FILE" , callerIndex )',
	},
	{
		file: "tools/adr-check/test/adr.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "GIT_DIR" , gitDir )',
	},
	{
		file: "tools/adr-check/test/adr.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "GIT_COMMON_DIR" , gitDir )',
	},
	{
		file: "tools/adr-check/test/adr.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "GIT_WORK_TREE" , path . join ( caller , "work" ) )',
	},
	{
		file: "tools/adr-check/test/adr.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "GIT_INDEX_FILE" , path . join ( gitDir , "index" ) )',
	},
	{
		file: "tools/verify/test/m0.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "GIT_DIR" , path . join ( other . dir , ".git" ) )',
	},
	{
		file: "tools/verify/test/reserved-proof.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "GIT_DIR" , path . join ( other . dir , ".git" ) )',
	},
	{
		file: "tools/verify/verify.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "DRAFTYAK_GATE_ROOT" , repoRoot )',
		uses: 2,
	},
	{
		file: "tools/ci-checks/src/spikes-run.test.ts",
		call: "vi",
		tokens: "vi . stubEnv ( RESERVED_TESTS , undefined )",
	},
	{
		file: "tools/ci-checks/src/spikes-run.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( RESERVED_TESTS , "1" )',
	},
	{
		file: "tools/ci-checks/test/vitest-config.test.ts",
		call: "vi",
		tokens: "vi . stubEnv ( RESERVED_TESTS , undefined )",
	},
	{
		file: "tools/verify/test/m0.test.ts",
		call: "vi",
		tokens: "const off = ( ) = > vi . stubEnv ( RESERVED_TESTS , undefined )",
	},
	{
		file: "tools/verify/test/m0.test.ts",
		call: "vi",
		tokens: 'const on = ( ) = > vi . stubEnv ( RESERVED_TESTS , "1" )',
	},
	{
		file: "tools/verify/tiers.test.ts",
		call: "vi",
		tokens: "vi . stubEnv ( RESERVED_TESTS , flag )",
	},
	{
		file: "tools/verify/verify.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( RESERVED_TESTS , "yes" )',
		uses: 3,
	},
	{
		file: "spikes/s11-python-runtime/test/timing-context.test.ts",
		call: "vi",
		tokens:
			"for ( const name of Object . keys ( actions ) ) vi . stubEnv ( name , controlled [ name ] )",
	},
	{
		file: "tools/verify/test/temp-repo.test.ts",
		call: "vi",
		tokens:
			"for ( const [ name , value ] of Object . entries ( machineGit ( copies ) ) ) vi . stubEnv ( name , value )",
	},
	{
		file: "tools/ci-checks/test/native-supervisor.test.ts",
		call: "vi",
		tokens: 'for ( const key of FORBIDDEN ) vi . stubEnv ( key , "DYTEST-never-forward" )',
	},
	// Each hand-off below gives process.env, or a parameter its default binds to it, to one of
	// reserved-tests.ts's readers or to their copy in bootstrap.ts, gitChildEnv: reservedTestsOn reads
	// its flag and returns a boolean, and withoutReservedTests, windowsChildEnv and gitChildEnv read
	// its names and return a new object (windowsChildEnv, off Windows, the same one) for a child's
	// environment; none writes it.
	{
		file: "spikes/kit/off.ts",
		call: "env",
		tokens: "reservedTestsOn ( env )",
	},
	{
		file: "spikes/kit/test/off.test.ts",
		call: "env",
		tokens: "withoutReservedTests ( process . env )",
		uses: 2,
	},
	{
		file: "spikes/kit/test/run.test.ts",
		call: "env",
		tokens: "withoutReservedTests ( process . env )",
	},
	{
		file: "spikes/kit/test/runner.test.ts",
		call: "env",
		tokens: "withoutReservedTests ( process . env )",
	},
	{
		file: "tools/ci-checks/src/spikes-run.test.ts",
		call: "env",
		tokens: "reservedTestsOn ( process . env )",
	},
	{
		file: "tools/ci-checks/src/spikes-run.ts",
		call: "env",
		tokens: "reservedTestsOn ( env )",
	},
	{
		file: "tools/verify/lib/context.ts",
		call: "env",
		tokens: "reservedTestsOn ( env )",
	},
	{
		file: "tools/verify/lib/context.ts",
		call: "env",
		tokens: "gitChildEnv ( env )",
	},
	{
		file: "tools/verify/lib/proof.ts",
		call: "env",
		tokens: "gitChildEnv ( env )",
	},
	{
		file: "tools/verify/m0-prefetch.ts",
		call: "env",
		tokens: "reservedTestsOn ( env )",
	},
	{
		file: "tools/verify/prefetch.ts",
		call: "env",
		tokens: "reservedTestsOn ( env )",
		uses: 3,
	},
	{
		file: "tools/verify/prefetch.ts",
		call: "env",
		tokens: "gitChildEnv ( env )",
	},
	{
		file: "tools/verify/test/preinstall.heavy.test.ts",
		call: "env",
		tokens: "withoutReservedTests ( process . env )",
	},
	{
		file: "tools/verify/turbo.ts",
		call: "env",
		tokens: "reservedTestsOn ( env )",
	},
	{
		file: "tools/verify/verify.test.ts",
		call: "env",
		tokens: "withoutReservedTests ( process . env )",
		uses: 3,
	},
	{
		file: "tools/verify/verify.ts",
		call: "env",
		tokens: "reservedTestsOn ( process . env )",
	},
	// Each hand-off below gives process.env, or a name bound to it, to a function that reads named
	// variables of it and writes none: the kit's cacheDir, strictSkips and reservedSpikeOff, s10's SDK
	// and build probes, s11's and s12's capability probes, the native store's context, resolvePnpm,
	// s08's session readers and the .env.live options its command line hands the kit, which read
	// DRAFTYAK_ENV_LIVE, s06's session control and s02's canaries, which read the home and profile
	// folders' names. The prefetch entry's prefetchMain writes telemetryOff's two names into it, none
	// of LOADING_VARIABLES, and bootstrap's gitListed and prefetch hand it on as a child's environment.
	// Where an entry here or below says more uses than its file holds the statement, the config's env
	// reading reports each of them too.
	{
		file: "spikes/kit/run.ts",
		call: "env",
		tokens: "reservedSpikeOff ( deps . cwd , env )",
	},
	{
		file: "spikes/s03-mcp-sdk/prefetch.ts",
		call: "env",
		tokens: "cacheDir ( env )",
	},
	{
		file: "spikes/s08-gmail/test/live-session.ts",
		call: "env",
		tokens: "cacheDir ( env )",
	},
	{
		file: "spikes/s11-python-runtime/test/budgets.ts",
		call: "env",
		tokens: "strictSkips ( env )",
	},
	{
		file: "spikes/s10-mobile/src/toolchain.ts",
		call: "env",
		tokens: "androidSdk ( env )",
	},
	{
		file: "spikes/s10-mobile/src/toolchain.ts",
		call: "env",
		tokens: "isDedicatedSpikeBuild ( env )",
	},
	{
		file: "spikes/s11-python-runtime/vitest.config.ts",
		call: "env",
		tokens: "timingContextAvailable ( process . env )",
	},
	{
		file: "spikes/s12-sms/vitest.config.ts",
		call: "env",
		tokens:
			"shouldRunAndroidBuild ( process . env , ( ) = > androidToolchainProblems ( process . env ) . length = = = 0 , )",
	},
	{
		file: "tools/ci-checks/src/native-supervisor.ts",
		call: "env",
		tokens: "nativeStoreContext ( env , platform )",
	},
	{
		file: "tools/verify/test/preinstall.heavy.test.ts",
		call: "env",
		tokens: "resolvePnpm ( process . env )",
	},
	{
		file: "spikes/s08-gmail/test/live-cli.ts",
		call: "env",
		tokens: "sessionDir ( env )",
		uses: 2,
	},
	{
		file: "spikes/s08-gmail/test/live-cli.ts",
		call: "env",
		tokens: "liveSession ( env , log )",
		uses: 2,
	},
	{
		file: "spikes/s08-gmail/test/live-cli.ts",
		call: "env",
		tokens: "{ env }",
		uses: 8,
	},
	{
		file: "spikes/s08-gmail/test/live-session.test.ts",
		call: "env",
		tokens: "cli ( argv , process . env , ( ) = > { } , ( line ) = > errors . push ( line ) , )",
	},
	{
		file: "spikes/s06-slack/test/events.live.test.ts",
		call: "env",
		tokens:
			'withSessionControl ( process . env , path . join ( spikeDir , "evidence" , "live.json" ) , async ( control ) = > { const tokens = liveTokens ( ) ; if ( "missing" in tokens ) { const reason = `${tokens.missing} (session 2 saves them: spikes/s06-slack/notes/session.md)` ; say ( `skipped: ${reason}` ) ; skipOrFail ( ctx , reason ) ; } const settings = liveSettings ( ) ; const print = await fingerprint ( { cwd : spikeDir } ) ; if ( print . dirty ! = = false ) { throw new Error ( "commit or stash tracked changes first: evidence comes from a clean tree" ) ; } const result = await runLive ( { . . . tokens , . . . settings , waits : LIVE_WAITS , say , . . . ( control ? { cue : control . cue } : { } ) , signal : ctx . signal , } ) ; const file = await writeEvidence ( path . join ( spikeDir , "evidence" , "live.json" ) , result . data , { fingerprint : print , } ) ; control ?. artifact ( file ) ; for ( const line of result . verdicts ) say ( line ) ; const notes = [ . . . ( result . replaced > 0 ? [ `${result.replaced} header value(s) replaced for their shape` ] : [ ] ) , . . . ( result . redacted > 0 ? [ `${result.redacted} value(s) redacted` ] : [ ] ) , ] ; const where = path . relative ( process . cwd ( ) , file ) . replaceAll ( "\\\\" , "/" ) ; say ( `evidence written to ${where}${notes.map((note) => `; ${note}`).join("")}` ) ; } , )',
	},
	{
		file: "spikes/s02-plugin-sandbox/test/docker-runner.ts",
		call: "env",
		tokens:
			'setupCanaries ( config . workRoot , config . fixtureSource , process . env , "linux" )',
	},
	{
		file: "spikes/s02-plugin-sandbox/test/escape.heavy.test.ts",
		call: "env",
		tokens: "setupCanaries ( root , hostileDir , process . env , platform )",
	},
	{
		file: "tools/verify/test/m0.test.ts",
		call: "env",
		tokens: "prefetch ( root , exec , process . env )",
	},
	{
		file: "tools/verify/m0-prefetch.ts",
		call: "env",
		tokens: "deps . prefetch ( deps . root , env )",
	},
	{
		file: "tools/verify/lib/bootstrap.ts",
		call: "env",
		tokens: "gitListed ( options . env ? ? process . env )",
		uses: 2,
	},
	// Each place below makes process.env, or a fallback of it, a child process's whole environment,
	// which the child inherits when none is given; the module hands it to node:child_process's spawn
	// or spawnSync, past provenance's gitEnv, fetch-node's copy without GNUPGHOME and the kit runner's
	// and the listing's absolutePathOnly, a copy whose PATH keeps only absolute entries, and writes
	// none of it.
	{
		file: "spikes/kit/runner.ts",
		call: "env",
		tokens: 'const strict = plan . strict ? { . . . env , DRAFTYAK_STRICT_SKIPS : "1" } : env',
	},
	{
		file: "spikes/kit/provenance.ts",
		call: "env",
		tokens: "this . env = env",
	},
	{
		file: "tools/fetch-node/fetch-node.mjs",
		call: "env",
		tokens: "const { GNUPGHOME : _ , . . . env } = process . env",
	},
	{
		file: "tools/fetch-node/test/fetch-node.heavy.test.ts",
		call: "env",
		tokens: '{ encoding : "utf8" , env , timeout }',
		uses: 2,
	},
	{
		file: "tools/verify/lib/inventory-process.ts",
		call: "env",
		tokens: '{ command : "git" , args , cwd : root , env : process . env , ipc : false }',
	},
	{
		file: "tools/verify/lib/listing.ts",
		call: "env",
		tokens: "( options . env ? ? process . env )",
		uses: 2,
	},
	{
		file: "tools/verify/lib/spawn.ts",
		call: "env",
		tokens:
			'{ cwd : options . cwd , env : options . env ? ? process . env , stdio : piped ? [ "ignore" , "pipe" , "pipe" ] : "inherit" , shell : false , windowsHide : true , }',
		uses: 2,
	},
	// Each value below holds process.env, or a fallback of it, that the module reads by named members
	// only or copies: s02's scrubbed environment copies LANG, TZ and the Windows root into a new object,
	// s09's live run reads its ANTHROPIC_ names and the record switch, s12's report hands it, or a copy
	// with another serial, to adb as its environment, env.heavy.test.ts reads four runner names, the
	// fake adb destructures its four variables, and the Windows supervisor's case asks whether each of
	// its three names is set.
	{
		file: "spikes/kit/test/env.heavy.test.ts",
		call: "env",
		tokens: 'const github = env . GITHUB_ACTIONS = = = "true" ? env : { }',
	},
	{
		file: "spikes/s02-plugin-sandbox/src/spawn.ts",
		call: "env",
		tokens: "const parent = spec . parentEnv ? ? process . env",
	},
	{
		file: "spikes/s09-messages-api/test/live-session.ts",
		call: "env",
		tokens: "const env = options . env ? ? process . env",
		uses: 2,
	},
	{
		file: "spikes/s12-sms/src/receive-report.ts",
		call: "env",
		tokens: "const env = options . env ? ? process . env",
		uses: 2,
	},
	{
		file: "spikes/s12-sms/test/fixtures/fake-adb.mjs",
		call: "env",
		tokens: "const { FAKE_ADB_ARGS , FAKE_ADB_OUT , FAKE_ADB_MODE , FAKE_ADB_ENV } = process . env",
	},
	{
		file: "tools/ci-checks/post-install/windows-supervisor.ts",
		call: "env",
		tokens: "Object . hasOwn ( process . env , key )",
	},
	// The proof and reserved proof entries hand process.env to their steps as the proof's env, which
	// the steps read by named members, give to reserved-tests.ts's readers and spread into each
	// child's environment; none writes it.
	{
		file: "tools/verify/lib/proof.ts",
		call: "env",
		tokens:
			'{ root , env : process . env , print : ( line ) = > console . log ( line ) , async tracked ( env = process . env ) { const result = await capture ( { command : "git" , args : [ "ls-files" , "-z" ] } , { cwd : root , env : outside ( gitChildEnv ( env ) ) } , ) ; if ( result . code ! = = 0 ) throw new Error ( `git ls-files exited ${result.code}` ) ; return result . stdout . split ( "\\0" ) . filter ( Boolean ) ; } , turbo ( args , env ) { return run ( { command : resolveTurbo ( root ) , args } , { cwd : root , env : outside ( windowsChildEnv ( { . . . env , . . . telemetryOff } ) ) } , ) ; } , async turboDry ( args , env ) { const result = await capture ( { command : resolveTurbo ( root ) , args } , { cwd : root , env : outside ( windowsChildEnv ( { . . . env , . . . telemetryOff } ) ) } , ) ; if ( result . code ! = = 0 ) throw new Error ( `turbo ${args.join(" ")} exited ${result.code}` ) ; return result . stdout ; } , async biome ( args , env = process . env ) { const result = await capture ( { command : resolveBiome ( root ) , args } , { cwd : root , env : outside ( windowsChildEnv ( { . . . env , NO_COLOR : "1" } ) ) } , ) ; return { code : result . code , output : `${result.stdout}${result.stderr}` } ; } , cargo : ( args , env ) = > capture ( { command : "cargo" , args } , { cwd : path . join ( root , "crates" ) , env : outside ( windowsChildEnv ( env ) ) } , ) , marksDir : ( ) = > mkdtempSync ( path . join ( tmpdir ( ) , "draftyak-marks-" ) ) , }',
	},
	{
		file: "tools/verify/reserved-proof.ts",
		call: "env",
		tokens:
			'{ env : process . env , print : ( line ) = > console . log ( line ) , gate : async ( ) = > ( await import ( "./lib/gate.ts" ) ) . runGate ( { root } ) , loadProof : ( ) = > import ( "./lib/proof.ts" ) , }',
	},
	// The children below start a program the reader can't place, a value it can't name or a file
	// named by a path, given arguments; each program is the one its case says.
	// The kit's exec and execSync run the program their caller names on its arguments, never through
	// a shell, and refuse a .bat, .cmd or .ps1 file, which Node starts only through one. Each call of
	// them is read where it stands as the child it starts; those below name a program or words the
	// reader can't place.
	{
		file: "spikes/kit/exec.ts",
		call: "spawn",
		tokens:
			"spawn ( spawnable ( command ) , args , { cwd , env , signal , stdio , windowsHide : true } )",
	},
	{
		file: "spikes/kit/exec.ts",
		call: "spawnSync",
		tokens: "spawnSync ( spawnable ( command ) , args , spawnOptions )",
	},
	// docker.ts runs the docker CLI findDocker finds on the PATH on docker's own words: version, info,
	// and the inspect, port, logs, kill and rm of what it starts or makes. runInDocker, startInDocker
	// and buildImage hand docker the run and build words of their callers' specs, which no rule here
	// reads.
	{
		file: "spikes/kit/docker.ts",
		call: "spawnSync",
		tokens:
			'execSync ( docker , [ "version" , "--format" , "{{.Server.Os}}" ] , { timeoutMs : 15_000 } )',
	},
	{
		file: "spikes/kit/docker.ts",
		call: "spawn",
		tokens:
			'exec ( cli ( ) , [ "info" , "--format" , "{{.ServerVersion}} {{.OSType}}" ] , { timeoutMs , } )',
	},
	{
		file: "spikes/kit/docker.ts",
		call: "spawn",
		tokens:
			'exec ( cli ( ) , [ "info" , "--format" , "{{.OperatingSystem}}" ] , { timeoutMs : 20_000 , } )',
	},
	{
		file: "spikes/kit/docker.ts",
		call: "spawnSync",
		tokens: 'execSync ( docker , [ "rm" , "--force" , left ] , { timeoutMs : 15_000 } )',
	},
	{
		file: "spikes/kit/docker.ts",
		call: "spawn",
		tokens: 'exec ( docker , [ "rm" , "--force" , containerId ] , { timeoutMs : 60_000 } )',
	},
	{
		file: "spikes/kit/docker.ts",
		call: "spawn",
		tokens: "exec ( docker , args , options )",
		uses: 3,
	},
	{
		file: "spikes/kit/docker.ts",
		call: "spawn",
		tokens:
			'exec ( docker , [ "port" , containerId , `${containerPort}/tcp` ] , { timeoutMs : 30_000 , } )',
	},
	{
		file: "spikes/kit/docker.ts",
		call: "spawn",
		tokens: 'exec ( docker , [ "logs" , containerId ] , { timeoutMs : 30_000 } )',
	},
	{
		file: "spikes/kit/docker.ts",
		call: "spawn",
		tokens:
			'exec ( docker , [ "inspect" , "--format" , format , containerId ] , { timeoutMs : 30_000 , } )',
	},
	{
		file: "spikes/kit/docker.ts",
		call: "spawn",
		tokens: 'exec ( docker , [ "kill" , id ] , { timeoutMs : 30_000 } )',
	},
	{
		file: "spikes/kit/docker.ts",
		call: "spawn",
		tokens: "exec ( docker , args , { timeoutMs : 60_000 } )",
	},
	{
		file: "spikes/kit/docker.ts",
		call: "spawn",
		tokens:
			'exec ( docker , [ "image" , "inspect" , "--format" , "{{.Id}}" , digest ] , { timeoutMs : 60_000 , } )',
	},
	{
		file: "spikes/kit/docker.ts",
		call: "spawn",
		tokens:
			'exec ( docker , [ "volume" , "create" , "--label" , LABEL , name ] , { timeoutMs : 60_000 , } )',
	},
	{
		file: "spikes/kit/docker.ts",
		call: "spawn",
		tokens:
			'exec ( docker , [ "volume" , "inspect" , "--format" , format , name ] , { timeoutMs : 60_000 , } )',
	},
	// sourceState runs git on the repository at cwd, with gitEnv's environment, on rev-parse HEAD and
	// evidenceStatusArgs' status words.
	{
		file: "spikes/kit/evidence.ts",
		call: "spawn",
		tokens: 'exec ( "git" , [ "-C" , cwd , . . . args ] , { env : gitEnv ( ) } )',
	},
	// nodeBinary runs this Node on fetch-node.mjs below the caller's root (the checkout's by default),
	// on a checked version and the target's words, then the binary at the path it printed on --version.
	{
		file: "spikes/kit/node.ts",
		call: "spawn",
		tokens:
			"exec ( process . execPath , [ fetchNode ( root ) , . . . args , . . . flags ] , { cwd : root , timeoutMs : 900_000 , } )",
	},
	{
		file: "spikes/kit/node.ts",
		call: "spawn",
		tokens: 'exec ( binary , [ "--version" ] , { timeoutMs : 30_000 } )',
	},
	// EvidenceProvenance's default runner runs git on evidenceStatusArgs' status words, in the class's
	// cwd and with gitEnv's copy of the environment its constructor takes.
	{
		file: "spikes/kit/provenance.ts",
		call: "spawnSync",
		tokens: 'execSync ( "git" , args , { . . . options , timeoutMs : 30_000 } )',
	},
	// git runs git on the repository at cwd, with gitEnv's environment, on the words its callers give,
	// which no rule here reads.
	{
		file: "spikes/kit/repo.ts",
		call: "spawnSync",
		tokens:
			'execSync ( "git" , [ "-C" , cwd , . . . args ] , { env : gitEnv ( ) , timeoutMs : 30_000 } )',
	},
	// The docker CLI findDocker finds, or docker by name, on docker's own ps, inspect and volume words.
	{
		file: "spikes/kit/test/docker.heavy.test.ts",
		call: "spawn",
		tokens: 'exec ( findDocker ( ) ? ? "docker" , [ "ps" , "-aq" , "--filter" , `id=${id}` ] )',
	},
	{
		file: "spikes/kit/test/docker.heavy.test.ts",
		call: "spawn",
		tokens: 'exec ( docker , [ kind , "inspect" , "--format" , format , name ] )',
	},
	{
		file: "spikes/kit/test/docker.heavy.test.ts",
		call: "spawn",
		tokens: 'exec ( docker , [ "volume" , "create" , bare ] )',
	},
	{
		file: "spikes/kit/test/docker.heavy.test.ts",
		call: "spawn",
		tokens: 'exec ( docker , [ "volume" , "rm" , bare ] )',
	},
	{
		file: "spikes/kit/test/docker.heavy.test.ts",
		call: "spawn",
		tokens: 'exec ( findDocker ( ) ? ? "docker" , [ "ps" , "-q" , "--filter" , `id=${id}` ] )',
	},
	// This Node runs the checkout's fetch-node.mjs on a version and the host's target; gpgv runs on
	// --version; each Node fetched runs the constant probe, which prints facts and loads nothing.
	{
		file: "spikes/kit/test/env.heavy.test.ts",
		call: "spawn",
		tokens: "exec ( process . execPath , [ script , . . . args ] , { timeoutMs : 900_000 } )",
	},
	{
		file: "spikes/kit/test/env.heavy.test.ts",
		call: "spawn",
		tokens: 'exec ( found , [ "--version" ] , { timeoutMs : 30_000 } )',
	},
	{
		file: "spikes/kit/test/env.heavy.test.ts",
		call: "spawn",
		tokens: 'exec ( binary , [ "-e" , probe ] , { timeoutMs : 60_000 } )',
	},
	// This Node runs the kit's run.ts, or a case's copy of it, on the case's words.
	{
		file: "spikes/kit/test/run.test.ts",
		call: "spawn",
		tokens:
			'exec ( process . execPath , [ path . join ( kitDir , "run.ts" ) , . . . args ] , { cwd , env : gated } )',
	},
	{
		file: "spikes/kit/test/run.test.ts",
		call: "spawn",
		tokens:
			'exec ( process . execPath , [ path . join ( kitDir , "run.ts" ) , "--live" ] , { cwd : bare , env : gated , } )',
	},
	{
		file: "spikes/kit/test/run.test.ts",
		call: "spawn",
		tokens: "exec ( process . execPath , [ script ] , { cwd , env , timeoutMs : 60_000 } )",
	},
	{
		file: "spikes/kit/test/runner.test.ts",
		call: "spawn",
		tokens:
			'exec ( process . execPath , [ script , "--typecheck" ] , { cwd , env : { . . . env , [ GATE_ROOT_ENV ] : repo , . . . extra } , timeoutMs : 60_000 , } )',
	},
	{
		file: "spikes/kit/test/vitest.test.ts",
		call: "spawn",
		tokens:
			'exec ( process . execPath , [ path . join ( kitDir , "run.ts" ) , . . . args , "--configLoader" , "native" ] , { cwd : dir , env : { . . . env , NO_COLOR : "1" , . . . extraEnv } , timeoutMs : 120_000 , } )',
	},
	// runGit runs git for GmailProvenance and the kit's EvidenceProvenance it makes, on their own
	// rev-parse and status words, in their cwd and with their environment, which holds no GIT_ variable.
	{
		file: "spikes/s08-gmail/test/provenance.ts",
		call: "spawnSync",
		tokens: 'execSync ( "git" , args , { . . . options , timeoutMs : 30_000 } )',
	},
	// A Node the kit's nodeBinary fetched and verified, of the case's version, runs the spike's
	// listed src/probe.ts on the prebuild the test copied.
	{
		file: "spikes/s01-sqlite3mc/test/load.heavy.test.ts",
		call: "execFile",
		tokens:
			'execFile ( node , [ probe , prebuild ] , options , ( error , stdout , stderr ) = > { if ( typeof error ?. code = = = "string" ) return reject ( error ) ; const code = typeof error ?. code = = = "number" ? error . code : 0 ; resolve ( { stdout , stderr , ended : error ?. killed ? "timeout" : ended ( code , error ?. signal ) } ) ; } )',
	},
	// mkfifo, by the first of two fixed system paths that exists, makes the FIFOs the caller names,
	// with an empty environment.
	{
		file: "spikes/s02-plugin-sandbox/src/fifo-stdio.ts",
		call: "execFile",
		tokens:
			'execFile ( bin , [ "-m" , "600" , "--" , . . . paths ] , { env : { } , timeout : 10_000 } , ( error ) = > error ? reject ( error ) : resolve ( ) , )',
	},
	// The plugin's Node, the spec's nodeBin, which may be no .bat, .cmd or .ps1 shim, runs the
	// plugin's entry under the allowlisted argv, which starts with --permission, as the hub does.
	{
		file: "spikes/s02-plugin-sandbox/src/spawn.ts",
		call: "spawn",
		tokens:
			"spawn ( spec . nodeBin , argv , { env , cwd : spec . pluginDir , stdio : [ . . . PLUGIN_STDIO ] , windowsHide : true , signal : spec . signal , } )",
	},
	// The escape matrix's controls: the Node the case names runs the case's plugin entry, or the
	// canaries' control-<kind>.mjs, under the same argv without the pre-spawn scan, to show what the
	// scan stops.
	{
		file: "spikes/s02-plugin-sandbox/test/escape-matrix.ts",
		call: "spawn",
		tokens:
			'spawn ( nodeBin , argv , { env : scrubEnv ( { pluginId : spec . pluginId , instanceId : spec . instanceId , dataDir : spec . dataDir } ) , cwd : pluginDir , stdio : [ "pipe" , "pipe" , "pipe" , "ipc" ] , windowsHide : true , } )',
	},
	{
		file: "spikes/s02-plugin-sandbox/test/escape-matrix.ts",
		call: "spawn",
		tokens:
			'spawn ( nodeBin , argv , { env : scrubEnv ( { pluginId : "s02-escape" , instanceId : `control-${kind}` , dataDir : canaries . dataDir , } ) , cwd : canaries . pluginDir , stdio : [ "pipe" , "pipe" , "pipe" , "ipc" ] , windowsHide : true , } )',
	},
	// run starts tasklist, ps or sysctl, each named by a literal in the file's every call of it.
	{
		file: "spikes/s02-plugin-sandbox/test/memory.ts",
		call: "execFile",
		tokens:
			'execFile ( command , args , { encoding : "utf8" , windowsHide : true , timeout : 15_000 } , ( e , out ) = > resolve ( e ? null : out ) , )',
	},
	// The case's Node runs a fixture plugin under the hub's argv, the spike's listed
	// inspector-hub.mjs, or its listed test/hub-probes.ts.
	{
		file: "spikes/s02-plugin-sandbox/test/s2b.ts",
		call: "spawn",
		tokens:
			'spawn ( spec . nodeBin , argv , { env , cwd : spec . pluginDir , stdio : [ . . . ( spec . stdio ? ? PLUGIN_STDIO ) ] , serialization : "json" , windowsHide : true , } )',
	},
	{
		file: "spikes/s02-plugin-sandbox/test/s2b.ts",
		call: "spawn",
		tokens:
			'spawn ( nodeBin , hubArgs , { stdio : [ "ignore" , "pipe" , "pipe" , "ipc" ] , windowsHide : true , } )',
	},
	{
		file: "spikes/s02-plugin-sandbox/test/s2b.ts",
		call: "spawn",
		tokens:
			'spawn ( nodeBin , [ "--expose-gc" , HUB_PROBES_FILE , probe , JSON . stringify ( config ) ] , { stdio : [ "ignore" , "pipe" , "pipe" ] , windowsHide : true , } )',
	},
	// run starts git, and Node on vendor-guard's listed CLI, in a throwaway repository: the file's
	// every call of it names one of the two.
	{
		file: "spikes/s04-oauth-as/test/connectors-rehearsal.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( command , args , { cwd : root , encoding : "utf8" , env : { . . . gitEnv ( ) , DO_NOT_TRACK : "1" } , } )',
	},
	// capture and run start the program their caller names, never through a shell (tasklist, ps,
	// PowerShell and cargo in the spike's own calls); the app is the spike's own debug build below
	// its target folder.
	{
		file: "spikes/s05-desktop/test/app.ts",
		call: "execFile",
		tokens: "execFileAsync ( command , [ . . . args ] , options )",
	},
	{
		file: "spikes/s05-desktop/test/app.ts",
		call: "spawn",
		tokens:
			'spawn ( command , args , { cwd : tauriDir , env : { . . . process . env , . . . env } , stdio : [ "ignore" , "pipe" , "pipe" ] , windowsHide : true , } )',
	},
	{
		file: "spikes/s05-desktop/test/app.ts",
		call: "spawn",
		tokens:
			'spawn ( appExe , args , { env , stdio : [ "pipe" , "pipe" , "pipe" ] , windowsHide : true } )',
	},
	// run starts cargo, the keyring binary cargo built, or macOS's /usr/bin/security; each Rust
	// client and server run is the spike-ekm binary cargo's build output names.
	{
		file: "spikes/s05-desktop/test/ekm.heavy.test.ts",
		call: "spawn",
		tokens:
			"spawn ( command , args , { cwd : rustDir , env : cargoEnv , signal : options . signal , timeout : options . timeoutMs ? ? 120_000 , windowsHide : true , } )",
	},
	{
		file: "spikes/s05-desktop/test/ekm.heavy.test.ts",
		call: "spawn",
		tokens: "spawn ( binary , args , { signal , timeout : 90_000 , windowsHide : true } )",
	},
	// run starts cargo by name; reg.exe below the Windows folder's System32 deletes the test's own
	// value; the app is the spike's own debug build below its target folder.
	{
		file: "spikes/s05-desktop/test/shell.heavy.test.ts",
		call: "spawn",
		tokens:
			'spawn ( command , args , { cwd : tauriDir , env : { . . . process . env , . . . env } , stdio : [ "ignore" , "pipe" , "pipe" ] , windowsHide : true , } )',
	},
	{
		file: "spikes/s05-desktop/test/shell.heavy.test.ts",
		call: "execFile",
		tokens:
			'execFileAsync ( reg , [ "delete" , key , "/v" , IDENTIFIER , "/f" ] , { windowsHide : true } )',
	},
	{
		file: "spikes/s05-desktop/test/shell.heavy.test.ts",
		call: "spawn",
		tokens:
			'spawn ( appExe , args , { env , stdio : [ "pipe" , "pipe" , "pipe" ] , windowsHide : true } )',
	},
	// run starts cargo or rustc by name; the Node the test staged beside the sidecar runs the app's
	// listed resources/hub.mjs.
	{
		file: "spikes/s05-desktop/test/sidecar.heavy.test.ts",
		call: "spawn",
		tokens:
			'spawn ( command , args , { cwd : tauriDir , env : { . . . process . env , . . . env } , stdio : [ "ignore" , "pipe" , "pipe" ] , windowsHide : true , } )',
	},
	// The test's App starts the spike's own desktop binary, which cargo built from the listed crate
	// into the test's target folder, on no argument, with the environment each case builds.
	{
		file: "spikes/s05-desktop/test/sidecar.heavy.test.ts",
		call: "spawn",
		tokens:
			'spawn ( appExe , [ ] , { env , stdio : [ "ignore" , "pipe" , "pipe" ] , windowsHide : true } )',
	},
	{
		file: "spikes/s05-desktop/test/sidecar.heavy.test.ts",
		call: "spawn",
		tokens:
			'spawn ( staged ?. node ? ? "" , [ "--disable-sigusr1" , hubScript ] , { env : { . . . process . env , DRAFTYAK_DATA_DIR : data } , stdio : [ "pipe" , "pipe" , "pipe" ] , windowsHide : true , } )',
	},
	// A Node the kit's nodeBinary fetched and verified runs the spike's client against the test's
	// fake server.
	{
		file: "spikes/s06-slack/test/node.heavy.test.ts",
		call: "spawn",
		tokens:
			'spawn ( node , [ client , fake . apiBase ] , { env : { . . . process . env , DY_FAKE_APP_TOKEN : fake . appToken } , stdio : [ "pipe" , "pipe" , "pipe" ] , } )',
	},
	// The browser opener browserCommand names, given only the https URL: rundll32.exe by its full
	// path below the Windows folder, /usr/bin/open, or xdg-open.
	{
		file: "spikes/s08-gmail/src/oauth.ts",
		call: "spawn",
		tokens: 'spawn ( command , args , { detached : true , stdio : "ignore" } )',
	},
	// run starts the program its caller names, never through a shell; the file's own calls name
	// cargo.
	{
		file: "spikes/s10-mobile/src/cargo.ts",
		call: "spawn",
		tokens:
			'spawn ( command , args , { cwd : options . cwd ? ? spikeDir , env : options . env , stdio : [ "ignore" , "pipe" , "pipe" ] , windowsHide : true , } )',
	},
	// The case's Node runs the runtime's own shim on the plugin under the production flags, or the
	// spike's control script.
	{
		file: "spikes/s11-python-runtime/test/allowlist.ts",
		call: "spawn",
		tokens:
			"spawn ( spec . nodeBin , [ . . . execArgv , path . join ( spec . runtimeDir , SHIM ) , pluginDir ] , { env : { . . . scrubEnv ( ids ) , . . . PLUGIN_CHANNEL_ENV } , cwd : pluginDir , stdio : [ . . . PLUGIN_STDIO ] , windowsHide : true , signal : spec . signal , } )",
	},
	{
		file: "spikes/s11-python-runtime/test/allowlist.ts",
		call: "spawn",
		tokens:
			'spawn ( spec . nodeBin , [ controlScript , spec . runtimeDir , pluginDir , candidate ] , { env : scrubEnv ( { pluginId : "py-allowlist" , instanceId : "unsandboxed" , dataDir : spec . dataDir } ) , cwd : pluginDir , stdio : [ "ignore" , "pipe" , "pipe" ] , windowsHide : true , signal : spec . signal , } )',
	},
	// run starts ps by name or PowerShell on the file's own command; v8Lists has the caller's Node
	// print its V8 options.
	{
		file: "spikes/s11-python-runtime/test/budgets.ts",
		call: "execFile",
		tokens:
			'execFile ( file , args , { encoding : "utf8" , windowsHide : true , timeout : 20_000 } , ( error , out ) = > resolve ( error ? null : out ) , )',
	},
	{
		file: "spikes/s11-python-runtime/test/budgets.ts",
		call: "execFile",
		tokens:
			'execFile ( nodeBin , [ "--v8-options" ] , { encoding : "utf8" , windowsHide : true , timeout : 60_000 , maxBuffer : 16 < < 20 } , ( error , stdout ) = > error ? reject ( error ) : resolve ( stdout . split ( /\\r?\\n/ ) . some ( ( l ) = > l . trim ( ) . startsWith ( flag ) ) ) , )',
	},
	// The case's Node runs the runtime's entry under the allowlisted argv, after the pre-spawn link
	// scan.
	{
		file: "spikes/s11-python-runtime/test/session.ts",
		call: "spawn",
		tokens:
			"spawn ( spec . nodeBin , argv , { env : { . . . scrubEnv ( { . . . ids , dataDir } ) , . . . PLUGIN_CHANNEL_ENV } , cwd : pluginDir , stdio : [ . . . PLUGIN_STDIO ] , windowsHide : true , signal , } )",
	},
	// The case's Node runs the runtime's shim on the audit and hostile plugins, with the preload the
	// suite writes.
	{
		file: "spikes/s11-python-runtime/test/suite.ts",
		call: "spawn",
		tokens:
			'spawn ( spec . nodeBin , argv , { env : { . . . scrubEnv ( { pluginId : "py-hello" , instanceId : "audit" , dataDir : spec . dataDir } ) , . . . PLUGIN_CHANNEL_ENV , } , cwd : auditPluginDir , stdio : [ . . . PLUGIN_STDIO ] , windowsHide : true , signal : spec . signal , } )',
	},
	{
		file: "spikes/s11-python-runtime/test/suite.ts",
		call: "spawn",
		tokens:
			'spawn ( spec . nodeBin , argv , { env : { . . . scrubEnv ( { pluginId : "dy-hostile" , instanceId : "audit-net" , dataDir : spec . dataDir } ) , . . . PLUGIN_CHANNEL_ENV , } , cwd : hostilePluginDir , stdio : [ . . . PLUGIN_STDIO ] , windowsHide : true , signal : spec . signal , } )',
	},
	// The JDK's java below JAVA_HOME runs the spike's Gradle wrapper jar, after its checks of the
	// wrapper pass.
	{
		file: "spikes/s12-sms/prefetch.ts",
		call: "spawn",
		tokens:
			'spawn ( java , [ . . . jvm , path . join ( WRAPPER , "gradle-wrapper.jar" ) , . . . args ] , { cwd : PROBE , signal : options . signal , stdio : options . inherit ? [ "ignore" , "inherit" , "inherit" ] : [ "ignore" , "pipe" , "pipe" ] , windowsHide : true , } )',
	},
	// adb, as the caller found it on PATH or in the Android SDK, never a .bat, .cmd or .ps1 file.
	{
		file: "spikes/s12-sms/src/receive-report.ts",
		call: "spawn",
		tokens:
			'spawn ( command , [ . . . lead , . . . selector , . . . ADB_ARGS ] , { env : selectedEnv , stdio : [ "ignore" , "pipe" , "pipe" ] , windowsHide : true , } )',
	},
	// The Android SDK's aapt2 of build tools 37.0.0 reads the probe's built package.
	{
		file: "spikes/s12-sms/test/probe-build.heavy.test.ts",
		call: "spawnSync",
		tokens: 'spawnSync ( path . join ( sdk , "build-tools" , "37.0.0" , exe ) , args , options )',
	},
	// Biome's native binary, resolved from the spike's installed @biomejs/biome, lints the spike's
	// fixtures.
	{
		file: "spikes/sched-clock/test/grit.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( biomeBinary ( ) , args , { cwd , encoding : "utf8" , windowsHide : true } )',
	},
	// run starts the program its caller names; the file's own call is a Node the kit fetched, on the
	// spike's listed test/temporal-probe.ts.
	{
		file: "spikes/sched-clock/test/nodes.ts",
		call: "spawn",
		tokens:
			"spawn ( command , args , { cwd : options . cwd ? ? spikeDir , env : options . env , timeout : 600_000 , windowsHide : true , } )",
	},
	// The setup's run starts the command its plan names, Node on the installed Playwright CLI, never
	// through a shell.
	{
		file: "tools/ci-checks/src/browser-setup.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( command , [ . . . args ] , { env , stdio : "inherit" , windowsHide : true } )',
	},
	// exec and execAsync run the native executable their caller names (git, gh), never through a
	// shell.
	{
		file: "tools/ci-checks/src/lib.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( command , [ . . . args ] , { cwd , encoding : "utf8" , maxBuffer : 256 * 1024 * 1024 , windowsHide : true , } )',
	},
	{
		file: "tools/ci-checks/src/lib.ts",
		call: "execFile",
		tokens:
			'execFile ( command , [ . . . args ] , options , ( error , stdout , stderr ) = > { if ( ! error ) return resolve ( stdout ) ; if ( typeof error . code ! = = "number" ) return reject ( error ) ; const detail = stderr . trim ( ) | | `exit code ${error.code}` ; reject ( new Error ( `${command} ${args.join(" ")}: ${detail}` ) ) ; } )',
	},
	// execute runs the store check's own command: Node on the checkout's installed Vitest entry.
	{
		file: "tools/ci-checks/src/native-store.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( command . executable , [ . . . command . args ] , { cwd : command . cwd , env : command . env , stdio : "inherit" , timeout : 180_000 , windowsHide : true , } )',
	},
	// execute runs the supervisor's own commands: pnpm by name, and Node on the checkout's installed
	// Vitest entry.
	{
		file: "tools/ci-checks/src/native-supervisor.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( command . executable , [ . . . command . args ] , { cwd : command . cwd , env : command . env , stdio : "pipe" , maxBuffer : 8 * 1024 * 1024 , timeout : commandTimeout , windowsHide : true , } )',
	},
	// processRun and processRunAsync run git and gh by name, the file's only calls of them.
	{
		file: "tools/ci-checks/src/spikes-run.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( command , [ . . . args ] , { cwd : options . cwd ? ? root , input : options . input , env : { . . . env , . . . options . env } , encoding : "utf8" , maxBuffer : 256 * 1024 * 1024 , windowsHide : true , } )',
	},
	{
		file: "tools/ci-checks/src/spikes-run.ts",
		call: "execFile",
		tokens:
			'execFile ( command , [ . . . args ] , options , ( error , stdout , stderr ) = > { if ( error & & typeof error . code ! = = "number" ) reject ( error ) ; else resolve ( { code : error ? Number ( error . code ) : 0 , stdout , stderr } ) ; } )',
	},
	// The Node binary fetch-node verified and printed the path of prints its version.
	{
		file: "tools/fetch-node/test/fetch-node.heavy.test.ts",
		call: "execFileSync",
		tokens: 'execFileSync ( result . stdout . trim ( ) , [ "--version" ] , { encoding : "utf8" } )',
	},
	// gpg, as the script's command line names it or Git for Windows' or PATH's, makes the fixtures'
	// keys, and gpgconf beside it stops gpg's daemons.
	{
		file: "tools/fetch-node/test/make-fixtures.ts",
		call: "execFileSync",
		tokens:
			'execFileSync ( gpg , [ . . . batch , . . . args ] , { cwd : work , input , stdio : [ "pipe" , "pipe" , "inherit" ] , } )',
	},
	{
		file: "tools/fetch-node/test/make-fixtures.ts",
		call: "execFileSync",
		tokens: 'execFileSync ( gpgconf , [ "--homedir" , home , "--kill" , "all" ] , { cwd : work } )',
	},
	// The step context's capture runs what the step under test asks for in the test's own repository.
	{
		file: "tools/vendor-guard/test/step.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( command , [ . . . args ] , { cwd : repo . dir , env , encoding : "utf8" } )',
	},
	// The inventory's process runtime starts the command its caller gives, never through a shell.
	{
		file: "tools/verify/lib/inventory-process.ts",
		call: "spawn",
		tokens:
			'spawn ( options . command , [ . . . options . args ] , { cwd : options . cwd , env : options . env , stdio : options . ipc = = = false ? [ "ignore" , "pipe" , "pipe" ] : [ "ignore" , "pipe" , "pipe" , "ipc" ] , shell : false , windowsHide : true , } )',
	},
	// verify's start runs the command each step names, after assertSpawnable, never through a shell.
	{
		file: "tools/verify/lib/spawn.ts",
		call: "spawn",
		tokens:
			'spawn ( invocation . command , [ . . . invocation . args ] , { cwd : options . cwd , env : options . env ? ? process . env , stdio : piped ? [ "ignore" , "pipe" , "pipe" ] : "inherit" , shell : false , windowsHide : true , } )',
	},
	// git and cargo in a test's own repository or toolchain, and the gate's own listing, given an
	// environment the reader can't read in full: the process's own with git's variables taken out, or a
	// test repository's config, home folders, identity and index put in, built in the file or by a
	// shared test helper (the kit's gitEnv, gitless, gitEnvOf, machineGit, the supervisor's
	// childEnvironment, the inventory's and the gate's own). Each call, and each env const it names,
	// stands as tabled (the test's environments).
	{
		file: "spikes/kit/test/output-provenance.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ "-c" , "init.templateDir=" , "init" , "-q" , repo ] , { env , encoding : "utf8" , windowsHide : true , } )',
	},
	{
		file: "spikes/kit/test/provenance.test.ts",
		call: "spawnSync",
		tokens: 'spawnSync ( "git" , [ "init" , "-q" ] , { cwd : repo , env } )',
		uses: 2,
	},
	{
		file: "spikes/kit/test/provenance.test.ts",
		call: "spawnSync",
		tokens: 'spawnSync ( "git" , [ "add" , "source.ts" ] , { cwd : repo , env } )',
	},
	{
		file: "spikes/kit/test/provenance.test.ts",
		call: "spawnSync",
		tokens: 'spawnSync ( "git" , args , { cwd , env , encoding : "utf8" } )',
		uses: 2,
	},
	{
		file: "spikes/kit/test/provenance.test.ts",
		call: "spawnSync",
		tokens: 'spawnSync ( "git" , args , { cwd : repo , env , encoding : "utf8" } )',
	},
	{
		file: "spikes/kit/test/run.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ "init" , "-q" ] , { cwd : repo , env : gitEnv ( ) , windowsHide : true } )',
	},
	{
		file: "spikes/kit/test/run.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , args , { cwd : repo , env , encoding : "utf8" , windowsHide : true } )',
	},
	{
		file: "spikes/kit/test/runner.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ "init" , "-q" ] , { cwd : repo , env : gitEnv ( ) , windowsHide : true } )',
	},
	{
		file: "spikes/kit/test/runner.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , args , { cwd : repo , env , encoding : "utf8" , windowsHide : true } )',
	},
	{
		file: "spikes/s02-plugin-sandbox/test/record.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ "init" , "-q" ] , { cwd : repo , env : Object . fromEntries ( Object . entries ( process . env ) . filter ( ( [ name ] ) = > ! /^GIT_/i . test ( name ) ) , ) , } )',
		uses: 2,
	},
	{
		file: "spikes/s02-plugin-sandbox/test/record.test.ts",
		call: "spawnSync",
		tokens: 'spawnSync ( "git" , args , { cwd : repo , encoding : "utf8" , env } )',
	},
	{
		file: "spikes/s02-plugin-sandbox/test/record.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , args , { cwd : dir , encoding : "utf8" , env , windowsHide : true } )',
	},
	{
		file: "spikes/s03-mcp-sdk/test/evidence.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , args , { cwd : spike , encoding : "utf8" , env , windowsHide : true } )',
	},
	{
		file: "spikes/s06-slack/scripts/tokens.ts",
		call: "spawnSync",
		tokens: 'spawnSync ( "git" , args , { env , windowsHide : true } )',
	},
	{
		file: "spikes/s06-slack/test/rehearsal.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ "-C" , probe , "rev-parse" , "--show-toplevel" ] , { env : gitEnv ( ) , windowsHide : true , } )',
	},
	{
		file: "spikes/s06-slack/test/rehearsal.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ "-C" , root , . . . args ] , { encoding : "utf8" , env : gitEnv ( ) , windowsHide : true , } )',
	},
	{
		file: "spikes/s06-slack/test/tokens.test.ts",
		call: "spawnSync",
		tokens: 'spawnSync ( "git" , args , { env , windowsHide : true } )',
	},
	{
		file: "spikes/s08-gmail/test/provenance.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ "-c" , `core.hooksPath=${hooks}` , "-c" , "core.fsmonitor=false" , "-c" , "maintenance.auto=false" , "-c" , "commit.gpgsign=false" , . . . args , ] , { cwd , env , encoding : "utf8" , shell : false , windowsHide : true , timeout : 5_000 , maxBuffer : 65_536 , } , )',
	},
	{
		file: "spikes/s08-gmail/test/rehearsal.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , args , { cwd : dir , encoding : "utf8" , env : { . . . gitless ( ) , GIT_CONFIG_GLOBAL : config , GIT_CONFIG_NOSYSTEM : "1" } , windowsHide : true , } )',
	},
	{
		file: "spikes/s11-python-runtime/test/fingerprint.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , args , { cwd : path . join ( root , "repo" ) , encoding : "utf8" , env , } )',
	},
	{
		file: "spikes/s11-python-runtime/test/fingerprint.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , args , { cwd : dir , encoding : "utf8" , env , windowsHide : true } )',
	},
	{
		file: "spikes/sched-clock/test/jiff.heavy.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "cargo" , [ "--version" ] , { cwd : jiffDir , env : cargoEnv , windowsHide : true , } )',
	},
	{
		file: "tools/ci-checks/src/changes.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , args , { cwd : dir , encoding : "utf8" , env : { . . . process . env , GIT_CONFIG_GLOBAL : config , GIT_CONFIG_NOSYSTEM : "1" , GIT_AUTHOR_NAME : "Ada Lovelace" , GIT_AUTHOR_EMAIL : "ada@example.com" , GIT_COMMITTER_NAME : "Ada Lovelace" , GIT_COMMITTER_EMAIL : "ada@example.com" , GIT_AUTHOR_DATE : date , GIT_COMMITTER_DATE : date , } , } )',
	},
	{
		file: "tools/ci-checks/src/native-store.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ "-c" , "gc.auto=0" , "-c" , "maintenance.auto=false" , . . . args ] , { cwd , encoding : "utf8" , windowsHide : true , env : { . . . process . env , GIT_CONFIG_GLOBAL : configuration , GIT_CONFIG_NOSYSTEM : "1" , GIT_AUTHOR_NAME : "Nick Savov" , GIT_COMMITTER_NAME : "Nick Savov" , GIT_AUTHOR_EMAIL : "nicksavov@protonmail.com" , GIT_COMMITTER_EMAIL : "nicksavov@protonmail.com" , } , } )',
	},
	{
		file: "tools/ci-checks/src/native-supervisor.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ . . . args ] , { cwd , env : childEnvironment ( process . env ) , encoding : "utf8" , maxBuffer : 64 * 1024 , timeout : 10_000 , windowsHide : true , } )',
	},
	{
		file: "tools/ci-checks/src/node-pin.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ . . . args ] , { cwd , encoding : "utf8" , env , windowsHide : true } )',
	},
	{
		file: "tools/ci-checks/src/spikes-run.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ . . . args ] , { cwd : options . cwd ? ? path . join ( root , "repo" ) , input : options . input , env : { . . . env , . . . options . env } , encoding : "utf8" , } )',
	},
	{
		file: "tools/ci-checks/test/temp-repo.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , args , { cwd : dir , encoding : "utf8" , env : { . . . environment , GIT_CONFIG_GLOBAL : config , GIT_CONFIG_NOSYSTEM : "1" , . . . env } , } )',
	},
	{
		file: "tools/vendor-guard/src/scan.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ . . . args ] , { cwd , env : gitEnv ( ) , encoding : "utf8" , maxBuffer : 256 * 1024 * 1024 , windowsHide : true , } )',
	},
	{
		file: "tools/vendor-guard/test/helpers.ts",
		call: "spawnSync",
		tokens: 'spawnSync ( "git" , args , { cwd : dir , env , encoding : "utf8" } )',
	},
	{
		file: "tools/verify/lib/bootstrap.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ "--literal-pathspecs" , "-c" , "core.fsmonitor=false" , . . . args , "-z" , "--" , . . . rels ] , { cwd : root , env : gitChildEnv ( env ) , encoding : "utf8" , stdio : [ "ignore" , "pipe" , "pipe" ] , windowsHide : true , maxBuffer : 64 * 1024 * 1024 , } , )',
	},
	{
		file: "tools/verify/lib/listing.ts",
		call: "spawn",
		tokens:
			'spawn ( "git" , [ . . . args ] , { cwd , env : absolutePathOnly ( env , undefined , cwd ) , stdio : [ "ignore" , "pipe" , "pipe" ] , shell : false , windowsHide : true , } )',
	},
	{
		file: "tools/verify/lib/worktree-inventory.ts",
		call: "spawn",
		tokens:
			'spawn ( "git" , [ "-c" , "gc.auto=0" , "-c" , "maintenance.auto=false" , . . . args ] , { cwd , env : inventoryEnvironment ( ) , stdio : [ "ignore" , "pipe" , "pipe" ] , shell : false , windowsHide : true , } )',
	},
	{
		file: "tools/verify/test/listing.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ "read-tree" , "--empty" ] , { cwd : repo . dir , env : { . . . gitEnvOf ( repo ) , GIT_INDEX_FILE : index } , } )',
		uses: 2,
	},
	{
		file: "tools/verify/test/source-route.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ "clone" , "-q" , "--no-hardlinks" , origin . dir , source ] , { env , encoding : "utf8" , windowsHide : true , } )',
	},
	{
		file: "tools/verify/test/temp-repo.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , args , { cwd : dir , encoding : "utf8" , env : { . . . env , . . . extra } , input , windowsHide : true , } )',
	},
	{
		file: "tools/verify/test/temp-repo.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ . . . args ] , { cwd : repo . dir , encoding : "utf8" , env , windowsHide : true , } )',
	},
	// git in a test's own repository given a typed environment const that copies the process's own
	// with git's system config off and deletes git's location variables from it, its only other use.
	// The call, the const and its deletes stand as tabled (the test's typed environments).
	{
		file: "spikes/s12-sms/test/private-evidence.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ "-c" , "core.excludesFile=" , . . . args ] , { cwd , env , encoding : "utf8" , windowsHide : true , } )',
	},
	// git in a check's or a test's own repository given -c for its gc and maintenance settings, or an
	// argument list a file's own helper takes, which its callers there give only literal words, or a
	// path behind HEAD: or --: no setting or word of them runs a command. Each call and helper stands
	// as tabled (the test's git words).
	{
		file: "spikes/s10-mobile/test/config.test.ts",
		call: "spawnSync",
		tokens: 'spawnSync ( "git" , args , { cwd : spikeDir , encoding : "utf8" } )',
	},
	{
		file: "tools/ci-checks/post-install/windows-supervisor.ts",
		call: "execFileSync",
		tokens:
			'execFileSync ( "git" , [ "-C" , directory , "-c" , "gc.auto=0" , "-c" , "maintenance.auto=false" , . . . args ] , { windowsHide : true , encoding : "utf8" , maxBuffer : REPORT_BYTES } , )',
	},
	{
		file: "tools/ci-checks/src/heavy-shards.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ "-c" , "gc.auto=0" , "-c" , "maintenance.auto=false" , "rev-parse" , "--verify" , revision ] , { cwd : root , encoding : "utf8" , maxBuffer : 4096 , windowsHide : true } , )',
	},
	{
		file: "tools/ci-checks/src/native-store.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ . . . args ] , { cwd , encoding : "utf8" , maxBuffer : 64 * 1024 , windowsHide : true , } )',
	},
	{
		file: "tools/ci-checks/src/node-pin.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ . . . args ] , { cwd , encoding : "utf8" , maxBuffer : 64 * 1024 , timeout : 10_000 , windowsHide : true , } )',
	},
	{
		file: "tools/ci-checks/test/committed.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "git" , [ . . . args ] , { cwd : root , encoding : "utf8" , maxBuffer : 256 * 1024 * 1024 , windowsHide : true , } )',
	},
	// The inventory runtime interface's method signature by spawn's name, which the reader takes for
	// a child given no argument it can place: a type, which starts nothing.
	{
		file: "tools/verify/lib/inventory-process.ts",
		call: "spawn",
		tokens: "spawn ( options : InventorySpawn )",
	},
	// lsof and plutil given a flag node takes for code among options of their own: lsof's -p with this
	// process's own number, and plutil's - for its output. Were the program node by another name, it
	// would stop at the option before it (-n, -convert), which it doesn't know. Each call, and the
	// words lsof is given first, stand as tabled (the program reasons).
	{
		file: "spikes/s02-plugin-sandbox/test/hub-probes.ts",
		call: "execFileSync",
		tokens:
			'execFileSync ( "lsof" , [ . . . args , "-F" , "ftdn" ] , { encoding : "utf8" , stdio : [ "ignore" , "pipe" , "ignore" ] , timeout : 10_000 , } )',
	},
	{
		file: "spikes/s10-mobile/test/build.heavy.test.ts",
		call: "run",
		tokens: 'run ( "plutil" , [ "-convert" , "json" , "-o" , "-" , `${app}/Info.plist` ] , { } )',
	},
	// Programs the reader doesn't place, each call with its program and words as tabled (the program
	// reasons): docker first, through the kit's functions. It is given a Dockerfile with no other
	// context, or an image pinned by digest with its folders bound read-only, so what a build or a
	// container runs stays in it; docker info starts nothing.
	{
		file: "spikes/kit/test/docker.heavy.test.ts",
		call: "buildImage",
		tokens: 'buildImage ( { dockerfile , network : "none" , signal : ctx . signal } )',
	},
	{
		file: "spikes/kit/test/docker.heavy.test.ts",
		call: "dockerDesktop",
		tokens: "dockerDesktop ( )",
	},
	{
		file: "spikes/kit/test/docker.heavy.test.ts",
		call: "namedVolume",
		tokens: "namedVolume ( `${suffix}-bare` )",
	},
	{
		file: "spikes/kit/test/docker.heavy.test.ts",
		call: "namedVolume",
		tokens: "namedVolume ( suffix )",
		uses: 2,
	},
	{
		file: "spikes/kit/test/docker.heavy.test.ts",
		call: "needDocker",
		tokens: "needDocker ( ctx )",
		uses: 4,
	},
	{
		file: "spikes/kit/test/docker.heavy.test.ts",
		call: "runInDocker",
		tokens: 'runInDocker ( { . . . run , cmd : [ "sh" , "-c" , script . join ( "; " ) ] } )',
	},
	{
		file: "spikes/kit/test/docker.heavy.test.ts",
		call: "runInDocker",
		tokens: 'runInDocker ( { . . . run , cmd : [ "sleep" , "60" ] , timeoutMs : 3_000 } )',
	},
	{
		file: "spikes/kit/test/docker.heavy.test.ts",
		call: "runInDocker",
		tokens: "runInDocker ( { . . . run , image : first . id , mounts , cmd } )",
	},
	{
		file: "spikes/kit/test/docker.heavy.test.ts",
		call: "runInDocker",
		tokens:
			'runInDocker ( { . . . run , image : second . id , mounts , cmd : [ "cat" , "/shared/x" ] , } )',
	},
	{
		file: "spikes/kit/test/docker.heavy.test.ts",
		call: "startInDocker",
		tokens: "startInDocker ( unpinned )",
	},
	{
		file: "spikes/kit/test/docker.heavy.test.ts",
		call: "startInDocker",
		tokens:
			'startInDocker ( { . . . spec , publish : [ 8080 ] , hostGateway : true , cmd : [ "node" , "-e" , server ] , } )',
	},
	{
		file: "spikes/s01-sqlite3mc/test/load.heavy.test.ts",
		call: "docker.linuxContainers",
		tokens: "docker . linuxContainers ( )",
	},
	{
		file: "spikes/s01-sqlite3mc/test/load.heavy.test.ts",
		call: "needDocker",
		tokens: "needDocker ( ctx )",
	},
	{
		file: "spikes/s01-sqlite3mc/test/load.heavy.test.ts",
		call: "runInDocker",
		tokens:
			'runInDocker ( { image : c . image ? ? "" , network : "none" , platform : `linux/${arch === "x64" ? "amd64" : "arm64"}` , mounts : [ { source : staged . dir , target : "/stage" } , . . . ( node = = = undefined ? [ ] : [ { source : node , target : "/opt/node" } ] ) , ] , cmd : [ node = = = undefined ? "node" : "/opt/node/node" , "/stage/src/probe.ts" , `/stage/bundle/prebuilds/${c.target}.node` , ] , signal : ctx . signal , } )',
	},
	{
		file: "spikes/s02-plugin-sandbox/test/escape.heavy.test.ts",
		call: "needDocker",
		tokens: "needDocker ( ctx )",
	},
	{
		file: "spikes/s02-plugin-sandbox/test/escape.heavy.test.ts",
		call: "runInDocker",
		tokens:
			'runInDocker ( { image : glibcImage , network : "none" , mounts , cmd : [ nodes [ nodes . length - 1 ] ?. bin as string , "/stage/test/docker-runner.ts" , JSON . stringify ( config ) , ] , signal : ctx . signal , timeoutMs : 240_000 , } )',
	},
	{
		file: "spikes/s02-plugin-sandbox/test/ipc.heavy.test.ts",
		call: "needDocker",
		tokens: "needDocker ( ctx )",
		uses: 2,
	},
	{
		file: "spikes/s02-plugin-sandbox/test/ipc.heavy.test.ts",
		call: "runInDocker",
		tokens:
			'runInDocker ( { image , network : "none" , mounts : [ { source : stage . dir , target : "/stage" } , . . . bins . map ( ( bin , i ) = > ( { source : bin , target : `/opt/n${i}` } ) ) , ] , cmd : [ nodes . at ( - 1 ) ?. bin as string , "/stage/test/docker-runner-s2b.ts" , mode , JSON . stringify ( config ) , ] , signal : ctx . signal , timeoutMs : 240_000 , } )',
	},
	{
		file: "spikes/s02-plugin-sandbox/test/measure.heavy.test.ts",
		call: "needDocker",
		tokens: "needDocker ( ctx )",
		uses: 2,
	},
	{
		file: "spikes/s02-plugin-sandbox/test/measure.heavy.test.ts",
		call: "runInDocker",
		tokens:
			'runInDocker ( { image , network : "none" , mounts : [ { source : stage . dir , target : "/stage" } , . . . bins . map ( ( bin , i ) = > ( { source : bin , target : `/opt/n${i}` } ) ) , ] , cmd : [ nodes . at ( - 1 ) ?. bin as string , "/stage/test/docker-runner-s2b.ts" , mode , JSON . stringify ( { nodes , workRoot : "/tmp/dywork" } ) , ] , signal : ctx . signal , timeoutMs : 240_000 , } )',
	},
	{
		file: "spikes/s04-oauth-as/test/proxy.heavy.test.ts",
		call: "docker.buildImage",
		tokens:
			'docker . buildImage ( { dockerfile : DOCKERFILE , network : "none" , signal : ctx . signal , } )',
	},
	{
		file: "spikes/s04-oauth-as/test/proxy.heavy.test.ts",
		call: "docker.dockerDesktop",
		tokens: "docker . dockerDesktop ( )",
	},
	{
		file: "spikes/s04-oauth-as/test/proxy.heavy.test.ts",
		call: "docker.startInDocker",
		tokens:
			'docker . startInDocker ( { image : image . id , network : "bridge" , publish : [ 8080 ] , hostGateway : true , env : { XDG_CONFIG_HOME : "/tmp/config" , XDG_DATA_HOME : "/tmp/data" } , cmd : [ "caddy" , "reverse-proxy" , "--from" , ":8080" , "--to" , `host.docker.internal:${port}` ] , signal : ctx . signal , } )',
	},
	{
		file: "spikes/s04-oauth-as/test/proxy.heavy.test.ts",
		call: "needDocker",
		tokens: "needDocker ( ctx )",
	},
	{
		file: "spikes/s05-desktop/test/ekm.heavy.test.ts",
		call: "docker.linuxContainers",
		tokens: "docker . linuxContainers ( )",
	},
	{
		file: "spikes/s05-desktop/test/ekm.heavy.test.ts",
		call: "docker.buildImage",
		tokens:
			'docker . buildImage ( { dockerfile , network : "bridge" , timeoutMs : 1_800_000 , signal : ctx . signal , } )',
	},
	{
		file: "spikes/s05-desktop/test/ekm.heavy.test.ts",
		call: "docker.namedVolume",
		tokens: 'docker . namedVolume ( "s05-cargo" )',
	},
	{
		file: "spikes/s05-desktop/test/ekm.heavy.test.ts",
		call: "docker.namedVolume",
		tokens: 'docker . namedVolume ( "s05-target" )',
	},
	{
		file: "spikes/s05-desktop/test/ekm.heavy.test.ts",
		call: "needDocker",
		tokens: "needDocker ( ctx )",
	},
	{
		file: "spikes/s05-desktop/test/ekm.heavy.test.ts",
		call: "runInDocker",
		tokens:
			'runInDocker ( { . . . container , network : "bridge" , cmd : [ "sh" , "-c" , `cargo fetch --locked --target "${host}"` ] , timeoutMs : 900_000 , } )',
	},
	{
		file: "spikes/s05-desktop/test/ekm.heavy.test.ts",
		call: "runInDocker",
		tokens:
			'runInDocker ( { . . . container , network : "none" , writableRoot : true , memory : "6g" , env : { . . . container . env , DY_PASSPHRASE : randomBytes ( 12 ) . toString ( "base64url" ) , DY_KEYRING_PASSWORD : randomBytes ( 12 ) . toString ( "base64url" ) , } , cmd : [ "sh" , "linux-checks.sh" ] , timeoutMs : 1_800_000 , } )',
	},
	{
		file: "spikes/s11-python-runtime/test/allowlist.heavy.test.ts",
		call: "needDocker",
		tokens: "needDocker ( ctx )",
	},
	{
		file: "spikes/s11-python-runtime/test/allowlist.heavy.test.ts",
		call: "runInDocker",
		tokens:
			'runInDocker ( { image : glibcImage , network : "none" , platform : `linux/${arch === "x64" ? "amd64" : "arm64"}` , mounts , cmd : [ nodes . at ( - 1 ) ?. bin as string , "/stage/test/docker-runner-m035.mjs" , JSON . stringify ( { nodes } ) , ] , signal : ctx . signal , timeoutMs : DOCKER_RUN_MS , } )',
	},
	{
		file: "spikes/s11-python-runtime/test/boot.heavy.test.ts",
		call: "needDocker",
		tokens: "needDocker ( ctx )",
	},
	{
		file: "spikes/s11-python-runtime/test/boot.heavy.test.ts",
		call: "runInDocker",
		tokens:
			'runInDocker ( { image : glibcImage , network : "none" , platform : `linux/${arch === "x64" ? "amd64" : "arm64"}` , mounts , cmd : [ nodes . at ( - 1 ) ?. bin as string , "/stage/test/docker-runner.mjs" , JSON . stringify ( { nodes } ) , ] , signal : ctx . signal , timeoutMs : 280_000 , } )',
	},
	{
		file: "spikes/s11-python-runtime/test/escape.heavy.test.ts",
		call: "needDocker",
		tokens: "needDocker ( ctx )",
	},
	{
		file: "spikes/s11-python-runtime/test/escape.heavy.test.ts",
		call: "runInDocker",
		tokens:
			'runInDocker ( { image : glibcImage , network : "none" , platform : `linux/${arch === "x64" ? "amd64" : "arm64"}` , mounts , cmd : [ nodes . at ( - 1 ) ?. bin as string , "/stage/test/runner-m034.mjs" , JSON . stringify ( { nodes } ) ] , signal : ctx . signal , timeoutMs : 280_000 , } )',
	},
	{
		file: "tools/fetch-node/test/fetch-node.heavy.test.ts",
		call: "spawnSync",
		tokens: 'spawnSync ( "docker" , [ "info" ] , { stdio : "ignore" , timeout } )',
	},
	// docker asked only for its engine's OS, by the docker capability of the kit's Vitest config.
	{
		file: "spikes/kit/test/vitest.test.ts",
		call: "spikeVitestConfig",
		tokens: 'spikeVitestConfig ( { command : "serve" , mode } , { env , capabilities : extra } )',
	},
	{
		file: "spikes/kit/vitest.config.ts",
		call: "spikeVitestConfig",
		tokens: "spikeVitestConfig ( env )",
	},
	{
		file: "spikes/kit/vitest.ts",
		call: "linuxContainers",
		tokens: "linuxContainers ( )",
	},
	{
		file: "spikes/s01-sqlite3mc/vitest.config.ts",
		call: "spikeVitestConfig",
		tokens:
			'spikeVitestConfig ( env , { capabilities : { "bench-host" : { description : "a developer machine for benchmarks (not CI)" , detect : ( ) = > ! process . env . CI , } , "temp-file-scan" : { description : "reading SQLite\'s open temporary files (Windows, or Linux through /proc)" , detect : ( ) = > process . platform = = = "win32" | | process . platform = = = "linux" , } , } , } )',
	},
	{
		file: "spikes/s02-plugin-sandbox/vitest.config.ts",
		call: "spikeVitestConfig",
		tokens: "spikeVitestConfig ( env )",
	},
	{
		file: "spikes/s03-mcp-sdk/vitest.config.ts",
		call: "spikeVitestConfig",
		tokens: "spikeVitestConfig ( env )",
	},
	{
		file: "spikes/s03b-bridge-elicitation/vitest.config.ts",
		call: "spikeVitestConfig",
		tokens: "spikeVitestConfig ( env )",
	},
	{
		file: "spikes/s04-oauth-as/vitest.config.ts",
		call: "spikeVitestConfig",
		tokens: "spikeVitestConfig ( env )",
	},
	{
		file: "spikes/s05-desktop/vitest.config.ts",
		call: "spikeVitestConfig",
		tokens: "spikeVitestConfig ( env )",
	},
	{
		file: "spikes/s06-slack/vitest.config.ts",
		call: "spikeVitestConfig",
		tokens: "spikeVitestConfig ( env )",
	},
	{
		file: "spikes/s08-gmail/vitest.config.ts",
		call: "spikeVitestConfig",
		tokens: "spikeVitestConfig ( env )",
	},
	{
		file: "spikes/s09-messages-api/vitest.config.ts",
		call: "spikeVitestConfig",
		tokens: "spikeVitestConfig ( env )",
	},
	{
		file: "spikes/s10-mobile/vitest.config.ts",
		call: "spikeVitestConfig",
		tokens:
			'spikeVitestConfig ( env , env . mode = = = "heavy" ? { capabilities : capabilities ( ) } : { } )',
	},
	{
		file: "spikes/s11-python-runtime/vitest.config.ts",
		call: "spikeVitestConfig",
		tokens:
			'spikeVitestConfig ( env , { capabilities : { "s11-timing-context" : { description : "a local timing context or the dedicated spikes run job" , detect : ( ) = > timingContextAvailable ( process . env ) , } , } , } )',
	},
	{
		file: "spikes/s12-sms/vitest.config.ts",
		call: "spikeVitestConfig",
		tokens:
			'spikeVitestConfig ( env , { capabilities : { "android-sdk" : { description : "JDK 21 in JAVA_HOME, and platforms;android-37.0 and build-tools;37.0.0 in ANDROID_HOME" , detect : ( ) = > shouldRunAndroidBuild ( process . env , ( ) = > androidToolchainProblems ( process . env ) . length = = = 0 , ) , } , } , } )',
	},
	{
		file: "spikes/sched-clock/vitest.config.ts",
		call: "spikeVitestConfig",
		tokens: "spikeVitestConfig ( env )",
	},
	// The kit's docker functions given an engine and a start of the test's own, or a volume name they
	// refuse, so docker isn't started.
	{
		file: "spikes/kit/test/docker.test.ts",
		call: "ensure",
		tokens: "ensure ( { probe : after ( 0 ) , start } )",
	},
	{
		file: "spikes/kit/test/docker.test.ts",
		call: "linuxContainers",
		tokens:
			'linuxContainers ( { . . . fake , platform : "linux" , engineOs : ( ) = > "windows" } )',
	},
	{
		file: "spikes/kit/test/docker.test.ts",
		call: "linuxContainers",
		tokens:
			'linuxContainers ( { . . . windows , desktop : process . execPath , engineOs : ( ) = > "" } )',
	},
	{
		file: "spikes/kit/test/docker.test.ts",
		call: "linuxContainers",
		tokens: 'linuxContainers ( { . . . windows , engineOs : ( ) = > "linux" } )',
	},
	{
		file: "spikes/kit/test/docker.test.ts",
		call: "linuxContainers",
		tokens: 'linuxContainers ( { . . . windows , engineOs : ( ) = > "windows" } )',
	},
	{
		file: "spikes/kit/test/docker.test.ts",
		call: "namedVolume",
		tokens: 'namedVolume ( "../x" )',
	},
	{
		file: "spikes/kit/test/docker.test.ts",
		call: "namedVolume",
		tokens: 'namedVolume ( "S05 Cargo" )',
	},
	// Docker Desktop at its installed path, which stands there before it is started, with no words; a
	// path a caller gives instead is read at its call.
	{
		file: "spikes/kit/docker.ts",
		call: "spawn",
		tokens: 'spawn ( desktop , [ ] , { detached : true , stdio : "ignore" } )',
	},
	// mkfifo by its full path in the system's folders, with an empty environment.
	{
		file: "spikes/s02-plugin-sandbox/test/fifo.test.ts",
		call: "openFifoStdio",
		tokens: "openFifoStdio ( 1 )",
		uses: 3,
	},
	{
		file: "spikes/s02-plugin-sandbox/test/fifo.test.ts",
		call: "openFifoStdio",
		tokens: "openFifoStdio ( 1 , parent )",
	},
	{
		file: "spikes/s02-plugin-sandbox/test/fifo.test.ts",
		call: "openFifoStdio",
		tokens: "openFifoStdio ( 2 )",
		uses: 4,
	},
	{
		file: "spikes/s02-plugin-sandbox/test/fifo.ts",
		call: "openFifoStdio",
		tokens: "openFifoStdio ( 2 )",
	},
	{
		file: "spikes/s02-plugin-sandbox/test/hub-probes.ts",
		call: "openFifoStdio",
		tokens: "openFifoStdio ( 1 )",
	},
	{
		file: "spikes/s02-plugin-sandbox/test/hub-probes.ts",
		call: "openFifoStdio",
		tokens: "openFifoStdio ( 2 )",
	},
	{
		file: "spikes/s02-plugin-sandbox/test/hub-probes.ts",
		call: "openFifoStdio",
		tokens: 'openFifoStdio ( layout = = = "fd3" ? 3 : 2 )',
	},
	{
		file: "spikes/s02-plugin-sandbox/test/ipc.heavy.test.ts",
		call: "openFifoStdio",
		tokens: "openFifoStdio ( 1 )",
	},
	{
		file: "spikes/s02-plugin-sandbox/test/s2b.ts",
		call: "openFifoStdio",
		tokens: "openFifoStdio ( 2 )",
	},
	// cargo and rustc on the spikes' own crates, whose manifests the gate reads: builds, tests, lints,
	// a fetch, and rustc asked for its version, host or folder. xcrun is asked for an SDK's folder.
	{
		file: "spikes/s05-desktop/test/app.ts",
		call: "stageSidecar",
		tokens: "stageSidecar ( )",
	},
	{
		file: "spikes/s05-desktop/test/power.heavy.test.ts",
		call: "built",
		tokens: "built ( ctx )",
		uses: 7,
	},
	{
		file: "spikes/s05-desktop/test/shell.heavy.test.ts",
		call: "stageSidecar",
		tokens: "stageSidecar ( )",
	},
	{
		file: "spikes/s05-desktop/test/sidecar.heavy.test.ts",
		call: "stageSidecar",
		tokens: "stageSidecar ( )",
	},
	{
		file: "spikes/s10-mobile/src/cargo.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "rustc" , args , { cwd : spikeDir , encoding : "utf8" , windowsHide : true } )',
	},
	{
		file: "spikes/s10-mobile/src/ios.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "xcrun" , [ "--sdk" , "iphonesimulator" , "--show-sdk-path" ] , { encoding : "utf8" , } )',
	},
	{
		file: "spikes/s10-mobile/src/toolchain.ts",
		call: "rustTargetInstalled",
		tokens: "rustTargetInstalled ( ANDROID_TARGET )",
	},
	{
		file: "spikes/s10-mobile/src/toolchain.ts",
		call: "rustTargetInstalled",
		tokens: "rustTargetInstalled ( IOS_SIMULATOR )",
	},
	{
		file: "spikes/s10-mobile/src/toolchain.ts",
		call: "xcodeReady",
		tokens: "xcodeReady ( )",
	},
	{
		file: "spikes/s10-mobile/test/build-context.test.ts",
		call: "capabilities",
		tokens: "capabilities ( dedicated )",
	},
	{
		file: "spikes/s10-mobile/test/build-context.test.ts",
		call: "capabilities",
		tokens: "capabilities ( env )",
		uses: 2,
	},
	{
		file: "spikes/s10-mobile/test/build.heavy.test.ts",
		call: "cargo",
		tokens: 'cargo ( [ "test" , "-p" , SKELETON ] , provider )',
	},
	{
		file: "spikes/s10-mobile/test/build.heavy.test.ts",
		call: "cargo",
		tokens: 'cargo ( [ . . . lint , "--all-targets" ] , provider , [ "-D" , "warnings" ] )',
	},
	{
		file: "spikes/s10-mobile/test/build.heavy.test.ts",
		call: "cargo",
		tokens: 'cargo ( [ . . . lint , "--lib" ] , provider , [ "-D" , "warnings" ] )',
	},
	{
		file: "spikes/s10-mobile/test/build.heavy.test.ts",
		call: "cargo",
		tokens: 'cargo ( lint , "ring" , [ "-D" , "warnings" ] )',
	},
	{
		file: "spikes/s10-mobile/test/build.heavy.test.ts",
		call: "crateBuild",
		tokens: "crateBuild ( target , provider )",
	},
	{
		file: "spikes/s10-mobile/test/build.heavy.test.ts",
		call: "crateBuild",
		tokens: "crateBuild ( target , provider , env ( ) )",
	},
	{
		file: "spikes/s10-mobile/test/build.heavy.test.ts",
		call: "hostTarget",
		tokens: "hostTarget ( )",
	},
	{
		file: "spikes/s10-mobile/test/build.heavy.test.ts",
		call: "run",
		tokens: 'run ( "cargo" , [ "fmt" , "--all" , "--check" ] , { env : cargoEnv ( ) } )',
	},
	{
		file: "spikes/s10-mobile/test/build.heavy.test.ts",
		call: "rustTargetInstalled",
		tokens: "rustTargetInstalled ( target )",
	},
	{
		file: "spikes/s10-mobile/test/build.heavy.test.ts",
		call: "rustcVersion",
		tokens: "rustcVersion ( )",
	},
	{
		file: "spikes/s10-mobile/test/report.test.ts",
		call: "capabilities",
		tokens: "capabilities ( env )",
	},
	{
		file: "spikes/s10-mobile/vitest.config.ts",
		call: "capabilities",
		tokens: "capabilities ( )",
	},
	{
		file: "spikes/sched-clock/prefetch.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( "cargo" , [ "fetch" , "--locked" ] , { cwd : new URL ( "./jiff-check/" , import . meta . url ) , stdio : "inherit" , windowsHide : true , } )',
	},
	{
		file: "spikes/sched-clock/test/jiff.heavy.test.ts",
		call: "run",
		tokens: 'run ( "cargo" , args , { cwd : jiffDir , env : cargoEnv } )',
	},
	// The Tauri CLI installed in the mobile spike, run by Node's own path.
	{
		file: "spikes/s10-mobile/test/build.heavy.test.ts",
		call: "tauri",
		tokens: 'tauri ( [ "android" , "init" , "--skip-targets-install" ] , env , minutes ( 5 ) )',
	},
	{
		file: "spikes/s10-mobile/test/build.heavy.test.ts",
		call: "tauri",
		tokens: 'tauri ( [ "ios" , "init" , "--skip-targets-install" ] , brew , minutes ( 5 ) )',
	},
	{
		file: "spikes/s10-mobile/test/build.heavy.test.ts",
		call: "tauri",
		tokens: "tauri ( args , brew , minutes ( 14 ) )",
	},
	{
		file: "spikes/s10-mobile/test/build.heavy.test.ts",
		call: "tauri",
		tokens: "tauri ( args , env , minutes ( 22 ) )",
	},
	// The desktop spike's own app, by the path its cargo build writes it to.
	{
		file: "spikes/s05-desktop/test/power.heavy.test.ts",
		call: "App",
		tokens:
			'App ( [ "--minimized" , "--spike-control" ] , { . . . process . env , DRAFTYAK_DATA_DIR : path . join ( data , "store" ) , DRAFTYAK_SPIKE_KEEP_AWAKE : "1" , . . . env , } )',
	},
	{
		file: "spikes/s05-desktop/test/shell.heavy.test.ts",
		call: "Launched",
		tokens:
			'Launched ( [ "--minimized" , "--spike-control" ] , { . . . process . env , DRAFTYAK_DATA_DIR : path . join ( home , "app-data" ) , } )',
	},
	{
		file: "spikes/s05-desktop/test/sidecar.heavy.test.ts",
		call: "PosixApp",
		tokens:
			"PosixApp ( [ ] , { . . . process . env , DRAFTYAK_DATA_DIR : store , DRAFTYAK_SPIKE_PLUGIN_ARGV : JSON . stringify ( pluginArgv ) , NODE_OPTIONS , . . . env , } )",
	},
	// PowerShell given a script the runner module writes, which reads a process by a whole number.
	{
		file: "spikes/s11-python-runtime/test/audit.heavy.test.ts",
		call: "hostTcpWatcher",
		tokens: "hostTcpWatcher ( )",
	},
	{
		file: "spikes/s11-python-runtime/test/budgets.heavy.test.ts",
		call: "powershellSampler",
		tokens: "powershellSampler ( )",
		uses: 2,
	},
	{
		file: "spikes/s11-python-runtime/test/escape.heavy.test.ts",
		call: "hostTcpWatcher",
		tokens: "hostTcpWatcher ( )",
	},
	// The system's browser opened at an https address; the test of it starts a mock instead.
	{
		file: "spikes/s08-gmail/test/gmail.live.test.ts",
		call: "liveSession",
		tokens: "liveSession ( )",
	},
	{
		file: "spikes/s08-gmail/test/live-cli.ts",
		call: "liveSession",
		tokens: "liveSession ( env , log )",
		uses: 2,
	},
	{
		file: "spikes/s08-gmail/test/live-session.test.ts",
		call: "liveSession",
		tokens: "liveSession ( all , ( ) = > { } )",
	},
	{
		file: "spikes/s08-gmail/test/live-session.ts",
		call: "connect",
		tokens:
			'connect ( { . . . client , mode : "full" , accessType : "offline" , openBrowser , timeoutMs : session . timing . consentTimeoutMs , . . . ( loginHint = = = undefined ? { } : { loginHint } ) , } )',
	},
	{
		file: "spikes/s08-gmail/test/live-session.ts",
		call: "openSystemBrowser",
		tokens: "openSystemBrowser ( url , log )",
	},
	{
		file: "spikes/s08-gmail/test/oauth.test.ts",
		call: "connect",
		tokens: "connect ( options ( ) )",
		uses: 6,
	},
	{
		file: "spikes/s08-gmail/test/oauth.test.ts",
		call: "connect",
		tokens: 'connect ( { . . . options ( ) , clientSecret : "wrong" } )',
	},
	{
		file: "spikes/s08-gmail/test/oauth.test.ts",
		call: "connect",
		tokens: "connect ( { . . . options ( ) , fetch : revokeDown } )",
	},
	{
		file: "spikes/s08-gmail/test/oauth.test.ts",
		call: "connect",
		tokens: "connect ( { . . . options ( ) , openBrowser , signal } )",
	},
	{
		file: "spikes/s08-gmail/test/oauth.test.ts",
		call: "liveSession",
		tokens:
			'liveSession ( { DRAFTYAK_S8_SESSION : path . resolve ( "synthetic-session" ) } , ( line ) = > lines . push ( line ) , )',
	},
	// java from JAVA_HOME on the Gradle wrapper, whose files' hashes are checked first.
	{
		file: "spikes/s12-sms/test/probe-build.heavy.test.ts",
		call: "gradle",
		tokens:
			'gradle ( [ "--no-daemon" , "--console=plain" , "--stacktrace" , . . . tasks ] , { signal , } )',
	},
	// GitHub's gh given requests that only read, or a run to watch.
	{
		file: "tools/ci-checks/src/ci-minutes.ts",
		call: "execAsync",
		tokens: 'execAsync ( "gh" , args )',
	},
	{
		file: "tools/ci-checks/src/spikes-run.ts",
		call: "spawn",
		tokens: 'spawn ( "gh" , [ . . . args ] , { cwd : root , stdio : "inherit" } )',
	},
	// cmd given a folder to print by its short name, which it is given only without a character that
	// could end the folder's quotes.
	{
		file: "spikes/kit/test/run.test.ts",
		call: "shortAlias",
		tokens: "shortAlias ( dir )",
	},
	{
		file: "tools/verify/test/bootstrap.test.ts",
		call: "shortAlias",
		tokens: 'shortAlias ( at ( repo , "tools/longfoldername" ) )',
	},
	{
		file: "tools/verify/test/safe-fs.test.ts",
		call: "shortAlias",
		tokens: 'shortAlias ( path . join ( repo . dir , "pkgs" , "longfoldername" ) )',
	},
	// A program no system has, for the error its start gives.
	{
		file: "tools/ci-checks/src/lib.test.ts",
		call: "execAsync",
		tokens: 'execAsync ( "draftyak-missing-command" , [ ] )',
	},
	// Modules that export a runner, loaded in place: what each load takes from its module is no
	// runner, or one that hands a child nothing of its caller's. Each load stands as tabled (the test's
	// loads in place).
	{
		file: "spikes/kit/run.ts",
		call: "dynamic",
		tokens: 'runner : ( ) = > import ( "./runner.ts" )',
	},
	{
		file: "spikes/s01-sqlite3mc/src/matrix.ts",
		call: "dynamic",
		// Its first quote escaped, for registry.test.ts takes a package's name after import ( for a load.
		tokens: '( await import ( \x22@draftyak/spike-kit" ) ) . nodeVersions ( )',
	},
	{
		file: "tools/verify/gate.ts",
		call: "dynamic",
		tokens: '( await import ( "./lib/gate.ts" ) ) . runGate',
	},
	{
		file: "tools/verify/m0-prefetch.ts",
		call: "dynamic",
		tokens: '( await import ( "./lib/gate.ts" ) ) . runGate ( { root } )',
	},
	{
		file: "tools/verify/m0-prefetch.ts",
		call: "dynamic",
		tokens: '( await import ( "./prefetch.ts" ) ) . prefetchMain ( at , env )',
	},
	{
		file: "tools/verify/reserved-proof.ts",
		call: "dynamic",
		tokens: '( await import ( "./lib/gate.ts" ) ) . runGate ( { root } )',
	},
	{
		file: "tools/verify/reserved-proof.ts",
		call: "dynamic",
		tokens: 'loadProof : ( ) = > import ( "./lib/proof.ts" )',
	},
	{
		file: "tools/verify/turbo.ts",
		call: "dynamic",
		tokens: '( await import ( "./lib/gate.ts" ) ) . runGate ( { root } )',
	},
	{
		file: "tools/verify/verify.ts",
		call: "dynamic",
		tokens:
			'( await import ( "./lib/gate.ts" ) ) . runGate ( { root : bootstrap . realRoot ( here , 2 ) } )',
	},
	// The step runner's run held as a value: verify's context takes it, and capture beside it, as the
	// defaults of the runners its children start through, the turbo launcher hands it to the one
	// function that calls it, and verify's entry hands it to the context. Each of their calls of it
	// stands as written. A test's own parameter named run is the prefetch the case gives it, and the
	// proof's own listing, which takes nothing, is called inside the case's function.
	{
		file: "tools/verify/lib/context.ts",
		call: "run",
		tokens:
			'context ( profile : Profile , start : typeof run = run , env : NodeJS . ProcessEnv = process . env , turboArgs : typeof reservedTurboArgs = reservedTurboArgs , take : typeof capture = capture , activeStep : ( ) = > string = ( ) = > "none" , )',
	},
	{
		file: "tools/verify/lib/context.ts",
		call: "capture",
		tokens:
			'context ( profile : Profile , start : typeof run = run , env : NodeJS . ProcessEnv = process . env , turboArgs : typeof reservedTurboArgs = reservedTurboArgs , take : typeof capture = capture , activeStep : ( ) = > string = ( ) = > "none" , )',
	},
	{
		file: "tools/verify/test/m0.test.ts",
		call: "run",
		tokens: "run ( root , exec , plantedPath ( bin ) )",
	},
	{
		file: "tools/verify/test/reserved-proof.test.ts",
		call: "defaults",
		tokens: "listedWith ( ( ) = > defaults . tracked ( ) )",
	},
	{
		file: "tools/verify/turbo.ts",
		call: "run",
		tokens: "{ root , run , resolveTurbo , . . . named }",
	},
	{
		file: "tools/verify/verify.ts",
		call: "run",
		tokens: "context ( profile , run , marked , undefined , undefined , ( ) = > activeStep )",
	},
	// Calls of the exported runners whose program, or a value where it carries code, the runner judge
	// reads as no literal and no row's bound: a test's own program (a shim, a batch file its runner
	// refuses before it starts it, an SDK tool, a built binary, a temporary file), a tool the
	// repository resolves or a handle's method forwards, Node given an entry script or Vitest of a
	// test's copy of the repository or code a test holds as a constant, and git given a test's own
	// word list, or a diff's range that starts with a checked revision. Each call stands as tabled
	// (the runner calls).
	{
		file: "spikes/kit/test/docker.test.ts",
		call: "ensure",
		tokens:
			"ensure ( { probe : never , start , desktop , pollMs : 10 , env : { } , . . . options } )",
	},
	{
		file: "spikes/kit/test/docker.test.ts",
		call: "ensure",
		tokens: "ensure ( options )",
	},
	{
		file: "spikes/kit/test/env-live.test.ts",
		call: "git",
		tokens: 'git ( base , "init" , "-q" , dir )',
	},
	{
		file: "spikes/s02-plugin-sandbox/test/spawn.test.ts",
		call: "spawnPlugin",
		tokens:
			'spawnPlugin ( { nodeBin : "C:/x/node.cmd" , pluginDir : freshBundle ( "shim" ) , dataDir : path . join ( root , "data" ) , pluginId : "p" , instanceId : "i" , entry : path . join ( root , "shim" , "entry.mjs" ) , } )',
	},
	{
		file: "spikes/s05-desktop/test/power.heavy.test.ts",
		call: "capture",
		tokens: 'capture ( command , args , { COLUMNS : "4096" } )',
	},
	{
		file: "spikes/s10-mobile/src/tauri.ts",
		call: "run",
		tokens:
			'run ( process . execPath , [ cli , . . . args , "--ci" ] , { env : cargoEnv ( { . . . pnpm , . . . env } ) , timeoutMs , } )',
	},
	{
		file: "spikes/s10-mobile/test/build.heavy.test.ts",
		call: "run",
		tokens: 'run ( aapt2 , [ "dump" , "permissions" , apk ] , { } )',
	},
	{
		file: "spikes/s10-mobile/test/build.heavy.test.ts",
		call: "run",
		tokens: 'run ( aapt2 , [ "dump" , "xmltree" , "--file" , "AndroidManifest.xml" , apk ] , { } )',
	},
	{
		file: "spikes/s10-mobile/test/build.heavy.test.ts",
		call: "run",
		tokens: "run ( command , args , { } )",
	},
	{
		file: "spikes/s12-sms/test/receive-report.test.ts",
		call: "readFromAdb",
		tokens: 'readFromAdb ( [ "C:/sdk/platform-tools/adb.cmd" ] )',
	},
	{
		file: "spikes/s12-sms/test/receive-report.test.ts",
		call: "readFromAdb",
		tokens: 'readFromAdb ( [ path . join ( temp , "no-adb-here.exe" ) ] )',
	},
	{
		file: "spikes/s12-sms/test/receive-report.test.ts",
		call: "main",
		tokens:
			"main ( argv , { stdin , out : ( l ) = > out . push ( l ) , err : ( l ) = > err . push ( l ) , . . . extra , } )",
	},
	{
		file: "spikes/sched-clock/test/jiff.heavy.test.ts",
		call: "run",
		tokens: 'run ( binary , [ ] , { cwd : jiffDir , input : `${lines.join("\\n")}\\n` } )',
	},
	{
		file: "tools/ci-checks/src/changes.ts",
		call: "git",
		tokens: 'git ( [ "diff" , "--name-only" , "-z" , "--no-renames" , . . . range ] , root )',
	},
	{
		file: "tools/ci-checks/src/lib.test.ts",
		call: "execAsync",
		tokens: 'execAsync ( process . execPath , [ "-e" , code ] )',
	},
	{
		file: "tools/ci-checks/src/native-transport.ts",
		call: "run",
		tokens:
			'run ( { command : pnpm . command , args : [ . . . pnpm . args , "--filter" , nativeTransportFilter , "--fail-if-no-match" , "run" , "test:heavy" , ] , } , { env : { . . . process . env , DRAFTYAK_STRICT_SKIPS : "1" } } , )',
	},
	{
		file: "tools/fetch-node/test/fetch-node.test.ts",
		call: "main",
		tokens: "main ( args , { cacheDir , keysDir : keys , download , . . . io } )",
	},
	{
		file: "tools/fetch-node/test/fetch-node.test.ts",
		call: "fetchNode.verifySignature",
		tokens: "fetchNode . verifySignature ( text , sig , keys , resolveGpgv ( ) )",
	},
	{
		file: "tools/verify/lib/proof.ts",
		call: "run",
		tokens:
			"run ( { command : resolveTurbo ( root ) , args } , { cwd : root , env : outside ( windowsChildEnv ( { . . . env , . . . telemetryOff } ) ) } , )",
	},
	{
		file: "tools/verify/lib/proof.ts",
		call: "capture",
		tokens:
			"capture ( { command : resolveTurbo ( root ) , args } , { cwd : root , env : outside ( windowsChildEnv ( { . . . env , . . . telemetryOff } ) ) } , )",
	},
	{
		file: "tools/verify/lib/proof.ts",
		call: "capture",
		tokens:
			'capture ( { command : resolveBiome ( root ) , args } , { cwd : root , env : outside ( windowsChildEnv ( { . . . env , NO_COLOR : "1" } ) ) } , )',
	},
	{
		file: "tools/verify/lib/proof.ts",
		call: "capture",
		tokens:
			'capture ( { command : "cargo" , args } , { cwd : path . join ( root , "crates" ) , env : outside ( windowsChildEnv ( env ) ) } , )',
	},
	{
		file: "tools/verify/lib/spawn.test.ts",
		call: "run",
		tokens: "run ( { command : shim , args : [ ] } )",
	},
	{
		file: "tools/verify/lib/spawn.test.ts",
		call: "capture",
		tokens: "capture ( { command : shim , args : [ ] } )",
	},
	{
		file: "tools/verify/lib/spawn.test.ts",
		call: "run",
		tokens: 'run ( { command : process . execPath , args : [ "-e" , "process.exit(3)" ] } )',
	},
	{
		file: "tools/verify/lib/spawn.test.ts",
		call: "capture",
		tokens:
			'capture ( { command : process . execPath , args : [ "-e" , "process.stdout.write(process.argv[1])" , text ] , } )',
	},
	// The mock's spawn is Node's own or a value the case makes, and the file calls it nowhere: only
	// spawn.ts does, whose calls are read there. The case that takes both runners in turn starts Node
	// on nothing, through a mock that throws.
	{
		file: "tools/verify/lib/spawn.test.ts",
		call: "spawn",
		tokens: "childProcesses . spawn . mockImplementation ( original . spawn )",
	},
	{
		file: "tools/verify/lib/spawn.test.ts",
		call: "original",
		tokens: "{ . . . original , spawn : childProcesses . spawn }",
	},
	{
		file: "tools/verify/lib/spawn.test.ts",
		call: "child_process",
		tokens: "{ . . . original , spawn : childProcesses . spawn }",
	},
	{
		file: "tools/verify/lib/spawn.test.ts",
		call: "run",
		tokens: "[ run , capture ]",
	},
	{
		file: "tools/verify/lib/spawn.test.ts",
		call: "capture",
		tokens: "[ run , capture ]",
	},
	// Neither starts a program: Node refuses a name with a null character, and nothing writes the file
	// in the case's own new folder.
	{
		file: "tools/verify/lib/spawn.test.ts",
		call: "run",
		tokens:
			'run ( { command : "DYTEST\\0native" , args : [ ] } , { onLifecycle : observe ( events ) } )',
	},
	{
		file: "tools/verify/lib/spawn.test.ts",
		call: "run",
		tokens:
			'run ( { command : path . join ( dir , "missing-native.exe" ) , args : [ ] } , { onLifecycle : observe ( events ) } , )',
	},
	// Node on the case's own literal code, whose input is data to it; the last names a program that
	// no file is, which can't start.
	{
		file: "spikes/sched-clock/test/nodes-stdin.test.ts",
		call: "run",
		tokens: 'run ( process . execPath , [ "-e" , code ] , { input : "complete input" } )',
	},
	{
		file: "spikes/sched-clock/test/nodes-stdin.test.ts",
		call: "run",
		tokens: 'run ( process . execPath , [ "-e" , code ] )',
	},
	{
		file: "spikes/sched-clock/test/nodes-stdin.test.ts",
		call: "run",
		tokens: 'run ( process . execPath , [ "-e" , "process.exit(0)" ] , { input } )',
	},
	{
		file: "spikes/sched-clock/test/nodes-stdin.test.ts",
		call: "run",
		tokens: 'run ( process . execPath , [ "-e" , code ] , { input } )',
	},
	{
		file: "spikes/sched-clock/test/nodes-stdin.test.ts",
		call: "run",
		tokens: "run ( missing , [ ] , { input } )",
	},
	// Node on the case's literal code, with nothing but a signal in its options.
	{
		file: "spikes/kit/test/exec.test.ts",
		call: "spawnSync",
		tokens: 'execSync ( process . execPath , [ "-e" , "process.exit(0)" ] , { signal } )',
	},
	{
		file: "spikes/kit/test/exec.test.ts",
		call: "spawnSync",
		tokens:
			'execSync ( process . execPath , [ "-e" , \'process.stdout.write("fixture")\' ] , { signal } )',
	},
	{
		file: "tools/verify/lib/tools.test.ts",
		call: "capture",
		tokens:
			'capture ( { command : binary , args : [ "--version" ] } , { env : { . . . process . env , . . . telemetryOff } } , )',
	},
	{
		file: "tools/verify/lib/workspace-policy.test.ts",
		call: "capture",
		tokens: 'capture ( { command : "git" , args } , { cwd : dir , env : gitEnvironment ( env ) } )',
	},
	{
		file: "tools/verify/prefetch.ts",
		call: "run",
		tokens: "run ( { command , args } , options )",
	},
	{
		file: "tools/verify/prefetch.ts",
		call: "capture",
		tokens: "capture ( { command , args } , options )",
	},
	{
		file: "tools/verify/test/gate.test.cases.ts",
		call: "capture",
		tokens:
			'capture ( { command : process . execPath , args : [ at ( repo , "tools/verify/gate.ts" ) , . . . args ] } , { cwd , env } , )',
	},
	{
		file: "tools/verify/test/gate.test.cases.ts",
		call: "capture",
		tokens:
			"capture ( { command : process . execPath , args : [ at ( repo , CTS ) ] } , { cwd : repo . dir } , )",
	},
	{
		file: "tools/verify/test/m0.test.ts",
		call: "capture",
		tokens: "capture ( { command , args } )",
	},
	{
		file: "tools/verify/test/m0.test.ts",
		call: "capture",
		tokens: "capture ( { command : process . execPath , args } )",
		uses: 2,
	},
	{
		file: "tools/verify/test/m0.test.ts",
		call: "run",
		tokens: "run ( { command , args } , options )",
	},
	{
		file: "tools/verify/test/m0.test.ts",
		call: "capture",
		tokens: "capture ( { command , args } , options )",
	},
	{
		file: "tools/verify/test/main-guard.test.ts",
		call: "capture",
		tokens:
			'capture ( { command : process . execPath , args : [ path . join ( dir , . . . rel . split ( "/" ) ) , "--no-such-option" ] } , { cwd : ownRepo } , )',
	},
	{
		file: "tools/verify/test/non-null-slash.test.ts",
		call: "capture",
		tokens:
			'capture ( { command : process . execPath , args : [ path . join ( repo . dir , "a.cts" ) ] } , { cwd : repo . dir } , )',
	},
	{
		file: "tools/verify/test/preinstall.heavy.test.ts",
		call: "capture",
		tokens: "capture ( invocation , { cwd : repo . dir , env : env ( repo ) } )",
	},
	{
		file: "tools/verify/test/preinstall.test.ts",
		call: "capture",
		tokens:
			"capture ( { command : process . execPath , args : [ script , . . . args ] } , { cwd , env } , )",
	},
	{
		file: "tools/verify/test/reserved-proof.test.ts",
		call: "capture",
		tokens:
			'capture ( { command : resolveBiome ( repo ) , args } , { cwd : at , env : { . . . process . env , NO_COLOR : "1" } } , )',
	},
	{
		file: "tools/verify/test/reserved-tests.test.ts",
		call: "capture",
		tokens:
			'capture ( { command : shell , args : [ "/d" , "/c" , "node" , "--version" ] } , { cwd : dir , env } )',
	},
	{
		file: "tools/verify/test/reserved-tests.test.ts",
		call: "capture",
		tokens:
			'capture ( { command : process . execPath , args : [ path . join ( repo , "reserved-tests.ts" ) , . . . args ] } , { cwd : repo } , )',
	},
	{
		file: "tools/verify/test/reserved-tests.test.ts",
		call: "capture",
		tokens:
			'capture ( { command : process . execPath , args : [ . . . args , . . . reporter ] } , { cwd , env : { . . . childEnv , NO_COLOR : "1" , . . . env } } , )',
	},
	{
		file: "tools/verify/test/reserved-tests.test.ts",
		call: "capture",
		tokens:
			'capture ( { command : process . execPath , args : [ vitestBin , "run" , "--configLoader" , "native" , . . . args ] } , { cwd : at . dir , env : { . . . childEnv , NO_COLOR : "1" , . . . env } } , )',
	},
	{
		file: "tools/verify/test/reserved-tests.test.ts",
		call: "capture",
		tokens:
			'capture ( { command : process . execPath , args : [ vitestBin , "run" , "--configLoader" , "native" ] } , { cwd : at . dir , env : { . . . childEnv , NO_COLOR : "1" } } , )',
	},
	{
		file: "tools/verify/test/reserved-tests.test.ts",
		call: "capture",
		tokens:
			'capture ( { command : process . execPath , args : [ vitestBin , "run" ] } , { cwd : dir , env : { . . . childEnv , NO_COLOR : "1" , . . . env } } , )',
	},
	{
		file: "tools/verify/test/reserved-tests.test.ts",
		call: "capture",
		tokens:
			'capture ( { command : process . execPath , args : [ "--input-type=module" , "--eval" , LOAD_CONFIGS , . . . configs . map ( ( rel ) = > path . join ( repo , . . . rel . split ( "/" ) ) ) , ] , } , { cwd : repo , env : { . . . childEnv , NO_COLOR : "1" } } , )',
	},
	{
		file: "tools/verify/test/reserved-tests.test.ts",
		call: "capture",
		tokens:
			'capture ( { command : process . execPath , args : [ "--input-type=module" , "--eval" , PLANTED_POSTCSS , repo , root , keep ? "1" : "0" ] , } , { cwd : repo , env : { . . . childEnv , NO_COLOR : "1" } } , )',
	},
	{
		file: "tools/verify/test/reserved-tests.test.ts",
		call: "capture",
		tokens:
			'capture ( { command : process . execPath , args : [ vitestBin , "list" , "--filesOnly" ] } , { cwd : repo , env : { . . . childEnv , NO_COLOR : "1" } } , )',
	},
	{
		file: "tools/verify/test/reserved-tripwire.test.ts",
		call: "capture",
		tokens:
			'capture ( { command : process . execPath , args : [ "--input-type=module" , "--eval" , load ] } , { cwd : repo } , )',
	},
	{
		file: "tools/verify/test/reserved-tripwire.test.ts",
		call: "capture",
		tokens:
			"capture ( { command : process . execPath , args : [ file , . . . args ] } , { cwd : repo } , )",
	},
	{
		file: "tools/verify/test/reserved-tripwire.test.ts",
		call: "capture",
		tokens:
			'capture ( { command : "git" , args : [ "-c" , "core.fsmonitor=false" , . . . args ] } , { cwd : repo } )',
	},
	{
		file: "tools/verify/test/routes.test.cases.ts",
		call: "capture",
		tokens:
			'capture ( { command : process . execPath , args : [ . . . ( extra . node ? ? [ ] ) , entry , . . . ( route . args ? ? [ ] ) ] } , { cwd : path . join ( repo . dir , route . cwd ? ? "" ) , env : { . . . Object . fromEntries ( inherited ) , . . . route . env , . . . extra . env , [ MARKER ] : marker } , } , )',
	},
	{
		file: "tools/verify/test/slash-readings.test.ts",
		call: "capture",
		tokens:
			"capture ( { command : process . execPath , args : [ path . join ( repo . dir , file ) ] } , { cwd : repo . dir } , )",
	},
	{
		file: "tools/verify/test/source-route.test.ts",
		call: "capture",
		tokens:
			"capture ( { command : process . execPath , args : [ path . join ( trusted . dir , script ) , . . . args ] } , { cwd : trusted . dir , env } , )",
	},
	{
		file: "tools/verify/test/turbo-env.heavy.test.ts",
		call: "capture",
		tokens: "capture ( turbo , { cwd : dir , env } )",
	},
	{
		file: "tools/verify/test/turbo-env.heavy.test.ts",
		call: "capture",
		tokens: "capture ( invocation , options )",
	},
	{
		file: "tools/verify/test/turbo-env.heavy.test.ts",
		call: "capture",
		tokens: 'capture ( { command : "git" , args } , { cwd : split . dir , env } )',
	},
	{
		file: "tools/verify/test/update-slash.test.ts",
		call: "capture",
		tokens:
			"capture ( { command : process . execPath , args : [ path . join ( repo . dir , file ) ] } , { cwd : repo . dir } , )",
	},
	{
		file: "tools/verify/test/with-statements.test.ts",
		call: "capture",
		tokens:
			'capture ( { command : process . execPath , args : [ path . join ( repo . dir , "forms.cjs" ) ] } , { cwd : repo . dir } , )',
	},
	{
		file: "tools/verify/test/workspace-policy.test.ts",
		call: "capture",
		tokens: 'capture ( { command : "git" , args } , { cwd : root } )',
	},
	{
		file: "tools/verify/test/written-targets.test.ts",
		call: "capture",
		tokens:
			'capture ( { command : process . execPath , args : [ path . join ( repo . dir , "forms.cts" ) ] } , { cwd : repo . dir } , )',
	},
	// run starts the installed tsc, the file typescript/package.json's bin.tsc names, found from the
	// root's package.json, or Node on it when it is a script, never through a shell, in a new temporary
	// folder on the configs the case writes there.
	{
		file: "tools/verify/test/tsc-fidelity.heavy.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( command , [ . . . first , . . . args ] , { cwd : dir , encoding : "utf8" , windowsHide : true , timeout : 120_000 , } )',
	},
	// biome-ignore-end lint/suspicious/noTemplateCurlyInString: the scanner's tokens of templates.
];

// The uses that files of later branches hold and this branch's files don't hold yet, reviewed there. The gate of this
// branch also judges those branches' checkouts (gate.ts --root), so they stand here and travel with every merge; `on`
// is the first branch with the use, and `uses` the file's whole count there.
export const LATER_USES: readonly (Reviewed & { readonly on: string })[] = [
	// The cases read which servers their spy on Node's own listen was called on, to close them, and let one
	// listen fail with an error they make. Neither reaches a file or a program.
	{
		on: "m2",
		file: "apps/hub/test/authz/native-peer-lifecycle.heavy.test.ts",
		call: "mock",
		tokens: "contexts = ( ) = > listen . mock . contexts",
	},
	{
		on: "m2",
		file: "apps/hub/test/authz/native-peer-lifecycle.heavy.test.ts",
		call: "mock",
		tokens: "const server = listen . mock . contexts [ 0 ]",
	},
	{
		on: "m2",
		file: "apps/hub/test/authz/native-peer-lifecycle.heavy.test.ts",
		call: "this",
		tokens:
			'listen . mockImplementationOnce ( function ( this : Server ) { process . nextTick ( ( ) = > this . emit ( "error" , new Error ( "DYTEST listen failure" ) ) ) ; return this ; } )',
	},
	// The case counts the receiver's calls of four of Buffer's own allocators, by the names its list holds,
	// hands each on to the real one and puts all of them back.
	{
		on: "m2",
		file: "apps/hub/test/kernel/sidecar-input.test.ts",
		call: "[computed]",
		tokens: "[ name , buffer [ name ] ]",
	},
	{
		on: "m2",
		file: "apps/hub/test/kernel/sidecar-input.test.ts",
		call: "[computed]",
		tokens:
			"buffer [ name ] = function ( this : unknown , . . . args : unknown [ ] ) : unknown { if ( fromReceiver ( ) ) observation . others ++ ; return Reflect . apply ( original as ( . . . values : unknown [ ] ) = > unknown , this , args ) ; }",
	},
	{
		on: "m2",
		file: "apps/hub/test/kernel/sidecar-input.test.ts",
		call: "[computed]",
		tokens: "for ( const [ name , original ] of originals ) buffer [ name ] = original",
	},
	// The browser's page counts its calls of window.open and hands each on to the real one.
	{
		on: "m3",
		file: "apps/web/e2e/flags.spec.ts",
		call: "this",
		tokens:
			'window . open = function ( this : Window , . . . args : Parameters < Window [ "open" ] > ) { attempts . push ( "window.open" ) ; return Reflect . apply ( open , this , args ) ; }',
	},
	// The case's window is an event target it has just made, and it puts the real one back.
	{
		on: "m3",
		file: "apps/web/test/inbox-workspace-observer.test.ts",
		call: "stubGlobal",
		tokens: 'vi . stubGlobal ( "window" , fixtureWindow )',
	},
	// The case takes the listener it has just added off again.
	{
		on: "m1",
		file: "packages/sdk/test/socket-buffering.test.ts",
		call: "off",
		tokens: 'releases . push ( ( ) = > process . off ( "unhandledRejection" , listener ) )',
	},
	// The case runs a workflow step's own text in bash with an empty PATH. A function named node takes
	// every command of that text and runs a script the case has just written, which only records the
	// arguments: no Turbo, test or app command starts.
	{
		on: "m1",
		file: "tools/ci-checks/src/app-heavy-workflow.test.ts",
		call: "spawnSync",
		tokens:
			// biome-ignore lint/suspicious/noTemplateCurlyInString: the workflow's own text
			'spawnSync ( bash , [ "--noprofile" , "--norc" , "-e" , "-o" , "pipefail" , "-c" , command ] , { cwd : root , encoding : "utf8" , env : { . . . ( process . platform = = = "win32" ? { SystemRoot : process . env . SystemRoot , WINDIR : process . env . WINDIR } : { } ) , PATH : "" , CAPTURE_NODE : process . execPath . replaceAll ( "\\\\" , "/" ) , CAPTURE_SCRIPT : capture . replaceAll ( "\\\\" , "/" ) , CAPTURE_OUTPUT : output , CAPTURE_FAIL : fail ? "1" : "0" , CAPTURE_BROWSER_EXPECTED : browserPath , SPIKES : selected . spikes . join ( "\\n" ) , SPIKE : selected . spikes [ 0 ] ? ? "" , HEAVY : heavy , PLAYWRIGHT_BROWSERS_PATH : effective . PLAYWRIGHT_BROWSERS_PATH = = = "${{ steps.browser-setup.outputs.path }}" ? browserPath : String ( effective . PLAYWRIGHT_BROWSERS_PATH ? ? "" ) , SMOKE : String ( selected . templateSmoke ) , DRAFTYAK_STRICT_SKIPS : String ( effective . DRAFTYAK_STRICT_SKIPS ? ? "" ) , } , } , )',
	},
	{
		on: "m8",
		file: "tools/ci-checks/src/app-heavy-workflow.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( bash , [ "--noprofile" , "--norc" , "-e" , "-o" , "pipefail" , "-c" , command ] , { cwd : root , encoding : "utf8" , env : { . . . ( process . platform = = = "win32" ? { SystemRoot : process . env . SystemRoot , WINDIR : process . env . WINDIR } : { } ) , PATH : "" , CAPTURE_NODE : process . execPath . replaceAll ( "\\\\" , "/" ) , CAPTURE_SCRIPT : capture . replaceAll ( "\\\\" , "/" ) , CAPTURE_OUTPUT : output , CAPTURE_FAIL : fail ? "1" : "0" , SPIKES : selected . spikes . join ( "\\n" ) , HEAVY : selected . heavy . join ( "\\n" ) , SMOKE : String ( selected . templateSmoke ) , DRAFTYAK_STRICT_SKIPS : String ( environment . DRAFTYAK_STRICT_SKIPS ? ? "" ) , } , } , )',
	},
	// The case runs changes.ts beside it as a Node child in a repository it has just made, with the
	// parent's environment and the names a CI event sets.
	{
		on: "m1",
		file: "tools/ci-checks/src/changes.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ script ] , { cwd : repo . dir , encoding : "utf8" , env : { . . . process . env , . . . env } , } )',
	},
	{
		on: "m3",
		file: "tools/ci-checks/src/changes.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( process . execPath , [ path . join ( import . meta . dirname , "changes.ts" ) ] , { cwd : repo . dir , encoding : "utf8" , windowsHide : true , timeout : 10_000 , maxBuffer : 1024 * 1024 , env : { . . . process . env , BASE_SHA : base , HEAD_SHA : head , GITHUB_OUTPUT : output , GITHUB_STEP_SUMMARY : summary , GIT_CONFIG_GLOBAL : config , GIT_CONFIG_NOSYSTEM : "1" , } , } )',
	},
	// The case runs a release step's own text in bash, in a folder it has just made. Functions named pnpm
	// and node take those two commands and only print and exit, so no build or test starts.
	{
		on: "m10",
		file: "tools/ci-checks/src/release-workflow.test.ts",
		call: "spawnSync",
		tokens:
			'spawnSync ( bash , [ "--noprofile" , "--norc" , "-e" , "-o" , "pipefail" , "-c" , command ] , { cwd : temp , encoding : "utf8" , env : { . . . ( process . platform = = = "win32" ? { SystemRoot : process . env . SystemRoot , WINDIR : process . env . WINDIR } : { } ) , PATH : "" , RUNNER_TEMP : temp , GITHUB_OUTPUT : path . join ( temp , "output" ) , GITHUB_STEP_SUMMARY : path . join ( temp , "summary" ) , . . . env , } , } , )',
	},
	// The case runs the Vitest installed for this package on a package it has just made, whose settings
	// take the shared factory by its file URL. The child gets the parent's environment without Vitest's
	// and CI's names, and what the gate under test adds, the strict-skips switch.
	{
		on: "m10",
		file: "tools/verify/test/m10.test.ts",
		call: "capture",
		tokens: "capture ( command , { cwd : folder , env : { . . . clean , . . . options ?. env } } )",
	},
	// The same case of verify:m5, on a workspace with two packages it has just made.
	{
		on: "m5",
		file: "tools/verify/test/m5.test.ts",
		call: "capture",
		tokens: "capture ( command , { cwd , env : { . . . clean , . . . options ?. env } } )",
	},
	// The factory loads the real m1 profile and replaces one function, benchLockWait, by a step that
	// passes; it names no other file.
	{
		on: "m1b",
		file: "tools/verify/test/m1b.test.ts",
		call: "mock",
		tokens:
			'vi . mock ( "../profiles/m1.ts" , async ( importOriginal ) = > { const actual = await importOriginal < typeof import ( "../profiles/m1.ts" ) > ( ) ; return { . . . actual , benchLockWait : ( ) = > ( { name : "bench-lock" , order : 1 , profiles : [ ] , run : async ( ) = > ( { status : "passed" as const } ) , } ) , } ; } )',
	},
	// The heavy settings' cases set CI to no word too, and put it back.
	{
		on: "m1",
		file: "tools/verify/tiers.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "CI" , "" )',
		uses: 2,
	},
	// The cases read the shared settings with CI and the strict-skips switch set to words they name.
	// Neither variable makes a program load a file, and each case puts both back.
	{
		on: "m1",
		file: "tools/verify/tiers.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "DRAFTYAK_STRICT_SKIPS" , strict )',
	},
	// The cases run the Vitest installed for this package on two small heavy files they have just made,
	// whose settings take the shared factory by its file URL. The child gets the parent's environment
	// without Vitest's, CI's and the strict-skips names, a PATH without the folders that hold cargo, and
	// for some runs the strict-skips switch. m11 names the reporter and the reserved excludes too.
	{
		on: "m1",
		file: "tools/verify/tiers.test.ts",
		call: "capture",
		tokens:
			'capture ( { command : process . execPath , args : [ vitest , "run" , "--mode" , "heavy" , "--configLoader" , "native" , . . . filters ] , } , { cwd : dir , env : { . . . env , PATH : withoutCargo , NO_COLOR : "1" , . . . ( strict ? { DRAFTYAK_STRICT_SKIPS : "1" } : { } ) , } , } , )',
	},
	{
		on: "m11",
		file: "tools/verify/tiers.test.ts",
		call: "capture",
		tokens: `capture ( { command : process . execPath , args : [ vitest , "run" , "--mode" , "heavy" , "--configLoader" , "native" , "--reporter=default" , ${SKIPPED_ARGUMENTS} , . . . filters , ] , } , { cwd : dir , env : { . . . env , PATH : withoutCargo , NO_COLOR : "1" , . . . ( strict ? { DRAFTYAK_STRICT_SKIPS : "1" } : { } ) , } , } , )`,
	},
	// The cases of the shared settings' workers and time limits set CI to words they name. The variable
	// makes no program load a file, and each case puts it back.
	{
		on: "m2",
		file: "tools/verify/tiers.test.ts",
		call: "vi",
		tokens: 'vi . stubEnv ( "CI" , ci )',
	},
	// The case runs the Vitest installed for this package on a project it has just made: six small test
	// files that check which worker slot they got. The project's settings take the shared factory by its
	// file URL; the child gets the parent's environment, the case's own CI word and no worker limit.
	{
		on: "m2",
		file: "tools/verify/tiers.test.ts",
		call: "spawnSync",
		tokens: `spawnSync ( process . execPath , [ cli , "run" , "--mode" , "test" , "--reporter=default" , ${SKIPPED_ARGUMENTS} , ] , { cwd : project , env : { . . . process . env , CI : ci , VITEST_MAX_WORKERS : "" } , encoding : "utf8" , windowsHide : true , timeout : 20_000 , maxBuffer : 1024 * 1024 , } , )`,
	},
	// The cases read the shared settings with CI and the strict-skips switch set to words they name.
	// Neither variable makes a program load a file, and each case puts both back.
	{
		on: "m11",
		file: "tools/verify/tiers.test.ts",
		call: "vi",
		tokens: 'if ( ci ! = = undefined ) vi . stubEnv ( "CI" , ci )',
	},
	// heavyVitestConfig's strict-skips plugin adds its reporter to the run's reporters, as the spike
	// kit's does (spikes/kit/vitest.ts); it loads nothing.
	{
		on: "m1",
		file: "vitest.shared.ts",
		call: "configureVitest",
		tokens:
			"configureVitest ( { vitest } : VitestPluginContext ) { vitest . config . reporters . push ( strictSkipsReporter ( vitest , routed ) ) ; }",
	},
];

// A module's scan with each prototype use of a class it imports (classUses) whose origin doesn't hold
// among its unplaced uses: the origin's specifier reaches, by a path, listed modules that each export
// a class or a function declaration under the origin's name, which they bind no other way
// (classExports). A package's or any other module's name may be bound to a built-in constructor,
// whose prototype the use then writes, and a Node built-in's class is one.
function originsHeld(input: ReferenceInput, file: string, read: ScannedModule): ScannedModule {
	const held = new Map<string, boolean>();
	const holds = (origin: ClassOrigin): boolean => {
		const key = JSON.stringify([origin.source, origin.name]);
		const known = held.get(key);
		if (known !== undefined) return known;
		const found = specifierClass(input, "static", origin.source, file);
		const exported = (rel: string): boolean => {
			const target = moduleFile(input, rel);
			const text = target === null ? null : input.text(target);
			if (target === null || text === null) return false;
			const options = { ...moduleOptions(target), esm: esModule(input, target, text) };
			return scanModule(text, options).classExports?.includes(origin.name) === true;
		};
		const result = "follow" in found && found.follow.length > 0 && found.follow.every(exported);
		held.set(key, result);
		return result;
	};
	const unheld = (read.classUses ?? []).filter(
		({ origin }) => origin === undefined || !holds(origin),
	);
	return { ...read, unplaced: [...read.unplaced, ...unheld] };
}

// A Node binary a spike's plugin runner takes from its caller: forwarded by the caller's own
// runner, fetched by a runner that fetches one, or given by the in-container runner's command line.
const NODE_BIN: readonly RunnerBound[] = ["forwarded", "fetched", "argv"];

// The exported runners: the functions a kit, spike or tool module exports that start a child
// process, directly or through another runner, each with the child its call starts. A call of one
// of exec.ts's is read where it stands as that child call (named by the row), by the same rules as
// a direct one. A call of any other is read by lib/imports.ts's runner judge (RunnerShape): the
// program and the places that carry code, where a value the reader can't read as a literal is
// refused unless the row's bounds (RunnerBound) name its shape. A runner a caller stores or passes on
// is judged there too; what a method of a value it returns starts isn't read.
export const RUNNERS: ReadonlyMap<string, ReadonlyMap<string, string | RunnerRow>> = new Map([
	[
		"spikes/kit/docker.ts",
		rows(
			["buildImage", { program: "docker", dockerfile: "@0.dockerfile", bounds: ["file-text"] }],
			["dockerDesktop", fixed("docker")],
			["ensure", { program: "@0.desktop", fallback: "Docker Desktop.exe" }],
			["linuxContainers", fixed("docker")],
			["namedVolume", fixed("docker")],
			["needDocker", { program: "@1.desktop", fallback: "Docker Desktop.exe" }],
			["runInDocker", { program: "docker", cmd: "@0.cmd", bounds: ["container-path"] }],
			["startInDocker", { program: "docker", cmd: "@0.cmd", bounds: ["container-path"] }],
		),
	],
	[
		"spikes/kit/env-live.ts",
		rows(
			["deleteEnvLive", fixed("git")],
			["envLivePath", fixed("git")],
			["loadEnvLive", fixed("git")],
			["saveEnvLive", fixed("git")],
		),
	],
	[
		"spikes/kit/evidence.ts",
		rows(
			["concurrentBuilds", fixed("tasklist")],
			["fingerprint", fixed("git")],
			["sourceState", fixed("git")],
			["writeEvidence", fixed("git")],
		),
	],
	["spikes/kit/exec.ts", rows(["exec", "spawn"], ["execSync", "spawnSync"])],
	[
		"spikes/kit/lock.ts",
		rows(["acquireBenchLock", fixed("tasklist")], ["waitForIdle", fixed("tasklist")]),
	],
	["spikes/kit/node.ts", rows(["nodeBinary", { program: "node", fetches: true }])],
	["spikes/kit/provenance.ts", rows(["EvidenceProvenance", fixed("git")])],
	[
		"spikes/kit/repo.ts",
		rows(
			["git", { program: "git", first: ["-C", "@0"], words: "@1+", bounds: ["identity"] }],
			["gitPaths", fixed("git")],
		),
	],
	["spikes/kit/runner.ts", rows(["main", fixed("node")])],
	[
		"spikes/kit/vitest.ts",
		rows(["capabilities", fixed("docker")], ["spikeVitestConfig", fixed("docker")]),
	],
	["spikes/s01-sqlite3mc/src/matrix.ts", rows(["writeMatrix", fixed("git")])],
	[
		"spikes/s01-sqlite3mc/src/record.ts",
		rows(
			["codeChanged", fixed("git")],
			["codeFingerprint", fixed("git")],
			["writeCodeEvidence", fixed("git")],
			["writeLoadEvidence", fixed("git")],
		),
	],
	["spikes/s02-plugin-sandbox/src/fifo-stdio.ts", rows(["openFifoStdio", fixed("mkfifo")])],
	[
		"spikes/s02-plugin-sandbox/src/spawn.ts",
		rows(["spawnPlugin", { program: "@0.nodeBin", bounds: NODE_BIN }]),
	],
	[
		"spikes/s02-plugin-sandbox/test/escape-matrix.ts",
		rows(
			["runArgvReport", { program: "@0", bounds: NODE_BIN }],
			["runControl", { program: "@0", bounds: NODE_BIN }],
			["runDataDirLink", { program: "@0", bounds: NODE_BIN }],
			["runFixture", { program: "@0", bounds: NODE_BIN }],
			["runPrespawnLink", { program: "@0", bounds: NODE_BIN }],
		),
	],
	[
		"spikes/s02-plugin-sandbox/test/fifo.ts",
		rows(
			["measureSpawnCost", { program: "@0.nodeBin", bounds: NODE_BIN }],
			["spawnCostOrError", { program: "@0.nodeBin", bounds: NODE_BIN }],
		),
	],
	[
		"spikes/s02-plugin-sandbox/test/hub-probes.ts",
		rows(
			["describeFds", fixed("lsof")],
			["fdChange", fixed("lsof")],
			["fifoHolders", fixed("lsof")],
		),
	],
	[
		"spikes/s02-plugin-sandbox/test/memory.ts",
		rows(
			["busyReport", fixed("ps")],
			["killSamplerFor", fixed("tasklist")],
			["powershellSampler", fixed("powershell.exe")],
			["psSampler", fixed("ps")],
			["runUntouched", { program: "@0.nodeBin", bounds: NODE_BIN }],
			["runWatchdogKill", { program: "@0.nodeBin", bounds: NODE_BIN }],
			["samplersFor", fixed("tasklist")],
			["spawnGrower", { program: "@0.nodeBin", bounds: NODE_BIN }],
			["tasklistSampler", fixed("tasklist")],
		),
	],
	[
		"spikes/s02-plugin-sandbox/test/record.ts",
		rows(["codeChanged", fixed("git")], ["recordEvidence", fixed("git")]),
	],
	[
		"spikes/s02-plugin-sandbox/test/s2b.ts",
		rows(
			["runFdAdopt", { program: "@0", bounds: NODE_BIN }],
			["runHubProbe", { program: "@0", bounds: NODE_BIN }],
			["runInspector", { program: "@0", bounds: NODE_BIN }],
			["runTemplatePlugin", { program: "@0", bounds: NODE_BIN }],
			["runV8", { program: "@0", bounds: NODE_BIN }],
			["runValidatorControl", { program: "@0", bounds: NODE_BIN }],
			["spawnFixture", { program: "@0.nodeBin", bounds: NODE_BIN }],
		),
	],
	[
		"spikes/s03-mcp-sdk/test/evidence.ts",
		rows(["codeChanged", fixed("git")], ["codeFingerprint", fixed("git")]),
	],
	[
		"spikes/s05-desktop/tauri-app/scripts/stage-sidecar.ts",
		rows(["hostTriple", fixed("rustc")], ["stageSidecar", fixed("rustc")]),
	],
	[
		"spikes/s05-desktop/test/app.ts",
		rows(
			["App", { program: "draftyak-spike-desktop", words: "@0" }],
			["built", fixed("cargo")],
			["capture", { program: "@0", words: "@1", bounds: NODE_BIN }],
			["codeFingerprint", fixed("git")],
			["goneWithin", fixed("tasklist")],
			["processes", fixed("tasklist")],
			["stillOurs", fixed("tasklist")],
			["writeCodeEvidence", fixed("git")],
		),
	],
	["spikes/s06-slack/test/live-session.ts", rows(["liveTokens", fixed("git")])],
	[
		"spikes/s08-gmail/src/oauth.ts",
		rows(["connect", fixed("xdg-open")], ["openSystemBrowser", fixed("xdg-open")]),
	],
	["spikes/s08-gmail/test/live-cli.ts", rows(["main", fixed("git")])],
	[
		"spikes/s08-gmail/test/live-session.ts",
		rows(
			["credentialsProblem", fixed("git")],
			["deleteEntries", fixed("git")],
			["liveSession", fixed("xdg-open")],
			["runStep", fixed("git")],
			["saveClient", fixed("git")],
			["saveStep", fixed("git")],
			["statusLines", fixed("git")],
		),
	],
	[
		"spikes/s08-gmail/test/provenance.ts",
		rows(
			["codeState", fixed("git")],
			["GmailProvenance", fixed("git")],
			["provenanceFor", fixed("git")],
		),
	],
	["spikes/s09-messages-api/src/client.ts", rows(["liveStub", fixed("git")])],
	[
		"spikes/s09-messages-api/test/live-session.ts",
		rows(["refusalProbe", fixed("git")], ["runLive", fixed("git")], ["runRehearsal", fixed("git")]),
	],
	[
		"spikes/s10-mobile/src/cargo.ts",
		rows(
			["cargo", { program: "cargo", words: "@0" }],
			["crateBuild", fixed("cargo")],
			["hostTarget", fixed("rustc")],
			["run", { program: "@0", words: "@1", bounds: NODE_BIN }],
			["rustcVersion", fixed("rustc")],
			["rustTargetInstalled", fixed("rustc")],
		),
	],
	["spikes/s10-mobile/src/ios.ts", rows(["xcodeReady", fixed("xcrun")])],
	["spikes/s10-mobile/src/tauri.ts", rows(["tauri", { program: "tauri", words: "@0" }])],
	["spikes/s10-mobile/src/toolchain.ts", rows(["capabilities", fixed("rustc")])],
	[
		"spikes/s11-python-runtime/src/launch.ts",
		rows(["spawnPythonPlugin", { program: "@0.nodeBin", bounds: NODE_BIN }]),
	],
	[
		"spikes/s11-python-runtime/test/allowlist.ts",
		rows(
			["runCandidate", { program: "@0.nodeBin", bounds: NODE_BIN }],
			["spawnProduction", { program: "@0.nodeBin", bounds: NODE_BIN }],
			["spawnWithoutFlag", { program: "@0.nodeBin", bounds: NODE_BIN }],
			["spawnWithPreload", { program: "@0.nodeBin", bounds: NODE_BIN }],
		),
	],
	[
		"spikes/s11-python-runtime/test/budgets.ts",
		rows(
			["benchLock", fixed("tasklist")],
			["busyReport", fixed("ps")],
			["coldStart", { program: "@0.nodeBin", bounds: NODE_BIN }],
			["idleRss", { program: "@0.nodeBin", bounds: NODE_BIN }],
			["roundTrip", { program: "@0.nodeBin", bounds: NODE_BIN }],
			["v8Lists", { program: "@0", bounds: NODE_BIN }],
			["wasmCap", { program: "@0.nodeBin", bounds: NODE_BIN }],
			["watchdogKill", { program: "@0.nodeBin", bounds: NODE_BIN }],
		),
	],
	[
		"spikes/s11-python-runtime/test/fingerprint.ts",
		rows(["codeChanged", fixed("git")], ["recordingFingerprint", fixed("git")]),
	],
	[
		"spikes/s11-python-runtime/test/host.ts",
		rows(
			["hostTcpWatcher", fixed("powershell.exe")],
			["specFor", { returns: { nodeBin: "@1" } }],
			["nodeBin", { program: "node", fetches: true }],
		),
	],
	[
		"spikes/s11-python-runtime/test/session.ts",
		rows(
			["runCase", { program: "@0.nodeBin", bounds: NODE_BIN }],
			["runRefusal", { program: "@0.nodeBin", bounds: NODE_BIN }],
		),
	],
	[
		"spikes/s11-python-runtime/test/suite.ts",
		rows(
			["runAudit", { program: "@0.nodeBin", bounds: NODE_BIN }],
			["runAuditNetControl", { program: "@0.nodeBin", bounds: NODE_BIN }],
			["runContract", { program: "@0.nodeBin", bounds: NODE_BIN }],
			["runHostile", { program: "@0.nodeBin", bounds: NODE_BIN }],
			["runPrints", { program: "@0.nodeBin", bounds: NODE_BIN }],
			["runTamper", { program: "@0.nodeBin", bounds: NODE_BIN }],
			["runTimeout", { program: "@0.nodeBin", bounds: NODE_BIN }],
		),
	],
	[
		"spikes/s12-sms/prefetch.ts",
		rows(["gradle", { program: "java", first: ["-jar", "gradle-wrapper.jar"], words: "@0" }]),
	],
	[
		"spikes/s12-sms/src/hub-standin.ts",
		rows(["main", fixed("git")], ["startStandin", fixed("git")]),
	],
	[
		"spikes/s12-sms/src/receive-report.ts",
		rows(
			[
				"main",
				{
					program: "@1.adb.0",
					fallback: "adb",
					words: "@1.adb",
					drop: 1,
					bounds: ["own-file", ...NODE_BIN],
				},
			],
			["readFromAdb", { program: "@0.0", words: "@0", drop: 1, bounds: ["own-file", ...NODE_BIN] }],
			["receive", fixed("git")],
		),
	],
	[
		"spikes/sched-clock/test/nodes.ts",
		rows(
			["probe", fixed("node")],
			["record", fixed("git")],
			["run", { program: "@0", words: "@1", bounds: NODE_BIN }],
		),
	],
	["tools/adr-check/src/adr.ts", rows(["check", fixed("git")])],
	["tools/adr-check/src/cli.ts", rows(["main", fixed("git")])],
	[
		"tools/ci-checks/post-install/windows-supervisor.ts",
		rows(["runWindowsSupervisorDriver", fixed("git")]),
	],
	["tools/ci-checks/src/browser-setup.ts", rows(["installBrowsers", fixed("node")])],
	["tools/ci-checks/src/changes.ts", rows(["classify", fixed("git")])],
	["tools/ci-checks/src/commit-identity.ts", rows(["identitiesBetween", fixed("git")])],
	["tools/ci-checks/src/dco.ts", rows(["commitsBetween", fixed("git")])],
	[
		"tools/ci-checks/src/lib.ts",
		rows(
			["exec", { program: "@0", words: "@1" }],
			["execAsync", { program: "@0", words: "@1" }],
			["git", { program: "git", words: "@0" }],
		),
	],
	[
		"tools/ci-checks/src/native-store.ts",
		rows(
			["admitNativeStore", fixed("git")],
			["runNativeStore", fixed("node")],
			["verifyNativeStoreSource", fixed("git")],
		),
	],
	[
		"tools/ci-checks/src/native-supervisor.ts",
		rows(
			["admitNativeSupervisor", fixed("git")],
			["runNativeSupervisor", fixed("node")],
			["verifyNativeSupervisorSource", fixed("git")],
		),
	],
	["tools/ci-checks/test/temp-repo.ts", rows(["tempRepo", fixed("git")])],
	[
		"tools/fetch-node/fetch-node.mjs",
		rows(
			["dockerSmoke", fixed("docker")],
			["fetchNode", { program: "@1.gpgv", fallback: "gpgv" }],
			["main", { program: "@1.gpgv", fallback: "gpgv" }],
			["verifySignature", { program: "@3", fallback: "gpgv" }],
		),
	],
	["tools/vendor-guard/src/cli.ts", rows(["main", fixed("git")])],
	[
		"tools/vendor-guard/src/scan.ts",
		rows(["listFiles", fixed("git")], ["scanCommits", fixed("git")], ["toplevel", fixed("git")]),
	],
	["tools/vendor-guard/test/helpers.ts", rows(["tempRepo", fixed("git")])],
	["tools/verify/gate.ts", rows(["gateCli", fixed("git")])],
	["tools/verify/lib/bootstrap.ts", rows(["checkStart", fixed("git")])],
	["tools/verify/lib/context.ts", rows(["context", fixed("node")])],
	["tools/verify/lib/gate.ts", rows(["gateWith", fixed("git")], ["runGate", fixed("git")])],
	[
		"tools/verify/lib/inventory-process.ts",
		rows(["runInventoryAfter", fixed("git")], ["startInventoryAfter", fixed("git")]),
	],
	["tools/verify/lib/listing.ts", rows(["listCheckout", fixed("git")])],
	[
		"tools/verify/lib/proof.ts",
		rows(
			["defaults", fixed("git")],
			["defaults.biome", fixed("biome")],
			["defaults.cargo", fixed("cargo")],
			["defaults.tracked", fixed("git")],
			["defaults.turbo", fixed("turbo")],
			["defaults.turboDry", fixed("turbo")],
		),
	],
	[
		"tools/verify/lib/spawn.ts",
		rows(
			["capture", { program: "@0.command", words: "@0.args", bounds: ["forwarded"] }],
			["run", { program: "@0.command", words: "@0.args", bounds: ["forwarded"] }],
		),
	],
	["tools/verify/lib/worktree-inventory.ts", rows(["createInventoryHost", fixed("git")])],
	["tools/verify/m0-prefetch.ts", rows(["prefetchEntry", fixed("git")])],
	["tools/verify/prefetch.ts", rows(["prefetchMain", fixed("pnpm")])],
	[
		"tools/verify/test/temp-repo.ts",
		rows(["realGit", fixed("git")], ["shortAlias", fixed("cmd.exe")], ["tempRepo", fixed("git")]),
	],
	["tools/verify/verify.ts", rows(["main", fixed("git")])],
]);

// The rows of one runner module.
function rows(
	...entries: (readonly [string, string | RunnerRow])[]
): ReadonlyMap<string, string | RunnerRow> {
	return new Map(entries);
}

// A runner that starts one program by its name, its caller giving no program and no words.
function fixed(program: string): RunnerShape {
	return { program };
}

// The names a module imports exec.ts's runners by, by name or through a module that hands them on,
// each with the child process call the runner makes; null where it takes exec.ts by any form but an
// import of named exports alone: a default, namespace or side-effect import, a re-export, a dynamic
// import, of its URL too, a require or a mock, which no reading here follows to the runner's calls.
function runnersOf(
	input: ReferenceInput,
	file: string,
	text: string,
	options: ModuleOptions,
	literals: readonly Literal[],
): Map<string, string> | null {
	const exportsOf = runnerExports(input);
	const calls = (target: string): boolean =>
		[...exportsOf(target).values()].some((row) => typeof row === "string");
	const runners = new Map<string, string>();
	const specifiers = new Set<string>();
	let named = false;
	for (const { kind, value, via } of literals) {
		if (!IMPORT_KINDS.has(kind === "url" ? (via ?? kind) : kind)) continue;
		const target = runnerTarget(input, kind, value, file);
		if (target === null) continue;
		if ([...(RUNNERS.get(target)?.values() ?? [])].some((row) => typeof row === "string")) {
			if (kind !== "static") return null;
			specifiers.add(value);
		}
		if (kind === "static" && calls(target)) named = true;
	}
	if (!named) return runners;
	const clauses = importClauses(text, options);
	if (clauses.some(({ specifier, named }) => specifiers.has(specifier) && !named)) return null;
	for (const { local, imported, specifier } of importedNames(text, options)) {
		const call = loadedRunners(input, "static", specifier, file).get(imported);
		if (typeof call === "string") runners.set(local, call);
	}
	return runners;
}

// The other runners a module may call, which its first reading reads (RunnerShape): the names it
// imports them by, by name or through a module that hands them on, each with its row; the
// namespaces it imports whole, or by a name another module hands one on as; the runners each module
// it loads in place exports; and the module's own exported runners.
function runnerShapes(
	input: ReferenceInput,
	file: string,
	text: string,
	options: ModuleOptions,
): Required<Pick<ModuleOptions, "shapes" | "spaces" | "loads" | "own">> {
	const shapes = new Map<string, RunnerRow | null>();
	const spaces = new Map<string, RunnerSpace>();
	const known = new Map<string, RunnerSpace>();
	const loads = (kind: string, value: string): RunnerSpace => {
		const key = pointerKey(kind, value);
		const space = known.get(key) ?? loadedRunners(input, kind, value, file);
		known.set(key, space);
		return space;
	};
	for (const { local, imported, specifier } of importedNames(text, options)) {
		const found = loads("static", specifier).get(imported);
		if (found === undefined || typeof found === "string") continue;
		if (found !== null && "space" in found) spaces.set(local, found.space);
		else shapes.set(local, found);
	}
	for (const { local, specifier } of forwardedNames(text, options).namespaces) {
		spaces.set(local, loads("static", specifier));
	}
	return { shapes, spaces, loads, own: ownRunners(file) };
}

// The module a specifier of a module's names: the first of specifierClass's files, or of a
// workspace package's entry points for it, that is one.
function runnerTarget(
	input: ReferenceInput,
	kind: string,
	value: string,
	file: string,
): string | null {
	const found = specifierClass(input, kind, value, file);
	let rels: readonly string[] = [];
	if ("follow" in found) rels = found.follow;
	else if ("workspace" in found) {
		const { dir, exports } = found.workspace;
		rels = exports ? exportTargets(input, dir, found.subpath) : [join(dir, found.subpath)];
	}
	for (const rel of rels) {
		const target = moduleFile(input, rel);
		if (target !== null) return target;
	}
	return null;
}

// The runners the module a specifier names exports.
function loadedRunners(
	input: ReferenceInput,
	kind: string,
	value: string,
	file: string,
): RunnerSpace {
	const target = runnerTarget(input, kind, value, file);
	return target === null ? new Map() : runnerExports(input)(target);
}

// Has a module's `name` export a runner too; one it exports already that differs is one of two.
// Whether that changed what it exports.
function handOn(space: Map<string, RunnerExport>, name: string, value?: RunnerExport): boolean {
	if (value === undefined || space.get(name) === value || space.get(name) === null) return false;
	space.set(name, space.has(name) ? null : value);
	return true;
}

// The rows among a module's own runners, by name.
function rowsOf(own: ReadonlyMap<string, string | RunnerRow>): ReadonlyMap<string, RunnerRow> {
	const space = new Map<string, RunnerRow>();
	for (const [name, value] of own) if (typeof value !== "string") space.set(name, value);
	return space;
}

// The runner rows of a module's own: the ones its exported functions forward their callers' values
// to (RunnerShape's forwarded bound).
function ownRunners(file: string): ReadonlyMap<string, RunnerRow> {
	return rowsOf(RUNNERS.get(file) ?? new Map());
}

// A module's own rows by the names it exports, an exported object's methods as a namespace of its
// name.
function exportedRows(module: string): Map<string, RunnerExport> {
	const found = new Map<string, RunnerExport>();
	const methods = new Map<string, Map<string, RunnerExport>>();
	for (const [name, row] of RUNNERS.get(module) ?? []) {
		const [owner = "", method] = name.split(".");
		if (method === undefined) found.set(name, row);
		else methods.set(owner, (methods.get(owner) ?? new Map()).set(method, row));
	}
	for (const [owner, space] of methods) if (!found.has(owner)) found.set(owner, { space });
	return found;
}

// The runners each module exports, per input: its own rows, and those it hands on from another
// module (forwardedNames), where a name it gives itself hides one a star gives.
const RUNNER_EXPORTS = new WeakMap<ReferenceInput, (module: string) => RunnerSpace>();
function runnerExports(input: ReferenceInput): (module: string) => RunnerSpace {
	const cached = RUNNER_EXPORTS.get(input);
	if (cached !== undefined) return cached;
	const known = new Map<string, { readonly space: Map<string, RunnerExport> }>();
	const exportsOf = (module: string): RunnerSpace => {
		const kept = known.get(module);
		if (kept !== undefined) return kept.space;
		// Every module its re-exports reach is read first; then each hands its names on until nothing
		// changes, and only then are they kept.
		const read: typeof known = new Map();
		const links: { from: string; to: string; local: string; imported: string }[] = [];
		const named = new Set<string>();
		const reached = new Set([module]);
		for (const to of reached) {
			if (known.has(to)) continue;
			const space = exportedRows(to);
			read.set(to, { space });
			for (const name of space.keys()) named.add(pointerKey(to, name));
			const held = reservedWord.test(to) && input.inside?.(to) !== true;
			const text = held ? null : input.text(to);
			if (text === null) continue;
			const options = { ...moduleOptions(to), esm: esModule(input, to, text) };
			for (const { local, imported, specifier, kind } of forwardedNames(text, options).reexports) {
				if (local !== "*") named.add(pointerKey(to, local));
				const from = runnerTarget(input, kind ?? "static", specifier, to);
				if (from === null) continue;
				reached.add(from);
				links.push({ from, to, local, imported });
			}
		}
		for (let changed = true; changed; ) {
			changed = false;
			for (const { from, to, local, imported } of links) {
				const source = read.get(from) ?? known.get(from);
				const space = read.get(to)?.space;
				if (source === undefined || space === undefined) continue;
				const star = [...source.space].filter(
					([name]) => name !== "default" && !named.has(pointerKey(to, name)),
				);
				const whole = local === "*" ? star : [[local, source] as const];
				const given = imported === "*" ? whole : [[local, source.space.get(imported)] as const];
				for (const [name, value] of given) changed = handOn(space, name, value) || changed;
			}
		}
		for (const [at, found] of read) known.set(at, found);
		return known.get(module)?.space ?? new Map();
	};
	RUNNER_EXPORTS.set(input, exportsOf);
	return exportsOf;
}

// A file's scan without the uses REVIEWED and LATER_USES name for it, each entry for no more uses than it says: a
// file that holds an entry's use more often holds one no review read, and each of them stays.
function unreviewed<T extends { readonly unplaced: readonly Unplaced[] }>(
	file: string,
	read: T,
): T {
	const entries = [...REVIEWED, ...LATER_USES].filter((entry) => entry.file === file);
	const matches = (entry: Reviewed, item: Unplaced): boolean =>
		entry.call === item.call && entry.tokens === item.tokens;
	const within = (entry: Reviewed): boolean =>
		read.unplaced.filter((item) => matches(entry, item)).length <= (entry.uses ?? 1);
	const named = (item: Unplaced): boolean =>
		entries.some((entry) => matches(entry, item) && within(entry));
	return { ...read, unplaced: read.unplaced.filter((item) => !named(item)) };
}

// --- package.json, tsconfig, Biome and HTML ---

const MANIFESTS = ["package.json", "package.yaml", "package.json5"];

// Workspace packages whose manifests' names are equal in any case: pnpm links a workspace package
// into its dependents by name, so which of their folders a specifier reaches isn't shown by any file
// these checks read. Each of their manifests is refused; a folder with no name takes no part.
function sharedNames(input: ReferenceInput, candidates: Candidates): void {
	const folders = new Map<string, string[]>();
	for (const { dir, name } of input.packages) {
		if (name === null) continue;
		const key = anyCase(name, input.platform);
		folders.set(key, [...(folders.get(key) ?? []), dir]);
	}
	for (const dirs of folders.values()) {
		if (dirs.length < 2) continue;
		for (const dir of dirs) candidates.refuse(join(dir, "package.json"), "unsupported");
	}
}

// One target of a package.json imports map, at the manifest's folder: a ./ path is a module the
// package's # specifiers load, followed as one; a bare target is a package name, which resolves
// through node_modules: a workspace package's is followed as a specifier's is, and a built-in or
// any other package's isn't. A * pattern is subpathPatterns'. Anything else (a ../ or absolute
// path, an encoded or URL form, a bare target that doesn't parse) is a redirection this check
// doesn't follow, and the manifest is refused.
function importsTarget(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	value: string,
): void {
	const bare = bareName(value);
	if (value.startsWith("./") && !/[*%]/.test(value)) {
		const rel = resolveFrom(input.checkout, dirOf(file), value);
		if (rel === OUTSIDE) {
			candidates.refuse(file, "outside");
			return;
		}
		if (rel !== null) {
			// A require may load it, so it is read on Node's route.
			if (unparsedFile(candidates, rel, "node")) candidates.refuse(file, "unsupported");
			moduleTarget(input, candidates, rel, 0, "node");
			return;
		}
	} else if (bare !== null) {
		const found = bareClass(input, bare);
		if ("workspace" in found) {
			workspaceTarget(input, candidates, found.workspace, found.subpath, file);
		}
		return;
	}
	candidates.refuse(file, "unsupported");
}

// Each target of an exports or imports value with its subpath key: every string at any condition
// depth and in fallback arrays. An exports value without "." keys is the "." subpath's. A null
// target excludes, and is left out.
function subpathTargets(field: string, value: Json): (readonly [string, string])[] {
	const found: (readonly [string, string])[] = [];
	const leaves = (key: string, target: Json): void => {
		if (typeof target === "string") found.push([key, target]);
		else if (Array.isArray(target)) for (const item of target) leaves(key, item);
		else if (isObject(target)) for (const [, inner] of target.object) leaves(key, inner);
	};
	const keyed =
		isObject(value) && (field === "imports" || value.object.some(([key]) => key.startsWith(".")));
	if (!keyed) leaves(field === "exports" ? "." : "", value);
	else if (isObject(value)) {
		for (const [key, target] of value.object) {
			leaves(field === "exports" && !key.startsWith(".") ? "." : key, target);
		}
	}
	return found;
}

const starsIn = (text: string): number => text.split("*").length - 1;

// A folder or file name a pattern's fixed parts may give: no empty, . or .. step, no node_modules
// or .git, which no walk enters, and no name Windows trims.
const plainPart = (part: string): boolean =>
	part !== "" &&
	part !== "." &&
	part !== ".." &&
	!/[. ]$/.test(part) &&
	!UNFOLLOWED.has(part.toLowerCase());

// The endings a pattern's match may have, in lower case: its suffix, the suffix's .js-to-.ts twins,
// and, with no usual extension, the suffix with each one added, as moduleTarget tries them.
function endingsOf(suffix: string): string[] {
	const extension = /\.[^./]*$/.exec(suffix)?.[0].toLowerCase() ?? "";
	const twins = (REMAPPED[extension] ?? []).map(
		(twin) => `${suffix.slice(0, -extension.length)}${twin}`,
	);
	const added = KNOWN.test(suffix) ? [] : EXTENSIONS.map((more) => `${suffix}${more}`);
	return [suffix, ...twins, ...added].map((ending) => ending.toLowerCase());
}

// One subpath pattern's target, from its package's folder: a fixed prefix and suffix around one *,
// which may stand for any path. The target must start with ./ and its fixed parts hold plain names:
// a prefix that leaves the package is refused as outside, and a part naming a reserved word, or a
// walk that could reach an allowed root, as reserved. The prefix's folder is then walked, names and
// kinds only, as scan-tsc walks an include root: every entry a match could be must be a regular file
// in the index (a pattern makes any file it matches loadable by name, so an untracked one, ignored
// or not, is refused as unlisted), and no entry a match could lie below may be a link, a junction or
// another kind the walk doesn't enter. A walk that meets node_modules or .git there is unsupported.
// With nothing after the star, every file below the prefix is a match and no folder is.
function patternTarget(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	target: string,
): void {
	const text = target.replaceAll("\\", "/");
	const star = text.indexOf("*");
	const prefix = text.slice(2, star);
	const suffix = text.slice(star + 1);
	const forms = !NOT_A_PATH.test(prefix) && !NOT_A_PATH.test(suffix) && !/[%#]/.test(text);
	if (!text.startsWith("./") || !forms) {
		candidates.refuse(file, "unsupported");
		return;
	}
	const own = input.inside?.(file) === true;
	if (!own && (reservedWord.test(prefix) || reservedWord.test(suffix))) {
		candidates.refuse(file, "reserved");
		return;
	}
	const folders = prefix.split("/");
	const head = folders.pop() ?? "";
	const [tail = "", ...names] = suffix.split("/");
	let depth = 0;
	for (const part of folders) {
		depth += part === ".." ? -1 : 1;
		if (depth < 0) {
			candidates.refuse(file, "outside");
			return;
		}
	}
	const plain =
		folders.every(plainPart) &&
		names.every(plainPart) &&
		head !== "." &&
		head !== ".." &&
		!/[. ]$/.test(tail);
	if (!plain) {
		candidates.refuse(file, "unsupported");
		return;
	}
	const pkg = dirOf(file);
	const base = [pkg, ...folders].filter((part) => part !== "").join("/");
	const within = fold(base === "" ? "" : `${base}/`);
	const allowed = (rel: string): boolean =>
		input.allowedRoots.some((root) => fold(`${rel}/`).startsWith(fold(root)));
	const enters = input.allowedRoots.some((root) => fold(root).startsWith(within)) || allowed(base);
	if (!own && enters) {
		candidates.refuse(file, "reserved");
		return;
	}
	const lead = prefix.toLowerCase();
	const endings = endingsOf(suffix);
	const inPackage = (rel: string): string =>
		(pkg === "" ? rel : rel.slice(pkg.length + 1)).toLowerCase();
	const kind = input.checkout.walk(base, (rel, found) => {
		const name = inPackage(rel);
		const match =
			name.startsWith(lead) &&
			endings.some((end) => name.length >= lead.length + end.length && name.endsWith(end));
		// As a folder, it could hold a match.
		const holds = `${name}/`.startsWith(lead);
		if (!match && !holds) return false;
		if (!own && (reservedWord.test(rel) || allowed(rel))) {
			candidates.refuse(rel, "reserved");
			return false;
		}
		if (UNFOLLOWED.has(baseOf(rel).toLowerCase())) {
			candidates.refuse(file, "unsupported");
			return false;
		}
		if (found === "dir") {
			// With nothing after the star, Node loads only files, so a folder is no match.
			if (match && suffix !== "") candidates.refuse(rel, "dir");
			return holds;
		}
		if (found === "file") {
			if (match && !input.tracked(rel)) candidates.refuse(rel, "unlisted");
		} else if (match || (holds && found !== "hardlink" && found !== "special")) {
			candidates.refuse(rel, found);
		}
		return false;
	});
	if (kind === "link" || kind === "redirect" || kind === "unreadable")
		candidates.refuse(base, kind);
}

// A subpath key or target that ends in a separator: a folder mapping, such as "./gen/": "./gen/",
// which maps every path below a folder. Node no longer honours one, but tsc still expands it.
const FOLDER_MAPPING = /[\\/]$/;

// A package.json's exports and imports subpath patterns: a key holding one * whose targets each
// hold one too, followed by patternTarget. A target or key holding one alone, or more than one, is
// refused as unsupported, and so is a folder mapping, a key or target that ends in /, which these
// checks don't follow.
function subpathPatterns(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	json: JsonObject,
): void {
	for (const [field, value] of json.object) {
		if (field !== "exports" && field !== "imports") continue;
		const done = new Set<string>();
		for (const [key, target] of subpathTargets(field, value)) {
			if (FOLDER_MAPPING.test(key) || FOLDER_MAPPING.test(target)) {
				candidates.refuse(file, "unsupported");
				continue;
			}
			const [keyed, targeted] = [starsIn(key), starsIn(target)];
			if (keyed === 0 && targeted === 0) continue;
			if (keyed !== 1 || targeted !== 1) candidates.refuse(file, "unsupported");
			else if (!done.has(target)) {
				done.add(target);
				patternTarget(input, candidates, file, target);
			}
		}
	}
}

// A Biome config's extends and plugins, top level and in overrides: each ./ or ../ path is a file
// Biome reads, kind-checked as a reference, and a config it extends is followed the same way, to a
// depth of 16; extends may also name the root config, "//". Anything else (a package's config, an
// absolute path, a value that isn't a string) is a redirection this check doesn't follow, and the
// config is refused, as is one it can't parse and one extended past that depth. A listed regular
// config it can't read is refused as unreadable.
function biomeRefs(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	seen: Set<string>,
	depth = 0,
): void {
	if (seen.has(file)) return;
	if (depth > 16) {
		candidates.refuse(file, "unsupported");
		return;
	}
	seen.add(file);
	const listed = input.listed(file);
	const text = listed ? input.text(file) : null;
	if (text === null) {
		// Biome reads a listed config these checks couldn't: too large, holding a NUL byte, or
		// failing to open.
		if (listed && candidates.kindOf(file) === "file") candidates.refuse(file, "unreadable");
		return;
	}
	const json = parseJson(text);
	if (!isObject(json)) {
		candidates.refuse(file, "unparsable");
		return;
	}
	const valuesOf = (holder: JsonObject, key: string): Json[] =>
		holder.object.filter(([name]) => name === key).map(([, value]) => value);
	const itemsOf = (value: Json): (string | null)[] =>
		typeof value === "string"
			? [value]
			: Array.isArray(value)
				? value.map((item: Json) => (typeof item === "string" ? item : null))
				: [null];
	const named = (value: string | null, extended: boolean): void => {
		if (extended && value === "//") return;
		const rel =
			value !== null && /^\.\.?\//.test(value) && !value.includes("%")
				? resolveFrom(input.checkout, dirOf(file), value)
				: null;
		if (rel === null || rel === OUTSIDE) {
			candidates.refuse(file, rel === OUTSIDE ? "outside" : "unsupported");
			return;
		}
		candidates.file(rel);
		if (extended) biomeRefs(input, candidates, rel, seen, depth + 1);
	};
	const plugins = (holder: JsonObject): void => {
		for (const value of valuesOf(holder, "plugins"))
			for (const item of itemsOf(value)) named(item, false);
	};
	for (const value of valuesOf(json, "extends"))
		for (const item of itemsOf(value)) named(item, true);
	plugins(json);
	for (const overrides of valuesOf(json, "overrides")) {
		for (const item of Array.isArray(overrides) ? overrides : []) if (isObject(item)) plugins(item);
	}
}

// The pointers manifestRefs reads from a package.json's parsed fields instead: dependency names and
// specs.
const SPEC_POINTERS = new Set(
	["name", "local", "registry", "workspace", "unsupported"].map((kind) => `manifest:${kind}`),
);

// How a local dependency spec's path is spelled after pnpm's normalising, which leaves no backslash:
// pnpm takes no query, and a spec through node_modules names no folder these checks follow.
const SPEC_READING: Reading = { backslash: "refuse", query: "refuse", nodeModules: "refuse" };

// A local spec's path, from the folder of its manifest (`file`): pnpm links node_modules/<name> to
// that folder, so it is followed only into a workspace package folder whose package name is the
// dependency's own, every one of which is checked in full. One that leaves the checkout, from the
// home folder or a drive's own working folder among them, refuses the manifest as outside; any
// other folder or file, a tarball among them, one in an allowed root and a package under another
// name, as unsupported.
function localSpec(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	name: string,
	value: string,
): void {
	const form = writtenForm(value, SPEC_READING, input.platform);
	if ("refuse" in form) {
		candidates.refuse(file, form.refuse);
		return;
	}
	const rel = resolveFrom(input.checkout, dirOf(file), form.path, input.platform);
	if (rel === OUTSIDE) {
		candidates.refuse(file, "outside");
		return;
	}
	const target = rel === null ? null : packageAt(input, rel);
	if (rel === null || target === null || target.name !== name) {
		candidates.refuse(file, "unsupported");
	} else candidates.folder(rel, MANIFESTS);
}

// What a package.json field other than a dependency field must hold. An entry field the tree rules
// follow (ENTRY_FIELDS) is a string, or browser's or bin's object form, whose bin names pnpm
// links into node_modules/.bin; exports and imports are their own readers'. scripts are
// strings. The others no tool on a gated route reads as a path or a command: npm's metadata,
// what decides whether a package installs, and what only pack and publish read, each in the shape
// npm documents. publishConfig.directory, which pnpm links in the package's place, passes only
// with linkDirectory false.
type Shape = (value: Json) => boolean;
const isString: Shape = (value) => typeof value === "string";
const isBoolean: Shape = (value) => typeof value === "boolean";
const anyOf =
	(...shapes: readonly Shape[]): Shape =>
	(value) =>
		shapes.some((shape) => shape(value));
const listOf =
	(shape: Shape): Shape =>
	(value) =>
		Array.isArray(value) && value.every(shape);
const mapOf =
	(shape: Shape, key: (name: string) => boolean = () => true): Shape =>
	(value) =>
		isObject(value) && value.object.every(([name, inner]) => key(name) && shape(inner));
// A dependency name the shared grammar takes, with no subpath.
const packageName = (name: string): boolean => {
	const parsed = bareName(name);
	return parsed !== null && "name" in parsed && parsed.name === name;
};
const person = anyOf(isString, mapOf(isString));
const bundled = anyOf(
	isBoolean,
	listOf((value) => typeof value === "string" && packageName(value)),
);
const publishConfig: Shape = (value) =>
	isObject(value) &&
	value.object.every(
		([key, inner]) =>
			key === "exports" ||
			(key === "linkDirectory" && typeof inner === "boolean") ||
			(key === "directory" &&
				typeof inner === "string" &&
				value.object.some(([other]) => other === "linkDirectory") &&
				value.object.every(([other, set]) => other !== "linkDirectory" || set === false)),
	);
const ENTRY_SHAPES: Readonly<Record<string, Shape>> = {
	browser: anyOf(
		isString,
		mapOf((value) => typeof value === "string" || value === false),
	),
	bin: anyOf(
		isString,
		mapOf(isString, (name) => !/[\\/]/.test(name) && !name.startsWith(".")),
	),
	exports: () => true,
	imports: () => true,
};
const FIELD_SHAPES: ReadonlyMap<string, Shape> = new Map<string, Shape>([
	...[...MANIFEST_ENTRIES].map((field): [string, Shape] => [
		field,
		ENTRY_SHAPES[field] ?? isString,
	]),
	["scripts", mapOf(isString)],
	...["name", "version", "license", "homepage", "description"].map((field): [string, Shape] => [
		field,
		isString,
	]),
	["private", isBoolean],
	["type", (value) => value === "module" || value === "commonjs"],
	...["keywords", "files", "os", "cpu", "libc"].map((field): [string, Shape] => [
		field,
		listOf(isString),
	]),
	["author", person],
	["contributors", listOf(person)],
	["maintainers", listOf(person)],
	["funding", anyOf(person, listOf(person))],
	["repository", person],
	["bugs", person],
	["engines", mapOf(isString)],
	["sideEffects", anyOf(isBoolean, listOf(isString))],
	[
		"peerDependenciesMeta",
		mapOf(
			mapOf(isBoolean, (name) => name === "optional"),
			packageName,
		),
	],
	["bundleDependencies", bundled],
	["bundledDependencies", bundled],
	["publishConfig", publishConfig],
]);
// The fields Corepack and pnpm read from the root manifest alone.
const ROOT_FIELDS = new Set(["packageManager", "devEngines"]);
// The packages a launcher looks up from the root (lib/tools.ts resolves turbo and Biome, then each
// one's platform binary through it), in any case: Node answers a lookup of the root's own name from
// its exports before node_modules, so a root manifest that takes one of these names, or sets
// exports at all, could answer it with the root's own files.
const toolName = (name: string): boolean => {
	const folded = anyCase(name);
	return (
		folded === "turbo" ||
		folded === "@biomejs/biome" ||
		folded.startsWith("@turbo/") ||
		folded.startsWith("@biomejs/")
	);
};

// A package.json's top-level fields: each dependency field, read as pnpm 11.28.6 reads it, must be
// an object of strings whose keys are package names the shared grammar takes. A spec in a local
// form is followed as localSpec says, a registry or workspace: range passes (it names no file of
// the checkout, or the workspace package of the dependency's own name), and any other form refuses
// the manifest as unsupported. Every other field must be one FIELD_SHAPES holds, in its shape,
// or, in the root manifest, one of ROOT_FIELDS; any other refuses the manifest as unsupported. The
// root manifest may take no exports field and no tool's name (toolName). A postcss field, its key as
// JSON decodes it, refuses the manifest, the root's too, whatever FIELD_SHAPES and ROOT_FIELDS hold:
// Vite's PostCSS search takes a config from it (postcss-load-config's packageProp) in each folder
// from where it starts up, the root's among them, and loads the plugins it names.
function manifestRefs(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	json: JsonObject,
	root: boolean,
): void {
	for (const [field, value] of json.object) {
		if (field === "postcss") {
			candidates.refuse(file, "unsupported");
			continue;
		}
		if (root && ROOT_FIELDS.has(field)) continue;
		const named = field === "name" && typeof value === "string" && toolName(value);
		if (root && (field === "exports" || named)) {
			candidates.refuse(file, "unsupported");
			continue;
		}
		if (!DEPENDENCY_FIELDS.has(field)) {
			if (!(FIELD_SHAPES.get(field)?.(value) ?? false)) candidates.refuse(file, "unsupported");
			continue;
		}
		if (!isObject(value)) {
			candidates.refuse(file, "unsupported");
			continue;
		}
		for (const [name, spec] of value.object) {
			if (!packageName(name) || typeof spec !== "string") {
				candidates.refuse(file, "unsupported");
				continue;
			}
			const read = dependencySpec(spec);
			if (read.kind === "local") localSpec(input, candidates, file, name, read.path);
			else if (read.kind === "unsupported") candidates.refuse(file, "unsupported");
		}
	}
}

// A package's own entry points, which a package that imports it by name loads, and its bins, which
// pnpm runs.
const ENTRY_POINTERS = new Set(
	["main", "module", "types", "typings", "bin", "browser", "jsnext:main", "jsnext", "exports"].map(
		(key) => `manifest:${key}`,
	),
);

// A script token the tree rule anchors at its package's folder (one that reads as a path, and any
// other but a flag or one with a $ or %): a command may run or read it from there, the folder pnpm
// runs scripts in, so it is checked as a module Node could load from there. One that leaves the
// checkout refuses the manifest: /dev/null too, which on Windows names a file on the current drive,
// one from a drive's own working folder (C:x, which cmd.exe runs from there with each extension),
// and one that starts with ~, which the shell pnpm runs scripts with on Linux and macOS expands to a
// home folder. One that holds a backslash names two files, as sh reads it as an escape and cmd.exe
// as a separator, and is refused. Tokens are free text, so a name Windows trims is refused only in a
// token that starts with ./ or ../.
function scriptToken(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	anchor: string,
	value: string,
): void {
	if (value.startsWith("~")) {
		candidates.refuse(file, "outside");
		return;
	}
	if (value.includes("\\")) {
		candidates.refuse(file, "unsupported");
		return;
	}
	const rel = resolveFrom(input.checkout, anchor, value);
	if (rel === OUTSIDE) candidates.refuse(file, "outside");
	else if (rel !== null) moduleTarget(input, candidates, rel);
	else {
		const why = unfollowedPath(input.checkout, anchor, value);
		const relative = relativeLiteral(value.replaceAll("\\", "/"));
		if (why === "outside" || (why === "unsupported" && relative)) candidates.refuse(file, why);
	}
}

// A word of a script as sh rebuilds it, once the double quotes around it are removed; whether it
// held any; and whether it is settled, as it is unless it stands for a form outside the grammar
// shCommands reads.
interface ShWord {
	readonly text: string;
	readonly quoted: boolean;
	readonly settled: boolean;
}

// The reserved words that open a compound command, in a command word's place.
const SH_RESERVED = new Set(["if", "case", "for", "while", "until"]);

// A script's commands as sh reads them, each the words it holds, in a closed grammar over the
// characters a script may hold (otherCharacters): words, each in double quotes or none, and the
// separator &&. A reserved word in a command word's place (SH_RESERVED) stands as a word that isn't
// settled. Any other character, which refuses its script's manifest, is a word's text here.
function shCommands(script: string): ShWord[][] {
	const commands: ShWord[][] = [];
	let words: ShWord[] = [];
	let text = "";
	let started = false;
	let quoted = false;
	const end = (): void => {
		if (started) words.push({ text, quoted, settled: true });
		text = "";
		started = false;
		quoted = false;
	};
	const command = (): void => {
		end();
		const first = words[0];
		if (first !== undefined && SH_RESERVED.has(first.text)) words[0] = { ...first, settled: false };
		if (words.length > 0) commands.push(words);
		words = [];
	};
	let at = 0;
	while (at < script.length) {
		const char = script.charAt(at);
		if (char === " ") {
			end();
			at += 1;
		} else if (script.startsWith("&&", at)) {
			command();
			at += 2;
		} else if (char === '"') {
			const close = script.indexOf('"', at + 1);
			const after = close < 0 ? script.length : close;
			text += script.slice(at + 1, after);
			started = true;
			quoted = true;
			at = after + 1;
		} else {
			text += char;
			started = true;
			at += 1;
		}
	}
	command();
	return commands;
}

// The words of a script as sh reads them, every command's in order.
const shWords = (script: string): ShWord[] => shCommands(script).flat();

// Whether a script holds a character outside those it may hold (otherCharacters), or a form outside
// the grammar shCommands reads, wherever it stands: what such a script runs, or which config tsc
// builds, isn't known here. Also refused: a command that hands tsc's project option anything but
// one config's name (unpinnedProject), hands tsc a file of more arguments (tscResponse), a dash
// word the repository's scripts don't hand it (tscOption), or any other word it may build or read
// (tscOperand); one that runs tsc or pnpm past its first word, but tsc as node's file word
// (wrappedRun); one that hands a program a word in double quotes that may run tsc or pnpm as a
// command of its own (quotedCommand); one that hands pnpm a dash word the repository's scripts
// don't hand it (pnpmOption), runs pnpm with no --filter (unfilteredPnpm), or runs a script by pnpm
// with words past its name (scriptArguments); a script that cmd.exe reads otherwise than sh as its
// quotes start it (CMD_LEADING); and a command whose first word holds a mark cmd.exe reads
// otherwise than sh (CMD_START).
function unsettledScript(script: string): boolean {
	if (otherCharacters(script)) return true;
	if (CMD_LEADING.test(script)) return true;
	return shCommands(script).some((words) => {
		const texts = words.map(({ text }) => text);
		if (CMD_START.test(texts[0] ?? "")) return true;
		if (wrappedRun(texts)) return true;
		if (unpinnedProject(words) || tscResponse(texts)) return true;
		if (tscOption(texts)) return true;
		if (tscOperand(words)) return true;
		if (quotedCommand(words)) return true;
		if (pnpmOption(texts)) return true;
		if (unfilteredPnpm(texts)) return true;
		if (scriptArguments(texts)) return true;
		return words.some(({ settled }) => !settled);
	});
}

// Whether a script holds a character, or a form of one, outside those it may hold, which sh, dash
// and cmd.exe, which pnpm runs scripts with on Windows, read alike in the forms shCommands reads:
// letters, digits, a space, - . / @ = : _ and the double quote (SCRIPT_CHARACTERS), and an & only in
// && (SCRIPT_AND); a double quote only around a whole word, past a blank or an & (SCRIPT_QUOTE), as
// cmd.exe reads one that starts a script otherwise (CMD_LEADING reads blanks before it). Anything
// else refuses the manifest, wherever it stands: a ;, a | or a >, which sh reads as a command's end,
// a pipe or a redirection, where cmd.exe reads a ; as text and a digit past an = before a > as the
// redirection's descriptor; a backslash, a caret, a %, a $, a single quote or a backquote, which sh
// and cmd.exe read otherwise; a parenthesis, a brace, a bracket, a *, a ?, a ~, a ! or a #, which sh,
// cmd.exe or pnpm may read as more than its text; a comma, a tab or a line feed, at which they split
// otherwise; and any other character, printable ASCII or not.
const SCRIPT_CHARACTERS = /^[A-Za-z0-9 ./@=:_"&-]*$/;
const SCRIPT_AND = /&&/g;
const SCRIPT_QUOTE = /(?<=[ &])"[^"]*"(?=$|[ &])/g;
function otherCharacters(script: string): boolean {
	if (!SCRIPT_CHARACTERS.test(script)) return true;
	if (script.replace(SCRIPT_AND, "").includes("&")) return true;
	return script.replace(SCRIPT_QUOTE, "").includes('"');
}

// Whether a command's words hold one that a blank or an & splits, as only a word in double quotes
// may, with a word that runs tsc or pnpm as the gate's script reader splits it (runsTsc,
// pnpmArguments): a program such as sh -c or concurrently runs such a word as a command of its own,
// which the readings here, of a command's own words, don't read.
const QUOTED_SPLIT = /[ &]/;
function quotedCommand(words: readonly ShWord[]): boolean {
	return words.some(({ text }) => {
		if (!QUOTED_SPLIT.test(text)) return false;
		const parts = text.split(SCRIPT_SPLIT);
		return parts.some(runsTsc) || pnpmArguments(parts) !== null;
	});
}

// Whether a command's words hold a word that runs tsc anywhere but its first word or the file word
// right after node, or one that runs pnpm anywhere but its first word (runsTsc, PNPM_WORD): a
// program before it, such as env -C or xargs, may run it in another folder or hand it more words,
// from a file or its input, which no reading here follows.
function wrappedRun(words: readonly string[]): boolean {
	return words.some((word, at) => {
		if (at === 0) return false;
		if (runsTsc(word)) return at !== 1 || words[0] !== "node";
		return PNPM_WORD.test(lastPart(word) ?? "");
	});
}

// What cmd.exe reads otherwise than sh in a command's first word: an @ at its start, which it reads
// past before the name it runs, and an = anywhere in it, which it reads as a blank, so that it runs
// the name before the =, or past it at the word's start, and hands the command what follows. sh
// reads one word there, or a NAME=value word as an assignment and runs the next word.
const CMD_START = /^@|=/;

// A script in the characters it may hold (otherCharacters) that cmd.exe, which pnpm runs scripts
// with on Windows, reads otherwise than sh, as command-shadows reads the workspace's manifests: one
// that only blanks start before a double quote, whose first and last quotes /s drops.
const CMD_LEADING = /^ +"/;

// A script token that names a JSON file with no separator: a config a tool reads by that name
// from its package's folder, tsc -p's among them, which tsc reads whether or not the listing holds
// it. Each is checked from that folder by name and kind, as a file a reference names: missing, or a
// regular, listed file. A name Windows trims to one ends .json and dots. The tokens are the gate's
// script reader's, and the words sh rebuilds (shCommands).
const JSON_NAME = /\.json\.*$/i;
function scriptConfigs(candidates: Candidates, file: string, json: JsonObject): void {
	for (const [, script] of scriptEntries(json) ?? []) {
		const words = shWords(script).filter(({ settled }) => settled);
		for (const token of [...script.split(SCRIPT_SPLIT), ...words.map(({ text }) => text)]) {
			if (JSON_NAME.test(token) && !SCRIPT_PATH.test(token)) {
				candidates.file(join(dirOf(file), token));
			}
		}
	}
}

// How a browser and Vite read a URL a page or stylesheet names: a backslash as a slash, so it is
// refused on every platform, and a query or fragment cut off.
const PAGE_URL: Reading = { backslash: "refuse", query: "cut", nodeModules: "refuse" };
const WEB_URL = /^https?:/i;
// A one-letter scheme, which URL parsing reads as one and Windows as a drive.
const DRIVE_SCHEME = /^[A-Za-z]:/;

// One URL a page or stylesheet of `file` names, a first-hop file the browser or Vite fetches as
// named, from the file's folder (a leading slash read from there too, as Vite's root): missing, or
// a regular, listed file. With `web`, an http: or https: URL is inert; any other scheme, a leading
// //, and what writtenForm refuses refuse the file.
function urlTarget(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	value: string,
	web: boolean,
): void {
	if (web && WEB_URL.test(value)) return;
	const form = writtenForm(value, PAGE_URL, input.platform);
	if ("refuse" in form) {
		candidates.refuse(file, form.refuse);
		return;
	}
	if (DRIVE_SCHEME.test(form.path)) {
		candidates.refuse(file, "unsupported");
		return;
	}
	const rel = resolveFrom(
		input.checkout,
		dirOf(file),
		form.path.replace(/^\//, ""),
		input.platform,
	);
	if (rel === OUTSIDE) candidates.refuse(file, "outside");
	else if (rel === null) candidates.refuse(file, "unsupported");
	else candidates.file(rel);
}

// A stylesheet's @import and url() values (lib/imports.ts's stylesheet), each a first-hop file. A
// form no reader here follows (a string argument of image-set and the other functions that fetch
// one, composes … from, @value … from) refuses it as unsupported, and one whose comment, string or
// url() is still open at its end as unparsable. A page's style elements and attributes are read
// the same way, and their refusals name the page.
function cssRefs(input: ReferenceInput, candidates: Candidates, file: string, text: string): void {
	const style = stylesheet(text);
	if (style.open) {
		candidates.refuse(file, "unparsable");
		return;
	}
	if (style.unsupported) candidates.refuse(file, "unsupported");
	for (const value of style.urls) urlTarget(input, candidates, file, value, true);
}

// The attributes a page may hold that name no file: those that name none in any element, and the
// ones each element's own rules read as data.
const PAGE_DATA = new Set([
	...["id", "class", "lang", "dir", "title", "hidden", "role", "charset", "name", "content"],
	...["type", "rel", "media", "sizes", "crossorigin", "integrity", "nomodule", "async", "defer"],
	...["referrerpolicy", "loading", "decoding", "fetchpriority", "width", "height", "alt"],
	...["colspan", "rowspan", "align", "valign", "border", "cellpadding", "cellspacing"],
	...["bgcolor", "color", "for", "value", "placeholder", "disabled", "checked", "selected"],
	...["readonly", "required", "label", "target", "tabindex", "method", "xmlns", "property", "as"],
	"nonce",
]);
// The URLs an a or area element's href names that a browser leaves to another program or site.
const ANCHOR_URL = /^(?:https?|mailto|tel):/i;
// The elements HTML reads otherwise: base moves where every URL of the page resolves, svg and math
// hold foreign content, which HTML reads in states this reader doesn't follow, noscript holds text
// where scripts run and markup where they don't (as Vite parses a page), and plaintext makes the
// rest of the page text.
const PAGE_ELEMENTS = new Set(["base", "svg", "math", "noscript", "plaintext"]);

// One URL a page names in a followed value: an empty value and a fragment name no file, and nor
// does a web, mail or phone URL in an a or area element's href; any other is a first-hop file.
function pageUrl(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	value: string,
	anchor: boolean,
): void {
	if (value === "" || value.startsWith("#")) return;
	if (anchor && ANCHOR_URL.test(value)) return;
	urlTarget(input, candidates, file, value, false);
}

// A page's import map: an object whose only key is imports, an object of string targets, each a
// URL from the page's folder. scopes, any other key, a target that isn't a string and one that
// ends in /, which maps a folder, refuse the page; JSON that doesn't parse leaves it unparsable.
function importMap(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	text: string,
): void {
	const json = parseJson(text);
	if (!isObject(json)) {
		candidates.refuse(file, "unparsable");
		return;
	}
	for (const [key, imports] of json.object) {
		if (key !== "imports" || !isObject(imports)) {
			candidates.refuse(file, "unsupported");
			continue;
		}
		for (const [, target] of imports.object) {
			if (typeof target !== "string" || target.endsWith("/"))
				candidates.refuse(file, "unsupported");
			else pageUrl(input, candidates, file, target, false);
		}
	}
}

// A page (lib/imports.ts's page): each URL its src, href, xlink:href, poster, data, background,
// action, formaction, srcset and imagesrcset values name; its inline scripts, read as modules in
// its folder; its import maps; and its style elements and attributes, read as stylesheets. A page
// that ends inside a comment or a tag is unparsable. Refused as unsupported: a value holding a
// character reference this reader doesn't decode, a refresh, an event handler, srcdoc and any
// other attribute on neither list, a base, svg, math, noscript or plaintext element, a script
// holding <!--, and a script of another type that holds text.
function htmlRefs(input: ReferenceInput, candidates: Candidates, file: string, text: string): void {
	const html = page(text);
	if (html.open) {
		candidates.refuse(file, "unparsable");
		return;
	}
	if (html.escaped || html.selected || html.elements.some((name) => PAGE_ELEMENTS.has(name))) {
		candidates.refuse(file, "unsupported");
	}
	for (const { element, name, value, unknown, urls } of html.attributes) {
		const anchor = name === "href" && (element === "a" || element === "area");
		if (unknown && (urls !== null || name === "style")) candidates.refuse(file, "unsupported");
		else if (urls !== null) for (const url of urls) pageUrl(input, candidates, file, url, anchor);
		else if (name === "style") cssRefs(input, candidates, file, value);
		else if (name === "http-equiv") {
			if (value.trim().toLowerCase() === "refresh") candidates.refuse(file, "unsupported");
		} else if (!PAGE_DATA.has(name) && !/^(?:aria|data)-/.test(name)) {
			candidates.refuse(file, "unsupported");
		}
	}
	const scope = { checked: false };
	for (const script of html.scripts) {
		if (script.kind === "importmap") importMap(input, candidates, file, script.text);
		else if (script.kind === "other") {
			if (script.text.trim() !== "") candidates.refuse(file, "unsupported");
		} else if (!script.src) inlineScript(input, candidates, file, script.text, scope);
	}
	for (const style of html.styles) cssRefs(input, candidates, file, style);
}

// The pointers whose * patterns subpathPatterns follows.
const PATTERNED = new Set(["manifest:exports", "manifest:imports"]);

// Each pointer of a package.json but dependency names and specs, which manifestRefs reads: each
// script token that may name a file, its entry points and its imports map's targets, and its subpath
// patterns. One that leaves the checkout refuses the file that names it. A stylesheet is cssRefs',
// and a page htmlRefs'; references() reads a tsconfig key by key (tsconfigRefs).
function configRefs(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	text: string,
): void {
	const kind = fileKind(file);
	if (kind === "css") {
		cssRefs(input, candidates, file, text);
		return;
	}
	if (kind === "html") {
		htmlRefs(input, candidates, file, text);
		return;
	}
	const pointers = pointersOf(file, text);
	if (pointers === "unparsable") {
		candidates.refuse(file, "unparsable");
		return;
	}
	const json = kind === "manifest" ? parseJson(text) : undefined;
	for (const { value, anchor, field } of pointers ?? []) {
		// Node's resolver decodes a %, and reads a backslash, a query and a fragment otherwise than the
		// path followed here, in an entry point and in every exports target, a pattern's among them.
		if (ENTRY_POINTERS.has(field) && anchor !== null) {
			const form = writtenForm(value.replaceAll("*", "x"), NAME_READING, input.platform);
			if ("refuse" in form) {
				candidates.refuse(file, form.refuse);
				continue;
			}
		}
		if (PATTERNED.has(field) && value.includes("*")) continue;
		if (SPEC_POINTERS.has(field)) continue;
		if (field === "manifest:scripts") {
			if (anchor !== null) scriptToken(input, candidates, file, anchor, value);
			continue;
		}
		if (anchor === null) continue;
		if (field === "manifest:imports") {
			importsTarget(input, candidates, file, value);
			continue;
		}
		const rel = resolveFrom(input.checkout, anchor, value);
		if (rel === OUTSIDE) {
			candidates.refuse(file, "outside");
			continue;
		}
		if (rel === null) {
			// A * in main, bin or another entry field but exports names no one module.
			const pattern = ENTRY_POINTERS.has(field) && value.includes("*");
			const why = pattern ? "unsupported" : unfollowedPath(input.checkout, anchor, value);
			if (why !== null) candidates.refuse(file, why);
			continue;
		}
		if (ENTRY_POINTERS.has(field)) moduleTarget(input, candidates, rel);
	}
	if (!isObject(json)) return;
	manifestRefs(input, candidates, file, json, dirOf(file) === "");
	subpathPatterns(input, candidates, file, json);
	scriptConfigs(candidates, file, json);
	if (redirectsTypes(json) || unsettledScripts(json)) candidates.refuse(file, "unsupported");
}

// A package.json's scripts, each with its name; none where it sets no scripts. null where its
// scripts value isn't an object, or holds a script that isn't a string: pnpm runs such a value by
// its string form, an array of one command as that command, and runs an array's items by their
// index, which no reading here follows.
function scriptEntries(json: Json | undefined): readonly (readonly [string, string])[] | null {
	const scripts = isObject(json) ? json.object.find(([key]) => key === "scripts")?.[1] : undefined;
	if (scripts === undefined) return [];
	if (!isObject(scripts)) return null;
	const entries: (readonly [string, string])[] = [];
	for (const [name, script] of scripts.object) {
		if (typeof script !== "string") return null;
		entries.push([name, script]);
	}
	return entries;
}

// Whether a package.json's scripts aren't read here (scriptEntries), or one holds a word sh can't
// settle here where it matters (unsettledScript).
function unsettledScripts(json: JsonObject): boolean {
	const scripts = scriptEntries(json);
	return scripts === null || scripts.some(([, script]) => unsettledScript(script));
}

// Whether a package.json sets typesVersions, from which tsc reads types by its own version: files
// these checks never name, so it is refused, whatever its value.
function redirectsTypes(json: JsonObject): boolean {
	return json.object.some(([key]) => key === "typesVersions");
}

// --- tsconfig ---

// biome-ignore lint/suspicious/noTemplateCurlyInString: tsconfig's template variable for a project's folder.
const CONFIG_DIR = "${configDir}";
// A types entry names a package, or a path when it starts like one: relative, from a slash or from
// a drive.
const TYPES_PATH = /^(?:\.\.?(?:[\\/]|$)|[\\/]|[A-Za-z]:)/;
// A baseUrl that names no folder below the config's own: from a slash, a drive or a scheme.
const ANCHORLESS = /^(?:[A-Za-z][A-Za-z\d+.-]*:|[\\/])/;

// How a compiler option's value must be shaped, which also says how it is followed.
type OptionShape =
	| "boolean"
	| "name"
	| "names"
	| "path"
	| "output"
	| "paths"
	| "types"
	| "folders"
	| "resolution"
	| "baseUrl"
	| "unchecked"
	| "refused";

// Flags that switch how tsc checks, emits or reports the files it already reads, or that make it
// read fewer (noResolve, noLib); none names a file. resolveJsonModule's .json imports and
// noUncheckedSideEffectImports's side-effect imports are module references refs-modules follows.
// noCheck, which turns the checks off, isn't one of them.
const INERT_FLAGS = [
	"declaration",
	"emitDeclarationOnly",
	"erasableSyntaxOnly",
	"isolatedDeclarations",
	"isolatedModules",
	"noEmit",
	"noEmitOnError",
	"noFallthroughCasesInSwitch",
	"noResolve",
	"noUncheckedIndexedAccess",
	"noUncheckedSideEffectImports",
	"noUnusedLocals",
	"noUnusedParameters",
	"resolveJsonModule",
	"rewriteRelativeImportExtensions",
	"skipLibCheck",
	"strict",
	"verbatimModuleSyntax",
	"allowUnreachableCode",
	"allowUnusedLabels",
	"alwaysStrict",
	"exactOptionalPropertyTypes",
	"forceConsistentCasingInFileNames",
	"noImplicitAny",
	"noImplicitOverride",
	"noImplicitReturns",
	"noImplicitThis",
	"noPropertyAccessFromIndexSignature",
	"skipDefaultLibCheck",
	"strictBindCallApply",
	"strictBuiltinIteratorReturn",
	"strictFunctionTypes",
	"strictNullChecks",
	"strictPropertyInitialization",
	"useUnknownInCatchVariables",
	"noLib",
	"allowSyntheticDefaultImports",
	"declarationMap",
	"downlevelIteration",
	"emitBOM",
	"emitDecoratorMetadata",
	"esModuleInterop",
	"experimentalDecorators",
	"inlineSourceMap",
	"inlineSources",
	"preserveConstEnums",
	"removeComments",
	"sourceMap",
	"stripInternal",
	"useDefineForClassFields",
	"diagnostics",
	"explainFiles",
	"extendedDiagnostics",
	"listEmittedFiles",
	"listFiles",
	"noErrorTruncation",
	"pretty",
	"traceResolution",
];

// Every compiler option these checks know, by its exact name, with its value's shape. Followed:
// allowJs, and checkJs where no layer sets allowJs, which widen what scan-tsc picks up;
// moduleResolution, whose lookup moduleTarget's candidates model; paths, types, typeRoots and
// rootDirs; and outDir, declarationDir and tsBuildInfoFile, where tsc writes its output and reads
// its build info back. baseUrl is refused once its path is checked for outside, moduleSuffixes
// whatever its value, and noCheck, a boolean, but for a reviewed declarations-only build
// (DECLARATIONS_ONLY). Inert: INERT_FLAGS; jsx, module, target, newLine and moduleDetection, each one
// name of an emit or checking form; and lib, the names of tsc's own library files. rootDir opens
// nothing, but it decides where tsc writes: a source outside it is written beside the source, where
// besideSources checks. A Map, so a name every object has, such as constructor, is no option.
const TSCONFIG_OPTIONS: ReadonlyMap<string, OptionShape> = new Map<string, OptionShape>([
	["allowJs", "boolean"],
	["checkJs", "boolean"],
	["moduleResolution", "resolution"],
	["paths", "paths"],
	["types", "types"],
	["typeRoots", "folders"],
	["rootDirs", "folders"],
	["outDir", "output"],
	["declarationDir", "output"],
	["tsBuildInfoFile", "output"],
	["baseUrl", "baseUrl"],
	["moduleSuffixes", "refused"],
	["noCheck", "unchecked"],
	...INERT_FLAGS.map((name): [string, OptionShape] => [name, "boolean"]),
	["jsx", "name"],
	["module", "name"],
	["target", "name"],
	["newLine", "name"],
	["moduleDetection", "name"],
	["lib", "names"],
	["rootDir", "path"],
]);

// The declarations-only builds that may set noCheck, each by its path below the root and the
// SHA-256 of its text: a config tsc -p builds for declarations alone, which tsc -b never reaches, as
// no config references or extends it, its name isn't tsconfig.json and only its own build script,
// which no other script runs, names it (DECLARATIONS_SCRIPTS). With noCheck, tsc checks none of the
// files a project reads, so tsc -b passes whatever they hold: any other config that sets it is
// refused, and so is a project whose extends chain holds one that does.
export const DECLARATIONS_ONLY: ReadonlyMap<string, string> = new Map([
	[
		"tools/doctor/tsconfig.declarations.json",
		"8180381643fe84d489ca9488ed8a0687457dab299f29ab3702638b2a0797b3e9",
	],
]);

// Whether a config is one of the reviewed declarations-only builds: its path and its text's hash.
const declarationsOnly = (file: string, text: string): boolean =>
	DECLARATIONS_ONLY.get(file) === createHash("sha256").update(text).digest("hex");

// The scripts each reviewed declarations-only build is held to: its package.json, and its build and
// typecheck scripts, each by its name with its text as reviewed. The build script runs tsc -p on it,
// and the typecheck runs tsc -b, which never reaches it. tsc -b or tsc -p on such a config checks
// none of the files it reads, so a typecheck that runs it, by name or through the build script,
// passes whatever they hold.
const DECLARATIONS_SCRIPTS: ReadonlyMap<
	string,
	{ readonly manifest: string; readonly reviewed: ReadonlyMap<string, string> }
> = new Map([
	[
		"tools/doctor/tsconfig.declarations.json",
		{
			manifest: "tools/doctor/package.json",
			reviewed: new Map([
				["build", "tsc -p tsconfig.declarations.json"],
				["typecheck", "tsc -b"],
			]),
		},
	],
]);

// A path's last part as a command resolves the path and a file system that ignores case reads the
// name: past empty and . parts, with each .. taking away the part before it, and without the dots
// and blanks the name ends in, which Windows drops. "" for a path that names the folder it starts
// from; null where no name is left to read: a .. that climbs past the path's start, which leaves
// the name to the folder a command runs in, or a part of dots and blanks alone.
function lastPart(path: string): string | null {
	const parts: string[] = [];
	for (const part of path.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === ".." && parts.length > 0 && parts.at(-1) !== "..") parts.pop();
		else parts.push(part);
	}
	const name = spelled(parts.at(-1) ?? "").replace(/[. ]+$/, "");
	return name === "" && parts.length > 0 ? null : name;
}

// A pnpm filter's selector as pnpm reads one in the characters a script may hold
// (otherCharacters): past an optional ... before it, a name or a path, given if not empty.
function selectorParts(selector: string): string[] {
	const rest = selector.replace(/^\.\.\./, "");
	return rest === "" ? [] : [rest];
}

// Whether a pnpm command's words (pnpmArguments) hold a word that starts with a dash, other than
// the options the repository's scripts hand pnpm, each exactly as they spell it (PNPM_OPTIONS):
// pnpm's option parser reads an option past any number of leading dashes, by an abbreviation of its
// name, among a cluster of short options or past an =, so no reading here follows what another
// such word does.
const PNPM_OPTIONS = new Set(["--fail-if-no-match", "--filter"]);
function pnpmOption(words: readonly string[]): boolean {
	const rest = pnpmArguments(words) ?? [];
	return rest.some((word) => word.startsWith("-") && !PNPM_OPTIONS.has(word));
}

// The words a command hands pnpm: those past the first word that runs pnpm, by its last part
// (lastPart), as Windows takes pnpm.cmd for pnpm, and pn, which pnpm 11 installs to run pnpm too;
// null where no word runs pnpm.
const PNPM_WORD = /^(?:pnpm|pn)(?:\.[a-z0-9]+)?$/;
function pnpmArguments(words: readonly string[]): readonly string[] | null {
	const pnpm = words.findIndex((word) => PNPM_WORD.test(lastPart(word) ?? ""));
	return pnpm < 0 ? null : words.slice(pnpm + 1);
}

// Whether a command runs pnpm (pnpmArguments) with no --filter among the words it hands pnpm, as
// every pnpm command the repository's scripts hold hands it one. Without one, pnpm runs a script of
// the manifest in the folder the command runs in, and where that manifest sets no start script,
// pnpm start runs node server.js, a file no manifest names. With --filter, pnpm runs the selected
// packages' own scripts alone.
function unfilteredPnpm(words: readonly string[]): boolean {
	const rest = pnpmArguments(words);
	return rest !== null && !rest.includes("--filter");
}

// Whether a pnpm command that runs a script hands it more words (pnpmArguments): any word past the
// script's name, which pnpm hands the script's command, where no reading here follows them. The
// name is the word after run, or else the first word past pnpm's options, as pnpm runs a script by
// a name that is no command of its own, and runs what the words past one of its own, such as exec,
// name. --filter takes the word after it, its selector, and any other word that starts with a dash
// stands alone, as --fail-if-no-match does: pnpmOption refuses the others.
function scriptArguments(words: readonly string[]): boolean {
	const rest = pnpmArguments(words) ?? [];
	let at = 0;
	while (rest[at]?.startsWith("-")) at += rest[at] === "--filter" ? 2 : 1;
	if (rest[at] === "run") at += 1;
	return at + 1 < rest.length;
}

// Whether a script word may name a package, given the last parts of its folder and of its
// manifest's name (`names`): the word's own last part, or that of its name or path as pnpm reads a
// filter's selector (selectorParts), is one of them, or one has none to read (lastPart). The gate's
// script reader splits a word at an =, so its tokens give what an option takes past one.
function namesPackage(word: string, names: ReadonlySet<string>): boolean {
	return [word, ...selectorParts(word)].some((part) => {
		const name = lastPart(part);
		return name === null || names.has(name);
	});
}

// A reviewed declarations-only build, with the last parts of its package's folder and name.
interface DeclarationsBuild {
	readonly config: string;
	readonly manifest: string;
	readonly reviewed: ReadonlyMap<string, string>;
	readonly names: ReadonlySet<string>;
}

// Whether a script reaches a reviewed declarations-only build: its package's build or typecheck
// script in another text than reviewed; any other script with a word that names the build's file,
// in any folder, as a command may run in another folder than its script's own; and any other script
// that runs its package's build script: one of its own package that holds the word build, or one
// elsewhere that holds it beside a word naming that package, as pnpm's --filter, -C and --dir do.
// Its words are the gate's script reader's tokens and the words sh rebuilds (shCommands), and a
// word sh can't settle here may name the build or the package, or be the word build. Each word is
// read as a path (lastPart): one that a .. leaves no name to read names a folder, never the build's
// file, and may name the package.
function reachesBuild(
	build: DeclarationsBuild,
	file: string,
	name: string,
	script: string,
): boolean {
	const own = file === build.manifest;
	const reviewed = own ? build.reviewed.get(name) : undefined;
	if (reviewed !== undefined) return script !== reviewed;
	const read = shWords(script);
	if (read.some(({ settled }) => !settled)) return true;
	const words = [...script.split(SCRIPT_SPLIT), ...read.map(({ text }) => text)];
	if (words.some((word) => lastPart(word) === lastPart(build.config))) return true;
	if (!words.some((word) => word.toLowerCase() === "build")) return false;
	return own || words.some((word) => namesPackage(word, build.names));
}

// The scripts of a listed package.json (scriptEntries), each with its name; none for any other file.
function manifestScripts(
	input: ReferenceInput,
	file: string,
): readonly (readonly [string, string])[] | null {
	const text = fileKind(file) === "manifest" ? input.text(file) : null;
	return text === null ? [] : scriptEntries(parseJson(text));
}

// The reviewed declarations-only builds that a listed package.json's script reaches
// (reachesBuild), and every one where a listed package.json's scripts aren't read here, as such a
// script may run any of them.
function scriptedBuilds(input: ReferenceInput): ReadonlySet<string> {
	const builds = [...DECLARATIONS_SCRIPTS].map(
		([config, { manifest, reviewed }]): DeclarationsBuild => {
			const text = input.text(manifest);
			const json = text === null ? undefined : parseJson(text);
			const name = isObject(json) ? json.object.find(([key]) => key === "name")?.[1] : undefined;
			const folder = lastPart(dirOf(manifest));
			const named = typeof name === "string" ? lastPart(name) : null;
			const names = new Set([folder, named].filter((part): part is string => part !== null));
			return { config, manifest, reviewed, names };
		},
	);
	const named = new Set<string>();
	for (const file of input.files) {
		const scripts = manifestScripts(input, file);
		for (const build of builds) {
			if (scripts === null) named.add(build.config);
			for (const [name, script] of scripts ?? []) {
				if (reachesBuild(build, file, name, script)) named.add(build.config);
			}
		}
	}
	return named;
}

// One name of letters, digits, dots and dashes; one of lib's, of letters, digits and dots.
const OPTION_NAME = /^[A-Za-z0-9.-]+$/;
const LIB_NAME = /^[A-Za-z0-9.]+$/;
// The module resolutions whose lookup moduleTarget's candidates follow, in any case.
const RESOLUTIONS = new Set(["node16", "nodenext", "bundler"]);

const onlyStrings = (value: Json): value is readonly string[] =>
	Array.isArray(value) && value.every((item) => typeof item === "string");

// A path as tsc compares it where the file system ignores case: NFC, in lower case.
const spelled = (rel: string): string => rel.normalize("NFC").toLowerCase();

// tsc's reading of the shared spelling set (writtenForm): a backslash is refused on every platform,
// and a ? or # is part of a name, never a query or fragment.
const TSC_READING: Reading = { backslash: "refuse", query: "refuse", nodeModules: "keep" };

// A tsconfig path value from folder `anchor`, as these checks follow it: the path below the root, or
// what follows a node_modules part, which installed dependencies hold. Outside for one that leaves
// the checkout or starts from a drive's own working folder or the home folder; unsupported for a *
// or ? where `globs` (include and exclude) doesn't allow one, and for every other spelling
// writtenForm refuses: a backslash, a .git part, a %, a character no Windows name holds, a colon
// past a drive's, a name Windows trims or no text.
export type TsPath =
	| { readonly rel: string }
	| { readonly installed: string }
	| { readonly refuse: "outside" | "unsupported" };

export function tsPath(
	input: Pick<ReferenceInput, "checkout" | "platform">,
	anchor: string,
	value: string,
	globs = false,
): TsPath {
	if (resolveFrom(input.checkout, anchor, value, input.platform) === OUTSIDE) {
		return { refuse: "outside" };
	}
	if (!globs && /[*?]/.test(value)) return { refuse: "unsupported" };
	const form = writtenForm(value.replace(/[*?]/g, "_"), TSC_READING, input.platform);
	if ("refuse" in form) return form;
	const text = globs ? value : form.path;
	let parts: string[];
	if (absolutePath(text)) {
		const below = belowRoot(input.checkout, text, input.platform);
		if (below === OUTSIDE) return { refuse: "outside" };
		parts = below.split("/");
	} else parts = [...anchor.split("/"), ...text.split("/")];
	const resolved: string[] = [];
	for (const part of parts) {
		if (part === "..") resolved.pop();
		else if (part !== "" && part !== ".") resolved.push(part);
	}
	const at = resolved.indexOf("node_modules");
	return at < 0 ? { rel: resolved.join("/") } : { installed: resolved.slice(at + 1).join("/") };
}

// What the extends value of `config` names, as these checks follow it (extendsForm): the path
// below the root of the config it extends, which may be missing, or why `config` is refused. A
// drive's own working folder and a path that leaves the checkout are outside, a reserved word is
// reserved, and every other form is unsupported, as is a config listed only under another spelling
// than the one the value resolves to, which tsc reads on Windows and macOS and not on Linux.
export function extendsTarget(
	input: Pick<ReferenceInput, "checkout" | "files" | "platform" | "inside">,
	config: string,
	value: Json,
): { readonly rel: string } | { readonly refuse: "outside" | "unsupported" | "reserved" } {
	if (typeof value === "string" && driveRelative(value)) return { refuse: "outside" };
	const form = extendsForm(value);
	if (form === null) return { refuse: "unsupported" };
	const path = tsPath(input, dirOf(config), form.path);
	if ("refuse" in path) return path;
	if ("installed" in path) return { refuse: "unsupported" };
	const { rel } = path;
	if (reservedWord.test(rel) && input.inside?.(rel) !== true) return { refuse: "reserved" };
	const other =
		!input.files.includes(rel) && input.files.some((file) => spelled(file) === spelled(rel));
	return other ? { refuse: "unsupported" } : { rel };
}

// The configs scan-tsc and refs-config read as a project's layers: through an extends value that
// extendsTarget follows, to a listed, regular tsconfig they can parse; none for a missing one, and
// "broken" for every other target and form.
export function tsconfigFollow(
	input: Pick<ReferenceInput, "checkout" | "listed" | "files" | "platform" | "inside">,
	object: (rel: string) => JsonObject | null,
): TsconfigFollow {
	return (config, value) => {
		if (value === undefined) return [];
		const target = extendsTarget(input, config, value);
		if ("refuse" in target) return "broken";
		const kind = input.checkout.kindOf(target.rel);
		if (kind === "missing") return [];
		const listed = kind === "file" && input.listed(target.rel);
		const read = listed && fileKind(target.rel) === "tsconfig" && object(target.rel) !== null;
		return read ? [target.rel] : "broken";
	};
}

// tsc's projects among the listed files, each with the layers it reads through extends and whether
// its chain holds a config these checks can't follow (broken), every config that is a layer of some
// project, a project's own among them, and the reviewed declarations-only builds a script names but
// their own (scriptedBuilds).
interface TsconfigModel {
	readonly projects: readonly {
		readonly project: string;
		readonly layers: readonly TsconfigLayer[];
		readonly broken: boolean;
	}[];
	readonly layered: ReadonlySet<string>;
	readonly scripted: ReadonlySet<string>;
}

function tsconfigModel(input: ReferenceInput): TsconfigModel {
	const objects = new Map<string, JsonObject | null>();
	const object = (rel: string): JsonObject | null => {
		const known = objects.get(rel);
		if (known !== undefined) return known;
		const text = input.listed(rel) ? input.text(rel) : null;
		const json = text === null ? undefined : parseJson(text);
		const found = isObject(json) ? json : null;
		objects.set(rel, found);
		return found;
	};
	const follow = tsconfigFollow(input, object);
	const projects = tsconfigProjects(input.files, object, input.platform).map((project) => ({
		project,
		...tsconfigLayers(project, object, follow),
	}));
	const layered = new Set(projects.flatMap(({ layers }) => layers.map(({ file }) => file)));
	return { projects, layered, scripted: scriptedBuilds(input) };
}

// Whether a compiler option's value has its shape. No types entry and no paths key holds a ${, and
// a path (rootDir) holds one only in ${configDir}'s leading form, and is spelled as tsc reads it
// (TSC_READING).
function shaped(shape: OptionShape, value: Json): boolean {
	if (shape === "boolean" || shape === "unchecked") return typeof value === "boolean";
	if (shape === "name") return typeof value === "string" && OPTION_NAME.test(value);
	if (shape === "names") return onlyStrings(value) && value.every((name) => LIB_NAME.test(name));
	if (shape === "resolution") {
		return typeof value === "string" && RESOLUTIONS.has(value.toLowerCase());
	}
	if (shape === "paths") {
		return (
			isObject(value) &&
			value.object.every(([key, targets]) => !key.includes("${") && onlyStrings(targets))
		);
	}
	if (shape === "types") return onlyStrings(value) && value.every((entry) => !entry.includes("${"));
	if (shape === "folders") return onlyStrings(value);
	if (shape === "refused") return false;
	if (shape === "path") {
		const at = typeof value === "string" ? configDirAnchor(value, "", "") : "unsupported";
		return at !== "unsupported" && !("refuse" in writtenForm(at.text, TSC_READING));
	}
	return typeof value === "string";
}

// The compiler options that name where tsc writes its output and its build info, which tsc -b reads
// back before it decides what to rebuild.
const OUTPUTS = new Set(["outDir", "declarationDir", "tsBuildInfoFile"]);

// The name a build info file must end in, in any case. tsc -b writes its build info as JSON at
// whatever path tsBuildInfoFile names, so a config's name there gives a later tsc a config these
// checks never read, missing when checked.
const BUILD_INFO_NAME = /\.tsbuildinfo$/i;

// Whether a path is an allowed root or lies in one, which no walk enters.
const inAllowedRoot = (input: ReferenceInput, rel: string): boolean =>
	input.allowedRoots.some((root) =>
		fold(`${rel}/`, input.platform).startsWith(fold(root, input.platform)),
	);

// Each entry below an output folder, by kind alone, reading nothing: tsc writes its output there
// through whatever is in place, so any entry but a real folder or a regular file with one link is
// refused as its kind, and a folder that can't be listed, the output folder itself among them, as
// unreadable. A folder in an allowed root, or one whose path names a reserved word, or such an
// entry, refuses `owner`, the config that names the folder, and isn't entered.
function outputEntries(
	input: ReferenceInput,
	candidates: Candidates,
	owner: string,
	folder: string,
): void {
	const held = (rel: string): boolean =>
		input.inside?.(rel) !== true && (reservedWord.test(rel) || inAllowedRoot(input, rel));
	if (held(folder)) {
		candidates.refuse(owner, "reserved");
		return;
	}
	const start = input.checkout.walk(folder, (rel, kind) => {
		if (held(rel)) {
			candidates.refuse(owner, "reserved");
			return false;
		}
		if (kind !== "dir" && kind !== "file") candidates.refuse(rel, kind);
		return true;
	});
	if (start !== "dir") candidates.refuse(folder, start);
}

// One path a tsconfig field gives, read from folder `anchor`, with what it names checked. A refusal
// of the value itself falls on `owner`: the config that sets it, or the project's config for a value
// read at a project.
function tsconfigPath(
	input: ReferenceInput,
	candidates: Candidates,
	owner: string,
	field: string,
	value: string,
	anchor: string,
): void {
	const unsupported = (): void => candidates.refuse(owner, "unsupported");
	const path = tsPath(input, anchor, value);
	if ("refuse" in path) {
		candidates.refuse(owner, path.refuse);
		return;
	}
	// TypeScript no longer reads baseUrl, and a tool that still does would read paths from there. A
	// paths pattern's target takes whatever its * matches in a specifier, which no check here sees.
	if (field === "baseUrl" || (field === "paths" && value.includes("*"))) {
		unsupported();
		return;
	}
	// What installed dependencies hold isn't followed, and pnpm links a workspace package's own
	// folder there too: a paths target may name a package there, whose name the package-name grammar
	// must read, and any other field through node_modules is refused.
	if ("installed" in path) {
		if (field !== "paths") unsupported();
		if (field === "paths" && bareName(path.installed) === null) unsupported();
		return;
	}
	const { rel } = path;
	const folder = (): boolean => candidates.kindOf(rel) === "dir";
	if (field === "tsBuildInfoFile" && !BUILD_INFO_NAME.test(baseOf(rel))) unsupported();
	if (field === "files") candidates.file(rel);
	else if (OUTPUTS.has(field)) candidates.output(rel, owner, field === "tsBuildInfoFile");
	else if (field === "paths") moduleTarget(input, candidates, rel);
	else if (field === "types") {
		// tsc resolves a relative types entry from the folder of each project that extends this
		// config, which this check doesn't follow; an absolute one is a module path.
		if (relativeLiteral(value)) unsupported();
		else moduleTarget(input, candidates, rel);
	} else if (field === "typeRoots" || field === "rootDirs") {
		// tsc reads type packages from a typeRoots folder, and resolves a module's relative imports
		// through every rootDirs folder; these checks follow neither, so a folder there is refused.
		if (folder()) unsupported();
		else candidates.folder(rel, []);
	}
	if ((field === "outDir" || field === "declarationDir") && folder()) {
		outputEntries(input, candidates, owner, rel);
	}
}

// A tsconfig, read key by key through one switch: extends, in the two path forms extendsTarget
// follows; references, refused; files, a list of file paths; compilerOptions, each option against
// TSCONFIG_OPTIONS; include and exclude, which scan-tsc reads; $schema, a string; and
// compileOnSave, a boolean. Any other key, and a value of another shape, refuses the file as
// unsupported, and nothing it names is read; a path that leaves the checkout refuses it as outside.
// A path value in ${configDir}'s leading form is read here, at the config's own folder, only where
// the config is a layer of no project; each project that takes one reads it (configDirRefs).
function tsconfigRefs(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	text: string,
	model: TsconfigModel,
): void {
	const json = parseJson(text);
	if (!isObject(json)) {
		candidates.refuse(file, "unparsable");
		return;
	}
	const dir = dirOf(file);
	const layer = model.layered.has(file);
	const unsupported = (): void => candidates.refuse(file, "unsupported");
	// The config tsc reads through extends, in a form these checks follow (extendsTarget). They read
	// a config's own fields only when its name is a tsconfig's, so a listed file of another name
	// refuses the one that names it.
	const extended = (value: Json): void => {
		const target = extendsTarget(input, file, value);
		if ("refuse" in target) {
			candidates.refuse(file, target.refuse);
			return;
		}
		candidates.file(target.rel);
		const read = fileKind(target.rel) === "tsconfig";
		if (!read && candidates.kindOf(target.rel) === "file" && input.listed(target.rel))
			unsupported();
	};
	// tsc -b builds each project a config references, and tsc -p reads a referenced project's
	// declaration outputs in place of its sources: neither is followed, so references are refused,
	// whatever they name, once each path is checked for outside.
	const referenced = (value: Json): void => {
		for (const text of stringsOf(value)) {
			const rel = driveRelative(text)
				? OUTSIDE
				: resolveFrom(input.checkout, dir, text, input.platform);
			if (rel === OUTSIDE) candidates.refuse(file, "outside");
		}
		candidates.refuse(file, "unsupported");
	};
	// A path value of `field`, from folder `anchor`, or from this config's own in ${configDir}'s
	// leading form (configDirAnchor); any other ${ refuses the config.
	const named = (field: string, value: string, anchor = dir): void => {
		if (layer && leadingConfigDir(value)) return;
		const at = configDirAnchor(value, anchor, dir);
		if (at === "unsupported") unsupported();
		else tsconfigPath(input, candidates, file, field, at.text, at.anchor);
	};
	const options = (holder: JsonObject): void => {
		// paths from the config's own folder, and from each baseUrl's, where a tool that still reads
		// baseUrl takes them from.
		const bases = holder.object
			.filter(([option]) => option === "baseUrl")
			.flatMap(([, setting]) => stringsOf(setting))
			.map((base) => base.replaceAll(CONFIG_DIR, "."));
		const anchors = [
			dir,
			...bases.filter((base) => !ANCHORLESS.test(base)).map((base) => join(dir, base)),
		];
		for (const [option, setting] of holder.object) {
			const shape = TSCONFIG_OPTIONS.get(option);
			// An option the table doesn't list, or one whose value has another shape: the default refusal.
			const fits = shape !== undefined && shaped(shape, setting);
			// noCheck, but in a reviewed declarations-only build that no other script names.
			const unchecked =
				shape === "unchecked" && (!declarationsOnly(file, text) || model.scripted.has(file));
			if (!fits || unchecked) {
				unsupported();
				continue;
			}
			if (option === "baseUrl") {
				for (const value of stringsOf(setting)) {
					tsconfigPath(input, candidates, file, option, value.replaceAll(CONFIG_DIR, "."), dir);
				}
			} else if (option === "types") {
				// A path, which tsc reads as a module path; or a name, which the package-name grammar must
				// read, of an installed dependency.
				for (const value of stringsOf(setting)) {
					if (TYPES_PATH.test(value)) tsconfigPath(input, candidates, file, option, value, dir);
					else if (bareName(value) === null) unsupported();
				}
			} else if (option === "paths" && isObject(setting)) {
				for (const [, targets] of setting.object) {
					for (const value of stringsOf(targets))
						for (const at of anchors) named(option, value, at);
				}
			} else if (shape === "folders" || shape === "output") {
				for (const value of stringsOf(setting)) named(option, value);
			}
		}
	};
	for (const [key, value] of json.object) {
		switch (key) {
			case "extends":
				extended(value);
				break;
			case "references":
				referenced(value);
				break;
			case "files":
				if (onlyStrings(value)) for (const text of value) named(key, text);
				else unsupported();
				break;
			case "compilerOptions":
				if (isObject(value)) options(value);
				else unsupported();
				break;
			case "include":
			case "exclude":
				// scan-tsc's.
				break;
			case "$schema":
				if (typeof value !== "string") unsupported();
				break;
			case "compileOnSave":
				if (typeof value !== "boolean") unsupported();
				break;
			default:
				unsupported();
		}
	}
}

// The fields whose ${configDir} values refs-config reads at each project, in the order it reads
// them, each with whether it is a compiler option.
const CONFIG_DIR_FIELDS: readonly (readonly [string, boolean])[] = [
	["files", false],
	["outDir", true],
	["declarationDir", true],
	["tsBuildInfoFile", true],
	["paths", true],
	["typeRoots", true],
	["rootDirs", true],
];

// The path values a field's value holds in its shape: an output path's string, paths' targets, or
// a list's strings.
function fieldPaths(field: string, value: Json): readonly string[] {
	if (field === "paths") {
		if (!isObject(value)) return [];
		return value.object.flatMap(([, targets]) => (onlyStrings(targets) ? targets : []));
	}
	if (field === "files" || field === "typeRoots" || field === "rootDirs") {
		return onlyStrings(value) ? value : [];
	}
	return typeof value === "string" ? [value] : [];
}

// Each project's values in ${configDir}'s leading form, each from the last layer that sets its
// field, read at the project's folder as tsc reads them there: a refusal of a value falls on the
// project's config, and a files entry or a paths target names what it names.
function configDirRefs(input: ReferenceInput, candidates: Candidates, model: TsconfigModel): void {
	for (const { project, layers } of model.projects) {
		for (const [field, options] of CONFIG_DIR_FIELDS) {
			const found = tsSetting(layers, field, options);
			if (found === null) continue;
			for (const value of fieldPaths(field, found.value).filter(leadingConfigDir)) {
				const at = configDirAnchor(value, found.layer.dir, dirOf(project));
				if (at !== "unsupported")
					tsconfigPath(input, candidates, project, field, at.text, at.anchor);
			}
		}
	}
}

// A project whose layers set outDir but no tsBuildInfoFile: where tsc then puts the build info it
// reads back depends on outDir, rootDir and the config's name, which no source here settles.
function unpairedOutDirs(candidates: Candidates, model: TsconfigModel): void {
	for (const { project, layers } of model.projects) {
		const outDir = tsSetting(layers, "outDir", true) !== null;
		const unpaired = outDir && tsSetting(layers, "tsBuildInfoFile", true) === null;
		if (unpaired) candidates.refuse(project, "unsupported");
	}
}

// The folder below the root that an output option a project's layer sets names, read at the project
// as tsc reads it; null where these checks can't place it: a value of another shape, a ${ in another
// form, or a path that leaves the checkout, runs through node_modules or is refused as written.
function outputFolder(
	input: ReferenceInput,
	project: string,
	found: { readonly layer: TsconfigLayer; readonly value: Json },
): string | null {
	if (typeof found.value !== "string") return null;
	const at = configDirAnchor(found.value, found.layer.dir, dirOf(project));
	if (at === "unsupported") return null;
	const path = tsPath(input, at.anchor, at.text);
	return "rel" in path ? path.rel : null;
}

// A project that emits, with neither noEmit nor emitDeclarationOnly on, and whose layers set outDir:
// tsc writes each JSON file the project reads into outDir, whatever resolveJsonModule says, a JSON
// module a file imports and a JSON root file a files entry or an include pattern names, where a
// later command may read it as a config or a manifest, which these checks never read. Refused where
// outDir is a folder a command may run in (commandFolders), in any case, or one these checks can't
// place (outputFolder), as one a layer they can't follow may set is, and wherever resolveJsonModule
// is on. A project whose layers are all read and set no outDir writes none there.
function emittedJson(input: ReferenceInput, candidates: Candidates, model: TsconfigModel): void {
	const folders = new Set(
		[...commandFolders(input)].map((folder) => anyCase(folder, input.platform)),
	);
	for (const { project, layers, broken } of model.projects) {
		const on = (option: string): boolean => tsSetting(layers, option, true)?.value === true;
		if (on("noEmit") || on("emitDeclarationOnly")) continue;
		const found = tsSetting(layers, "outDir", true);
		if (found === null && !broken) continue;
		const placed = found === null ? null : outputFolder(input, project, found);
		const read = placed === null || folders.has(anyCase(placed, input.platform));
		if (read || (found !== null && on("resolveJsonModule"))) {
			candidates.refuse(project, "unsupported");
		}
	}
}

// The folders below the root that the projects' layers name as outDir or declarationDir, each where
// these checks place it (outputFolder).
function outputFolders(input: ReferenceInput, model: TsconfigModel): string[] {
	return model.projects.flatMap(({ project, layers }) =>
		["outDir", "declarationDir"].flatMap((option) => {
			const found = tsSetting(layers, option, true);
			const placed = found === null ? null : outputFolder(input, project, found);
			return placed === null ? [] : [placed];
		}),
	);
}

// The values a listed package.json's scripts hand tsc's project option, and the operands they hand
// tsc, each as written, in the gate's script reader's words and sh's (tscProjectValues,
// tscOperands); tsconfig.json for a command that runs tsc with neither, which reads the
// tsconfig.json of the folder it runs in.
function scriptConfigWords(input: ReferenceInput, file: string): string[] {
	const words: string[] = [];
	const token = (text: string): ShWord => ({ text, quoted: false, settled: true });
	for (const [, script] of manifestScripts(input, file) ?? []) {
		for (const command of [script.split(SCRIPT_SPLIT).map(token), ...shCommands(script)]) {
			const projects = tscProjectValues(command);
			const operands = tscOperands(command);
			for (const value of projects) if (value !== undefined) words.push(value.text);
			for (const { text } of operands) words.push(text);
			const tsc = command.some(({ text }) => runsTsc(text));
			if (tsc && projects.length === 0 && operands.length === 0) words.push("tsconfig.json");
		}
	}
	return words;
}

// A config at or below a project's outDir or declarationDir (outputFolders), in any case, where an
// earlier tsc may write it as a JSON file the project reads before a later tsc reads it, missing or
// not when checked: the extends value of a project's layer refuses that layer, and a value a listed
// package.json's script hands tsc's project option, an operand it hands tsc, or the tsconfig.json
// it leaves tsc to find (scriptConfigWords), each read from every folder a command may run in
// (commandFolders), refuses the manifest.
function outputConfigs(input: ReferenceInput, candidates: Candidates, model: TsconfigModel): void {
	const outputs = outputFolders(input, model).map((folder) => anyCase(folder, input.platform));
	const within = (rel: string): boolean => {
		const key = anyCase(rel, input.platform);
		return outputs.some(
			(folder) => folder === "" || key === folder || key.startsWith(`${folder}/`),
		);
	};
	for (const { layers } of model.projects) {
		for (const { file, json } of layers) {
			const value = json.object.findLast(([key]) => key === "extends")?.[1];
			const target = value === undefined ? null : extendsTarget(input, file, value);
			if (target !== null && "rel" in target && within(target.rel)) {
				candidates.refuse(file, "unsupported");
			}
		}
	}
	const folders = commandFolders(input);
	for (const file of input.files) {
		const reaches = (value: string): boolean =>
			[...folders].some((folder) => {
				const rel = resolveFrom(input.checkout, folder, value, input.platform);
				return typeof rel === "string" && within(rel);
			});
		if (scriptConfigWords(input, file).some(reaches)) candidates.refuse(file, "unsupported");
	}
}

// A project whose extends chain holds another config that sets noCheck, whatever the project's own:
// tsc may check none of its files. That config is refused itself, but for a reviewed
// declarations-only build, which holds the option for its own build alone.
function uncheckedChains(candidates: Candidates, model: TsconfigModel): void {
	for (const { project, layers } of model.projects) {
		const unchecked = (layer: TsconfigLayer): boolean =>
			layer.file !== project && tsSetting([layer], "noCheck", true) !== null;
		if (layers.some(unchecked)) candidates.refuse(project, "unsupported");
	}
}

// The build info file tsc -b reads back, and writes, for a project whose layers set neither
// tsBuildInfoFile nor outDir: beside the project's config, named for it, and checked as any build
// info path is. tsc drops the extension only when it is .json exactly, so a config named .JSON names
// both its own and the one tsc -b gives the tsconfig.json it finds in a folder.
function defaultBuildInfo(candidates: Candidates, model: TsconfigModel): void {
	for (const { project, layers } of model.projects) {
		const set = (key: string): boolean => tsSetting(layers, key, true) !== null;
		if (set("tsBuildInfoFile") || set("outDir")) continue;
		for (const stem of new Set([project.replace(/\.json$/, ""), project.replace(/\.json$/i, "")])) {
			candidates.output(`${stem}.tsbuildinfo`, project, true);
		}
	}
}

// The files tsc writes for a source, by the source's extension, in place of it: its JavaScript and
// its declarations, as TypeScript's emitter names them (getOutputExtension and its declarations'
// counterpart), each with a map. Under jsx preserve, a .tsx or .jsx source's JavaScript keeps .jsx;
// these checks take any jsx value, so both are named.
const EMITTED: ReadonlyMap<string, readonly string[]> = new Map([
	[".ts", [".js", ".d.ts"]],
	[".tsx", [".js", ".jsx", ".d.ts"]],
	[".js", [".js", ".d.ts"]],
	[".jsx", [".js", ".jsx", ".d.ts"]],
	[".mts", [".mjs", ".d.mts"]],
	[".mjs", [".mjs", ".d.mts"]],
	[".cts", [".cjs", ".d.cts"]],
	[".cjs", [".cjs", ".d.cts"]],
]);

// A source's extension, in any case, and a declaration file's ending, as tsc reads one: tsc writes
// nothing for a declaration file.
const SOURCE = /\.[cm]?[jt]sx?$/i;
const DECLARATION = /\.d\.(?:[cm]?ts|[^/]*\.ts)$/;

// Each path tsc may write beside a source (EMITTED), and beside one whose extension isn't in lower
// case also the source's own path with .js and with its declarations' .d<extension>.ts added, as
// tsc takes no such extension off. Each is checked by kind alone, reading nothing, as any output
// path is (Candidates.output), so a link or a hard link there is refused.
function besideSource(candidates: Candidates, file: string): void {
	const extension = SOURCE.exec(file)?.[0] ?? "";
	const known = extension.toLowerCase();
	const stem = file.slice(0, -extension.length);
	const outputs = (EMITTED.get(known) ?? []).map((output) => `${stem}${output}`);
	if (known !== extension) outputs.push(`${file}.js`, `${file}.d${extension}.ts`);
	for (const output of outputs) {
		candidates.output(output, file);
		candidates.output(`${output}.map`, file);
	}
}

// Each source on disk that git doesn't list, outside node_modules, .git (each in any case) and the
// allowed roots, by a walk of names and kinds alone, whether or not anything these checks read
// imports it: tsc compiles one it reaches in a way they don't know, and writes beside it all the
// same. A JavaScript one counts only where some project reads JavaScript (`js`). Refused as its
// kind: an unlisted link in a source's place, or that isn't shown to lead to a file, and a folder
// that is a redirect or can't be listed, as sources may lie behind each. An unlisted path that names
// a reserved word is refused as reserved, and isn't entered, but for a reserved crate's folder and what
// cargo builds of it in its workspace's target folder.
function unlistedSources(input: ReferenceInput, candidates: Candidates, js: boolean): void {
	const compiled = (rel: string): boolean => {
		const extension = SOURCE.exec(rel)?.[0].toLowerCase() ?? "";
		return extension !== "" && !DECLARATION.test(rel) && (js || extension.includes("ts"));
	};
	const toFile = (link: string): boolean => {
		const real = input.checkout.realpathOf(link);
		if (typeof real === "string") return false;
		const kind =
			real.rel === null ? input.checkout.kindOutside(real.abs) : input.checkout.kindOf(real.rel);
		return kind === "file" || kind === "hardlink";
	};
	const { crates } = input.checkout;
	const builds = crates.map(({ root }) => `${dirOf(root.slice(0, -1))}/target/`);
	input.checkout.walk("", (rel, kind) => {
		if (UNFOLLOWED.has(baseOf(rel).toLowerCase()) || inAllowedRoot(input, rel)) return false;
		if (input.listed(rel)) return true;
		const own = inCrate(crates, `${rel}/`) || builds.some((folder) => rel.startsWith(folder));
		if (reservedWord.test(rel) && !own) {
			candidates.refuse(rel, "reserved");
			return false;
		}
		if (kind === "file" || kind === "hardlink") {
			if (compiled(rel)) besideSource(candidates, rel);
			return true;
		}
		if (kind === "dir" || kind === "special") return true;
		if (kind === "link" && !compiled(rel) && toFile(rel)) return true;
		candidates.refuse(rel, kind);
		return true;
	});
}

// The text from each /* of a source to the next */: every block comment it holds, and more where a
// string or a line comment holds either mark.
function blockComments(text: string): string[] {
	const found: string[] = [];
	for (let from = text.indexOf("/*"); from >= 0; ) {
		const end = text.indexOf("*/", from + 2);
		if (end < 0) break;
		found.push(text.slice(from + 2, end));
		from = text.indexOf("/*", end - 1);
	}
	return found;
}

// A jsxImportSource pragma and its value, as tsc reads one: in any case, past blanks or tabs, up to
// the next blank, tab or line break, where a value may be a pragma too. tsc adds one of the value's
// two runtime modules (JSX_RUNTIMES).
const JSX_PRAGMA = /@jsximportsource(?=[\t ]+([^\t\n\r ]+))/gi;

// What may stand between the words of a JSDoc import: a star, as a comment's line starts with, or
// any character but printable ASCII, every blank and line break tsc reads there among them.
const GAP = /[^!-)+-~]*/y;
// What an @import tag may hold before its text in the form read here: names, commas, braces, stars
// and GAP's characters.
const CLAUSE = /[^!"#%&'()+\-./:;<=>?@[\\\]^`|~]*/y;
// A quoted text with no escape and no line break.
const QUOTED = /"([^"\\\r\n]*)"|'([^'\\\r\n]*)'/y;

// The specifiers a block comment's JSDoc hands tsc: an import type's, past its parenthesis or none,
// and an @import tag's, past its from. null for one tsc may read in another form: past a //, in a
// quoted text with an escape, a line break or no end, or past any other mark of a tag.
function jsdocImports(comment: string): (string | null)[] {
	const found: (string | null)[] = [];
	const past = (pattern: RegExp, at: number): number => {
		pattern.lastIndex = at;
		return at + (pattern.exec(comment)?.[0].length ?? 0);
	};
	const quote = (at: number): boolean => comment[at] === '"' || comment[at] === "'";
	const quoted = (at: number): string | null => {
		QUOTED.lastIndex = at;
		const text = QUOTED.exec(comment);
		return text === null ? null : (text[1] ?? text[2] ?? "");
	};
	const last = Math.max(comment.lastIndexOf('"'), comment.lastIndexOf("'"));
	for (const { 0: word, index } of comment.matchAll(/@?\bimport\b/g)) {
		const start = index + word.length;
		let at = past(GAP, start);
		if (comment[at] === "(") at = past(GAP, at + 1);
		if (quote(at)) found.push(quoted(at));
		else if (comment.startsWith("//", at)) found.push(null);
		else if (word.startsWith("@")) {
			const end = past(CLAUSE, start);
			let from = end;
			while (!/[!-)+-~]/.test(comment[from - 1] ?? "")) from--;
			if (quote(end) && comment.endsWith("from", from)) found.push(quoted(end));
			else if (last >= end) found.push(null);
		}
	}
	return found;
}

// The imports tsc takes from a source's block comments, where no code of it names them, each as the
// specifiers it may load, or null for one in a form not read: a .tsx or .jsx source's
// jsxImportSource pragmas, whatever the jsx option, and a JavaScript source's JSDoc imports, where
// some project reads JavaScript (`js`).
export function commentImports(
	file: string,
	text: string,
	js: boolean,
): (readonly string[] | null)[] {
	const extension = SOURCE.exec(file)?.[0].toLowerCase() ?? "";
	const jsx = extension.endsWith("sx");
	const jsdoc = js && extension.includes("js");
	return (jsx || jsdoc ? blockComments(text) : []).flatMap((comment) => {
		const pragmas = jsx ? [...comment.matchAll(JSX_PRAGMA)] : [];
		return [
			...pragmas.map(([, value]) => JSX_RUNTIMES.map((name) => `${value}/${name}`)),
			...(jsdoc ? jsdocImports(comment).map((one) => (one === null ? null : [one])) : []),
		];
	});
}

// A specifier that is an absolute path, which tsc loads from the file system's root (followed only as
// a path below the checkout's root).
const ABSOLUTE_SPECIFIER = /^(?:[A-Za-z]:)?[\\/]/;

// Whether a specifier a comment of `file` holds names a module, followed as a code import's is: a
// path to a file or a folder's own files on disk, a # specifier, or a package or a built-in. One
// that leaves the checkout refuses the file.
function commentTarget(
	input: ReferenceInput,
	candidates: Candidates,
	file: string,
	specifier: string,
): boolean {
	if (specifier.startsWith("#")) {
		packageScope(candidates, dirOf(file));
		return true;
	}
	if (!relativeLiteral(specifier) && !ABSOLUTE_SPECIFIER.test(specifier)) {
		return bareName(specifier) !== null;
	}
	const rel = resolveFrom(input.checkout, dirOf(file), specifier, input.platform);
	if (rel === OUTSIDE) {
		candidates.refuse(file, "outside");
		return true;
	}
	if (rel === null) return false;
	moduleTarget(input, candidates, rel);
	const inside = ["package.json", ...EXTENSIONS.map((extension) => `index${extension}`)];
	return [rel, ...tscCandidates(rel), ...inside.map((name) => join(rel, name))].some((name) => {
		const kind = candidates.kindOf(name);
		return kind !== "missing" && kind !== "dir";
	});
}

// Each import the listed sources' comments hand tsc (commentImports), followed as a code import is
// (commentTarget). One that names nothing, or in a form not read, refuses its source: tsc may add
// whatever is there when it runs, and write beside it.
function commentRefs(input: ReferenceInput, candidates: Candidates, js: boolean): void {
	for (const file of input.files) {
		const text = SOURCE.test(file) ? input.text(file) : null;
		for (const specifiers of text === null ? [] : commentImports(file, text, js)) {
			const named = specifiers?.filter((one) => commentTarget(input, candidates, file, one)) ?? [];
			if (named.length === 0) candidates.refuse(file, "unsupported");
		}
	}
}

// Each path tsc may write beside a source, listed or not (besideSource, unlistedSources), and each
// import a listed source's comments hand tsc (commentRefs), where some project emits, which every
// project does unless its layers set noEmit: tsc writes beside a source with no outDir, with
// declarationDir alone, and for a source outside rootDir, even on a run that fails.
function besideSources(input: ReferenceInput, candidates: Candidates, model: TsconfigModel): void {
	const emits = ({ layers }: { readonly layers: readonly TsconfigLayer[] }): boolean =>
		tsSetting(layers, "noEmit", true)?.value !== true;
	if (!model.projects.some(emits)) return;
	for (const file of input.files) besideSource(candidates, file);
	// As scan-tsc reads it: allowJs, and checkJs where no layer sets allowJs, any value but false.
	const js = model.projects.some(({ layers }) => {
		const found = tsSetting(layers, "allowJs", true) ?? tsSetting(layers, "checkJs", true);
		return found !== null && found.value !== false;
	});
	unlistedSources(input, candidates, js);
	commentRefs(input, candidates, js);
}

// A word that runs tsc, by its last part (lastPart): tsc, or tsc with an extension, as Windows
// takes tsc.cmd for tsc; _tsc, as node may run lib/_tsc.js, the compiler that lib/tsc.js loads in
// later TypeScript 5 releases; tsgo, which runs TypeScript's native compiler; and typescript and
// native-preview, the names of the packages that install tsc and tsgo, alone or with a version
// after an @, as npx and npm exec run a package's one command by the package's name. tsc reads an
// option after one dash or two, by its name or its short name, in any case, so -p, --p, -P,
// -project and --PROJECT each name the config it builds. tsc reads no value after an =, but these
// checks take one there too.
const TSC_WORD = /^(?:_?tsc|tsgo|typescript|native-preview)(?:\.[a-z0-9]+|@.*)?$/;
const PROJECT_OPTION = /^--?(?:p|project)$/i;
const PROJECT_VALUE = /^--?(?:p|project)=(.*)$/i;
const runsTsc = (word: string): boolean => TSC_WORD.test(lastPart(word) ?? "");

// The values a command's words hand tsc with its project option, past a word that runs tsc: the
// word after the option, or its value after an =, in double quotes where its word is. undefined
// where no word follows the option, which a wrapper such as xargs may hand tsc.
function tscProjectValues(words: readonly ShWord[]): (ShWord | undefined)[] {
	const tsc = words.findIndex(({ text }) => runsTsc(text));
	return words.slice(tsc < 0 ? words.length : tsc + 1).flatMap((word, at, rest) => {
		if (PROJECT_OPTION.test(word.text)) return [rest[at + 1]];
		const glued = PROJECT_VALUE.exec(word.text);
		return glued === null ? [] : [{ ...word, text: glued[1] ?? "" }];
	});
}

// The one form of a value tsc's project option may take: a config's name in the folder the command
// runs in, tsconfig, then letters, digits, dots, dashes and underscores, then .json, with no folder
// part and no quote. tsc opens any other value as a path, which tsc, Windows and the shells may read
// apart, or a folder's tsconfig.json.
const PINNED_PROJECT = /^tsconfig[A-Za-z0-9._-]*\.json$/;

// Whether a command's words hand tsc's project option a value (tscProjectValues) in double quotes
// or outside PINNED_PROJECT, or no word, which a wrapper such as xargs fills in.
function unpinnedProject(words: readonly ShWord[]): boolean {
	const unpinned = (value: ShWord | undefined): boolean =>
		value === undefined || value.quoted || !PINNED_PROJECT.test(value.text);
	return tscProjectValues(words).some(unpinned);
}

// Whether a command's words hand tsc a word that starts with @, past a word that runs tsc: a file
// tsc reads more arguments from, its project option among them, which no check here reads.
function tscResponse(words: readonly string[]): boolean {
	const tsc = words.findIndex(runsTsc);
	return tsc >= 0 && words.slice(tsc + 1).some((word) => word.startsWith("@"));
}

// The dash words a command may hand tsc, past a word that runs tsc, each exactly as the
// repository's scripts spell them. tsc reads an option past one dash or two, by its name or its
// short name, in any case, and another may widen what it reads, as --allowJs does, or take a file
// or a folder, as --typeRoots, --tsBuildInfoFile and --generateTrace do, even one named true or
// one that starts with a dash, which no reading here follows.
const TSC_OPTIONS = new Set(["-b", "--noEmit", "-p", "--pretty"]);

// Whether a command's words hand tsc a dash word outside TSC_OPTIONS, past a word that runs tsc.
function tscOption(words: readonly string[]): boolean {
	const tsc = words.findIndex(runsTsc);
	return (
		tsc >= 0 && words.slice(tsc + 1).some((word) => word.startsWith("-") && !TSC_OPTIONS.has(word))
	);
}

// The words a command hands tsc, past a word that runs tsc, that it may build as a project or read
// as a file: any word but a dash word, the project option's value (tscProjectValues), true or false
// right after --pretty, which tsc reads as that option's value, and an @ word (tscResponse).
function tscOperands(words: readonly ShWord[]): ShWord[] {
	const tsc = words.findIndex(({ text }) => runsTsc(text));
	return words.slice(tsc < 0 ? words.length : tsc + 1).filter(({ text }, at, rest) => {
		const before = rest[at - 1]?.text ?? "";
		if (text.startsWith("-") || text.startsWith("@") || PROJECT_OPTION.test(before)) return false;
		return !(before === "--pretty" && (text === "true" || text === "false"));
	});
}

// Whether a command's words hand tsc an operand (tscOperands) in double quotes or outside the one
// form its project option's value may take (PINNED_PROJECT). tsc -b builds each as a project, so the
// checks read one in that form as they read that value (tscConfigValues): by kind from every
// folder, and as one of tsc's projects.
function tscOperand(words: readonly ShWord[]): boolean {
	return tscOperands(words).some(({ text, quoted }) => quoted || !PINNED_PROJECT.test(text));
}

// The values a listed package.json's scripts hand tsc's project option (tscProjectValues), as
// written, and each operand they hand tsc in the form that value takes (tscOperands,
// PINNED_PROJECT); tsconfig.json for a command that runs tsc with neither, which reads the
// tsconfig.json of the folder it runs in, or tsc alone that of the nearest folder above that holds
// one. The words are those of the gate's script reader, a script's tokens, and each of its
// commands' as sh rebuilds them (shCommands). A value or an operand outside that form, and no
// value, refuse their manifest (unsettledScript).
function tscConfigValues(input: ReferenceInput): ReadonlySet<string> {
	const values = new Set<string>();
	const read = (words: readonly ShWord[]): void => {
		const projects = tscProjectValues(words);
		const operands = tscOperands(words);
		for (const value of projects) if (value !== undefined) values.add(value.text);
		for (const { text } of operands) if (PINNED_PROJECT.test(text)) values.add(text);
		const tsc = words.some(({ text }) => runsTsc(text));
		if (tsc && projects.length === 0 && operands.length === 0) values.add("tsconfig.json");
	};
	const token = (text: string): ShWord => ({ text, quoted: false, settled: true });
	for (const file of input.files) {
		for (const [, script] of manifestScripts(input, file) ?? []) {
			read(script.split(SCRIPT_SPLIT).map(token));
			for (const words of shCommands(script)) read(words);
		}
	}
	return values;
}

// The file names of the configs a listed package.json's script hands tsc: each value's last part
// (tscConfigValues, lastPart), where it has a name to read.
function tscConfigNames(input: ReferenceInput): ReadonlySet<string> {
	const names = new Set<string>();
	for (const value of tscConfigValues(input)) names.add(lastPart(value) ?? "");
	names.delete("");
	return names;
}

// The folders a command may run in, below the root ("" for the root itself): each that holds a
// listed file or a folder that does. A script runs in its package's folder, and a command that
// changes the folder may take the next ones only to such a folder (scriptFolders).
function commandFolders(input: ReferenceInput): ReadonlySet<string> {
	const folders = new Set([""]);
	for (const file of input.files) {
		for (let at = dirOf(file); at !== "" && !folders.has(at); at = dirOf(at)) folders.add(at);
	}
	return folders;
}

// The files a listed package.json's script hands tsc -p, or tsc -b as an operand
// (tscConfigValues), whatever their names, each read from every folder a command may run in
// (commandFolders), as a command may run in another folder than its script's own. tsc reads the
// file it is handed as its project's config whatever its name, so each is checked by kind, as a
// file a reference names: missing, or a regular, listed file, whose reach scriptNamedConfigs judges
// by its name. A value outside the one form a command may hand tsc refuses its manifest
// (unsettledScript), and one that leaves the checkout from a folder is the script reader's, which
// reads it from its package's folder.
function scriptProjectFiles(input: ReferenceInput, candidates: Candidates): void {
	const folders = commandFolders(input);
	for (const value of tscConfigValues(input)) {
		if (!lastPart(value)) continue;
		for (const folder of folders) {
			const rel = resolveFrom(input.checkout, folder, value);
			if (typeof rel === "string") candidates.file(rel);
		}
	}
}

// The listed configs a script hands tsc -p, or tsc -b as an operand, by file name in any folder, as
// a command may run in another folder than its script's own (tscConfigNames): each must be one of
// tsc's projects, whose reach the checks here judge, as the reviewed declarations-only builds are.
// Any other is refused: one that sets neither include nor files reads every file below its folder,
// which no check here judges for it.
function scriptNamedConfigs(
	input: ReferenceInput,
	candidates: Candidates,
	model: TsconfigModel,
): void {
	const names = tscConfigNames(input);
	const projects = new Set(model.projects.map(({ project }) => project));
	for (const file of input.files) {
		if (names.has(lastPart(file) ?? "") && !projects.has(file))
			candidates.refuse(file, "unsupported");
	}
}

// A word that starts as a command that changes the folder the next commands run in, in any case, as
// cmd.exe, which pnpm runs scripts with on Windows, reads its own: cd, chdir or pushd, alone or with
// a mark glued to it that cmd.exe reads past, as in cd.., which goes up a folder.
const FOLDER_WORD = /^(?:cd|chdir|pushd)/i;
const FOLDER_COMMAND = /^(?:cd|chdir|pushd)$/i;

// Whether a listed package.json's script may take a command to a folder that holds no listed file,
// where the checks on the configs a script hands tsc don't look (scriptProjectFiles): a word that
// starts as a command that changes the folder (FOLDER_WORD), wherever it stands in a command,
// unless it is that command alone (FOLDER_COMMAND), handed one word past it that names, from every
// folder a command may run in (commandFolders), a file, which no command can run in, or such a
// folder. A path missing when checked from any of them refuses it too, as an earlier command may
// make it there. A word past it that starts with a dash, one that leaves the checkout or one the
// checks can't follow, any other number of words, and a mark glued to it each refuse its manifest,
// as no reading here places the folder each takes the command to.
function scriptFolders(input: ReferenceInput, candidates: Candidates): void {
	const folders = commandFolders(input);
	const folded = new Set([...folders].map((folder) => fold(folder, input.platform)));
	const confined = (word: string): boolean => {
		if (word.startsWith("-")) return false;
		return [...folders].every((folder) => {
			const rel = resolveFrom(input.checkout, folder, word, input.platform);
			if (typeof rel !== "string") return false;
			const kind = input.checkout.kindOf(rel);
			if (kind === "dir") return folded.has(fold(rel, input.platform));
			return kind === "file";
		});
	};
	const strays = (words: readonly ShWord[]): boolean =>
		words.some(({ text }, at) => {
			if (!FOLDER_WORD.test(text)) return false;
			const rest = words.slice(at + 1);
			return !FOLDER_COMMAND.test(text) || rest.length !== 1 || !confined(rest[0]?.text ?? "");
		});
	for (const file of input.files) {
		const scripts = manifestScripts(input, file) ?? [];
		if (scripts.some(([, script]) => shCommands(script).some(strays))) {
			candidates.refuse(file, "unsupported");
		}
	}
}

// Whether a command runs tsc alone: with no project option, no word it builds and no -b, as
// tscConfigValues reads its words. tsc then reads the tsconfig.json of the folder it runs in, or of
// the nearest folder above that holds one.
function tscAlone(words: readonly ShWord[]): boolean {
	const texts = words.map(({ text }) => text);
	const tsc = texts.findIndex(runsTsc);
	if (tsc < 0 || texts.slice(tsc + 1).includes("-b")) return false;
	return tscProjectValues(words).length === 0 && tscOperands(words).length === 0;
}

// A word that takes a command back to the folder an earlier pushd left, in any case, alone or with
// a mark glued to it.
const POPD_WORD = /^popd/i;

// Whether a listed package.json's script runs tsc alone (tscAlone) where no folder from the one its
// command runs in up to the root holds a tsconfig.json: tsc then reads the nearest one above the
// checkout, which no check here reads. A command runs in its package's folder, moved for the next
// ones by each command that changes the folder (FOLDER_COMMAND) with one word past it that names a
// folder; pushd's move lasts until a popd. Any other command that holds a word that starts as one
// (FOLDER_WORD) or a popd (POPD_WORD), wherever it stands, and a move from a folder not known or to
// a path that is no folder, leave the folder of the next ones unknown: tsc alone there passes only
// where the root holds a tsconfig.json, which ends every folder's walk up.
function configAbove(input: ReferenceInput, candidates: Candidates): void {
	const holds = (folder: string): boolean => {
		for (let at = folder; ; at = dirOf(at)) {
			if (input.checkout.kindOf(join(at, "tsconfig.json")) === "file") return true;
			if (at === "") return false;
		}
	};
	const above = (start: string, script: string): boolean => {
		let folder: string | null = start;
		for (const words of shCommands(script)) {
			const texts = words.map(({ text }) => text);
			if (texts.some((text) => FOLDER_WORD.test(text) || POPD_WORD.test(text))) {
				const [command = "", target, ...rest] = texts;
				const plain = FOLDER_COMMAND.test(command) && target !== undefined && rest.length === 0;
				const to: string | typeof OUTSIDE | null =
					plain && folder !== null
						? resolveFrom(input.checkout, folder, target, input.platform)
						: null;
				folder = typeof to === "string" && input.checkout.kindOf(to) === "dir" ? to : null;
			} else if (tscAlone(words) && !holds(folder ?? "")) return true;
		}
		return false;
	};
	for (const file of input.files) {
		const scripts = manifestScripts(input, file) ?? [];
		if (scripts.some(([, script]) => above(dirOf(file), script))) {
			candidates.refuse(file, "unsupported");
		}
	}
}
