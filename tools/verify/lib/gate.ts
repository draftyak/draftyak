import { createHash } from "node:crypto";
import { biomeNegations, reservedWord } from "../../../reserved-tests.ts";
import {
	ALLOWED_DOCS,
	ALLOWED_ROOTS,
	checkLine,
	fileKind,
	isObject,
	type Json,
	type JsonObject,
	PINNED_FILES,
	parseJson,
	RUNNER_CONFIG,
	reaches,
	STOP_LINE,
	tripwire,
	tripwireLines,
	workspacePackages,
} from "../reserved-tripwire.ts";
import type { PinnedFile, ReservedCrate } from "./allowed.ts";
import { type ScanCheck, scan, Walks } from "./discovery.ts";
import { managerProblem, type WorkspaceProblem, workspaceProblem } from "./hooks.ts";
import {
	BIOME_CONFIGS,
	envFolders,
	type GitRunner,
	type Listing,
	LOCKFILE,
	listCheckout,
	listedSet,
	listingLines,
	lockfileProblems,
	packageDirs,
	packageInputs,
	REVIEWED_ENV,
	regularListed,
	viteFiles,
} from "./listing.ts";
import { judgePins, type PinProblem } from "./pins.ts";
import {
	absolutePath,
	bareName,
	buildOutput,
	Candidates,
	cargoFile,
	OUTSIDE,
	pinnedClosure,
	type ReferenceCheck,
	type Refusal,
	references,
	resolveFrom,
} from "./references.ts";
import { anyCase, Checkout, type FsOps, fold, inCrate, type Kind } from "./safe-fs.ts";
import { approvedManager, approvedWorkspace } from "./workspace-policy.ts";

// The input gate: one listing, the kind of every listed path, the tree rules, the references that
// listed files make, the folders that tools scan, the files pnpm and the tools it starts load by
// name, the workspace file, the root manifest's pnpm pin and the root lockfile pnpm reads, the
// names cmd.exe would run in place of a command, and the root scripts a workflow starts, all before
// anything is built or run.

export type GateCheck =
	| "kinds"
	| "tree-rules"
	| "refs-rust"
	| "refs-cargo"
	| "refs-modules"
	| "refs-config"
	| "pinned-files"
	| "scan-pnpm"
	| "scan-tsc"
	| "scan-vitest"
	| "scan-cargo"
	| "scan-verify"
	| "scan-prefetch"
	| "scan-biome"
	| "npmrc"
	| "pnpmfile"
	| "workspace-files"
	| "turbo-configs"
	| "tool-configs"
	| "command-shadows"
	| "root-scripts"
	| "workspace-file"
	| "package-manager"
	| "lockfile"
	| "biome-root";

export const GATE_CHECKS: readonly GateCheck[] = Object.freeze([
	"kinds",
	"tree-rules",
	"refs-rust",
	"refs-cargo",
	"refs-modules",
	"refs-config",
	"pinned-files",
	"scan-pnpm",
	"scan-tsc",
	"scan-vitest",
	"scan-cargo",
	"scan-verify",
	"scan-prefetch",
	"scan-biome",
	"npmrc",
	"pnpmfile",
	"workspace-files",
	"turbo-configs",
	"tool-configs",
	"command-shadows",
	"root-scripts",
	"workspace-file",
	"package-manager",
	"lockfile",
	"biome-root",
]);

export interface GateOptions {
	readonly root: string;
	readonly names?: boolean;
	readonly env?: NodeJS.ProcessEnv;
	readonly fs?: FsOps;
	readonly git?: GitRunner;
	readonly allowedRoots?: readonly string[];
	readonly crates?: readonly ReservedCrate[];
	readonly allowedDocs?: readonly string[];
	readonly pinnedFiles?: readonly PinnedFile[];
}

export interface GateResult {
	readonly ok: boolean;
	// Counts only unless names is set: one check line on a pass; on a refusal, the count lines, a
	// line naming each leftover (LEFTOVER_CHECKS), then the stop line once.
	readonly lines: readonly string[];
	readonly listing: Listing | null;
	readonly tracked: readonly string[];
	// On a pass, the workspace's package names, each to its folder: listed, non-reserved packages
	// only. The turbo launcher takes a <package>#<task> target only for one of them.
	readonly packages?: ReadonlyMap<string, string>;
}

const TRIPWIRE = "reserved tripwire:";
const UNREAD = "none of them was read";

// The checks whose refusal of an ignored regular file names a leftover: a file a build or a test
// may have left where a listed file or a tool's scan reaches it. Its line names it with or without
// --names, unless its path holds a reserved word or lies in an allowed root.
const LEFTOVER_CHECKS: ReadonlySet<GateCheck> = new Set([
	"refs-rust",
	"refs-cargo",
	"refs-modules",
	"refs-config",
	"scan-pnpm",
	"scan-tsc",
	"scan-vitest",
	"scan-cargo",
	"scan-verify",
	"scan-prefetch",
]);
const leftoverLine = (rel: string): string =>
	`${TRIPWIRE} ${rel} is ignored, and a listed file or a tool's scan reaches it (a build or a test may have left it): remove it, or add it to the index`;
// The stop line of a refusal whose every refused path is a leftover, in place of STOP_LINE.
export const LEFTOVER_STOP_LINE: string = `${TRIPWIRE} stopped before anything was built or tested, only for the ignored file(s) named above: remove each one, or add it to the index, and run this again.`;

// Each of the gate's own checks' count line, after the tripwire's.
const COUNTED: Readonly<Record<GateCheck, string>> = {
	kinds: `listed path(s) aren't a regular file in real folders of this checkout (a link, junction, redirect, hard link, folder, special file, or one that couldn't be checked); ${UNREAD}`,
	"tree-rules": "",
	"refs-rust": `file(s) that Rust mod, #[path] or include! declarations name aren't regular, listed files of this checkout, lie outside it or name a reserved word, or a Rust source names one in a form this check doesn't follow; ${UNREAD}`,
	"refs-cargo": `file(s) or folder(s) that Cargo manifests or .cargo configs name aren't regular, listed files in real folders of this checkout or lie outside it, or a manifest, .cargo config or toolchain file couldn't be parsed or sets a key or form this check doesn't follow; ${UNREAD}`,
	"refs-modules": `file(s) or folder(s) that module specifiers (relative, absolute or a workspace package's name), JSDoc and triple-slash references, test mocks, Worker starts or runner configs name, or the package.json a # specifier resolves through, aren't regular, listed files in real folders of this checkout or lie outside it, or a module names one in a form this check doesn't follow or can't read to its end, or a runner config or a module it reads uses Proxy, whose keys this check can't see (write the object out with its keys instead); ${UNREAD}`,
	"refs-config": `file(s) or folder(s) that package.json specs, scripts, entry points and imports maps (a subpath pattern's matches among them, which must be in the index, and a workspace package an imports target names), tsconfig fields, Biome configs' extends and plugins, the configs a tool loads by name (tsdown's among them), HTML URLs, import maps and inline scripts, or CSS references name aren't regular, listed files in real folders of this checkout or lie outside it, or a config can't be read or names one in a form this check doesn't follow; ${UNREAD}`,
	"pinned-files":
		"pinned file(s), the only ordinary ones that may connect to a reserved package or crate, aren't as the reviewed list (PINNED_FILES in allowed.ts) holds them (missing on a branch that should hold them, untracked, no regular file, spelled or filled otherwise, here before their branch, or in another form than a connection's), or are an entry of another form or out of order there, or connect a package whose package.json or turbo.json would start more than the connection does, or are a Rust file whose crate isn't here or that no listed Cargo.toml holds in its src, or lead to file(s) in an allowed reserved root that this gate would refuse in ordinary code",
	"scan-pnpm": `workspace package folder(s) or manifest(s) that pnpm and turbo read aren't regular, listed files in real folders, or are a manifest form this check doesn't read; ${UNREAD}`,
	"scan-tsc": `file(s) or folder(s) tsc would pick up from a project's include folders aren't regular, listed files in real folders, or a project can't be read in the forms this check follows, or its include leaves this checkout or reaches an allowed reserved root; ${UNREAD}`,
	"scan-vitest": `file(s) or folder(s) Vitest, Vite, Babel or Biome would pick up from a package folder or a runner config's include and projects globs aren't regular, listed files in real folders, or are a PostCSS, Babel, browserslist or .env file, which no check here reads, or a node_modules entry below one, from which Node and Vite would resolve a package before the install's, or a projects glob matches a file that isn't a runner config; ${UNREAD}`,
	"scan-cargo": `file(s) or folder(s) Cargo or rustup would pick up from a crate's folders aren't regular, listed files in real folders, or a workspace's glob member leaves this checkout, reaches into an allowed reserved root or takes a form this check doesn't follow; ${UNREAD}`,
	"scan-verify": `step or profile file(s) verify would load aren't regular, listed files in real folders; ${UNREAD}`,
	"scan-prefetch": `spike folder(s) or prefetch script(s) pnpm m0:prefetch would run aren't regular, listed files in real folders; ${UNREAD}`,
	"scan-biome": `Biome config(s), tsconfig or package.json file(s) that Vite and Node read from a module's folder or one above it, file(s) in a __mocks__ folder, which Vitest's mocker loads in a module's place, or link(s) and folder(s) Biome could follow, in a folder Biome scans outside the package folders, aren't regular, listed files in real folders, or are a Babel or browserslist file, which no check here reads, or a node_modules entry elsewhere below the root, from which Node and Vite would resolve a package before the install's; ${UNREAD}`,
	npmrc: `.npmrc path(s) in the root, a package folder or a folder above one; pnpm takes settings from them, node-options among them, before anything it starts; ${UNREAD}`,
	pnpmfile: `.pnpmfile path(s) in the root, a package folder or a folder above one; pnpm loads them on every command it runs, an install among them; ${UNREAD}`,
	"workspace-files": `pnpm-workspace file(s) other than the root's workspace file, in the root, a package folder or a folder above one; pnpm started below one takes its settings, nodeOptions and scriptShell among them; ${UNREAD}`,
	"turbo-configs": `turbo config or cache path(s) in the root or a package folder aren't a listed regular turbo.json, or are a turbo.jsonc, another turbo.json name, the root's .turbo config file or a listed path in the root's .turbo folder, whose cache turbo restores a task's outputs from in place of running it, or are a listed turbo.json anywhere that doesn't parse, holds a key twice in one object, of which turbo reads only the last, sets cacheDir though it isn't the root's, is the root's and doesn't set cacheDir to that cache, holds env lists other than the reviewed ones for its folder, which give a task its variables, or a task keyed for one package, which turbo runs there in place of the task's own, or sets a futureFlags key, whose features no check here follows; turbo reads them for every task it runs; ${UNREAD} but such a turbo.json`,
	"tool-configs": `tsconfig, PostCSS, Babel, browserslist, Biome, .env or package.json file(s) that tsc, Vite, Babel or Biome load by name in the root, a package folder, a folder above one, beside a runner config or in a folder above one aren't a listed regular file, or are a PostCSS, Babel, browserslist or .env file, which no check here reads, or a node_modules entry in a folder above a package folder or in or above a runner config's folder, from which Node and Vite would resolve a package before the install's, or are a listed PostCSS or .env file anywhere else below the root, a listed .env file in the root but the reviewed .env.live.example, or any folder named like an .env file that holds a listed path, since a config can point Vite at any folder, the root among them, and a mode at a file inside such a folder; ${UNREAD} but such an .env.live.example, to hash it`,
	"command-shadows": `entry(ies) in the root or a package folder are named for a command started there (node, pnpm, npm, git or a script's first word) with an extension cmd.exe runs, which it would run from that folder in place of the tool on PATH, or are listed in a node_modules folder, whose .bin pnpm puts first on a script's PATH, or are a package.json whose script this check doesn't follow: a script that isn't a string or a scripts field that isn't an object, which pnpm still runs; a command other than node, pnpm, tsc, vitest, biome, tsdown and tauri, or one of them with an argument it doesn't pin; a command started by a path, which cmd.exe looks up there too; a %, which cmd.exe expands before it splits the line, or a ^ outside double quotes, which cmd.exe uses up before it parses each side of a pipe again; a ;, a parenthesis or a single quote outside double quotes, which cmd.exe reads as text where sh ends a command or quotes a word; a > outside double quotes, as cmd.exe also ends a redirection's target at a comma or = and gives the command the rest; or a form sh or cmd.exe reads differently from this check (an expansion, a glob, a backslash, a quote inside a word, an assignment, an input redirection or a character outside printable ASCII); ${UNREAD}`,
	"root-scripts":
		"root manifest(s) don't hold each script a workflow starts in the root (verify, build and fetch-node) once, as reviewed, or hold a pre or post script for one of them, which pnpm runs around it",
	"workspace-file":
		"workspace file(s) aren't a listed regular file in the approved form; pnpm takes settings from it, nodeOptions and scriptShell among them, before anything it starts",
	"package-manager":
		"root manifest(s) aren't a listed regular file that pins the approved pnpm once, in packageManager and in devEngines.packageManager where set; Corepack and pnpm start the package manager it names",
	lockfile:
		"lockfile(s) aren't a listed regular file in the form this check reads, link a dependency to a folder that isn't the workspace package of its name, give the root's turbo or Biome another version than the reviewed one, mark a package that isn't a reviewed one as having bins, install a required peer that isn't a reviewed one, or lie below the root; pnpm installs and links what the root one names, the bins of each package it marks and of each dependency's required peers among them",
	"biome-root":
		"root Biome config(s) aren't one listed regular biome.json whose files.includes holds the reserved negations, which extends no other config and leaves its linter and formatter on; Biome would lint and format reserved files without the negations, and check nothing a config it reads turns off",
};

const WORKSPACE = "pnpm-workspace.yaml";
const BIOME_ROOT = "biome.json";
const MANIFEST = "package.json";
const TURBO_CACHE = ".turbo/cache";
// The one toolchain file rustup may read: the root's, whose channel CI installs.
const TOOLCHAIN = "rust-toolchain.toml";

// Whether a turbo.json's value moves turbo's cache from TURBO_CACHE: in the root's, a cacheDir key at
// any depth (the top level and the global block each take one) that names another folder, or none
// at the top level, where turbo in a linked worktree would take the main worktree's cache, outside
// the checkout; in any other, a cacheDir key at any depth.
export function movesCache(value: Json, root: boolean): boolean {
	const moved = (inner: Json): boolean => {
		if (typeof inner !== "object" || inner === null) return false;
		if (!isObject(inner)) return inner.some(moved);
		return inner.object.some(
			([key, item]) => (key === "cacheDir" && (!root || item !== TURBO_CACHE)) || moved(item),
		);
	};
	const set = isObject(value) && value.object.some(([key]) => key === "cacheDir");
	return moved(value) || (root && !set);
}

// Whether a turbo.json holds, at any depth, a key twice in one object, keys compared once JSON
// decodes their escapes: turbo reads only the last copy, where the reads here take every copy.
export function repeatsKey(value: Json): boolean {
	const repeats = (inner: Json): boolean => {
		if (typeof inner !== "object" || inner === null) return false;
		if (!isObject(inner)) return inner.some(repeats);
		const keys = new Set(inner.object.map(([key]) => key));
		return keys.size < inner.object.length || inner.object.some(([, item]) => repeats(item));
	};
	return repeats(value);
}

type EnvList = readonly [readonly string[], readonly string[]];

// The env lists turbo reads from each turbo.json, held as reviewed: in strict mode, turbo's
// default, a task sees only the variables they name, so a list changed, added or left out could
// keep DRAFTYAK_STRICT_SKIPS, or another DRAFTYAK_* variable, from a test task. By the folder of the
// turbo.json ("" for the root's), each list by the keys that lead to it; a turbo.json in any other
// folder holds none.
const TURBO_ENV: ReadonlyMap<string, readonly EnvList[]> = new Map<string, readonly EnvList[]>([
	[
		"",
		[
			[
				["globalPassThroughEnv"],
				[
					...["DO_NOT_TRACK", "CI", "GITHUB_STEP_SUMMARY", "GNUPGHOME", "DRAFTYAK_GPG"],
					...["DRAFTYAK_UV", "DRAFTYAK_CACHE_DIR", "DRAFTYAK_ENV_LIVE", "DRAFTYAK_GATE_ROOT"],
					...["CARGO_HOME", "CARGO_TARGET_DIR", "CARGO_BUILD_JOBS", "RUSTUP_HOME", "JAVA_HOME"],
					...["ANDROID_HOME", "ANDROID_SDK_ROOT", "PLAYWRIGHT_BROWSERS_PATH"],
					"NoDefaultCurrentDirectoryInExePath",
				],
			],
			[
				["tasks", "build", "env"],
				["DRAFTYAK_RESERVED_TESTS", "DRAFTYAK_GATE_ROOT"],
			],
			[
				["tasks", "typecheck", "env"],
				["DRAFTYAK_RESERVED_TESTS", "DRAFTYAK_GATE_ROOT"],
			],
			[["tasks", "typecheck", "passThroughEnv"], ["DRAFTYAK_TYPECHECK_MARKS"]],
			...["test", "test:heavy", "test:live", "test:device"].map(
				(task): EnvList => [["tasks", task, "env"], ["DRAFTYAK_*"]],
			),
		],
	],
	[
		"spikes/s11-python-runtime",
		[
			[
				["tasks", "test:heavy", "passThroughEnv"],
				["GITHUB_ACTIONS", "GITHUB_WORKFLOW", "GITHUB_JOB"],
			],
		],
	],
]);
const ENV_KEYS = new Set(["env", "passThroughEnv", "globalEnv", "globalPassThroughEnv"]);

// Whether a turbo.json's env lists, at any depth, are exactly the reviewed ones for its folder: no
// list more, none fewer and none changed.
export function heldEnv(value: Json, folder: string): boolean {
	const found: string[] = [];
	const visit = (inner: Json, keys: readonly string[]): void => {
		if (typeof inner !== "object" || inner === null) return;
		if (!isObject(inner)) {
			for (const [index, item] of inner.entries()) visit(item, [...keys, String(index)]);
			return;
		}
		for (const [key, item] of inner.object) {
			if (ENV_KEYS.has(key)) found.push(JSON.stringify([[...keys, key], item]));
			visit(item, [...keys, key]);
		}
	};
	visit(value, []);
	const reviewed = [...TURBO_ENV].find(([dir]) => fold(dir) === fold(folder))?.[1] ?? [];
	const held = reviewed.map((list) => JSON.stringify(list));
	return JSON.stringify(found.toSorted()) === JSON.stringify(held.toSorted());
}

// Whether a turbo.json holds, at any depth, a key naming one package's task (<package>#<task>):
// turbo runs that task for the package from such an entry alone, in place of the task's own, whose
// env lists heldEnv holds.
export function packageTasks(value: Json): boolean {
	const keyed = (inner: Json): boolean => {
		if (typeof inner !== "object" || inner === null) return false;
		if (!isObject(inner)) return inner.some(keyed);
		return inner.object.some(([key, item]) => key.includes("#") || keyed(item));
	};
	return keyed(value);
}

// The futureFlags keys reviewed as inert: none. Each turns on what no check here follows: Cargo, uv
// and Go workspaces make turbo start cargo, uv or go, and globalConfiguration takes cacheDir and the
// env lists from the global block.
const TURBO_FLAGS: ReadonlySet<string> = new Set<string>();

// Whether a turbo.json, at any depth, sets a futureFlags key TURBO_FLAGS doesn't hold, or a
// futureFlags that isn't an object.
export function unreviewedFlags(value: Json): boolean {
	const flags = (item: Json): boolean =>
		!isObject(item) || item.object.some(([flag]) => !TURBO_FLAGS.has(flag));
	const flagged = (inner: Json): boolean => {
		if (typeof inner !== "object" || inner === null) return false;
		if (!isObject(inner)) return inner.some(flagged);
		return inner.object.some(
			([key, item]) => (key === "futureFlags" && flags(item)) || flagged(item),
		);
	};
	return flagged(value);
}

// The extensions Windows' default PATHEXT names: cmd.exe tries each for a command it looks up in its
// current folder before PATH, unless NoDefaultCurrentDirectoryInExePath is set (libuv, behind
// Node's spawn, looks there for .com and .exe too).
const RUNNABLE = "com exe bat cmd vbs vbe js jse wsf wsh msc cpl".split(" ");
// What a gated route's children start in a folder: Node, the package managers and git.
const STARTED = ["node", "pnpm", "pnpx", "npm", "npx", "corepack", "git"];
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
// A command word cmd.exe looks up by a path: one that holds a separator, or one from a drive's own
// working folder (C:x), which on the checkout's drive is the package folder pnpm runs it in.
const PATH_WORD = /[\\/]|^[A-Za-z]:/;

// Where a script's commands end in the split that ignores quoting: &&, ||, ;, |, & (but a
// redirection's >& or <&), parentheses, backticks and line ends.
const COMMAND_END = /&&|\|\||(?<![<>])&|[;|()`\r\n]/;
// The marks among those that end a command in cmd.exe's own split, outside double quotes and not
// after a caret.
const MARKS = "&|;()`";
// What ends a command's first word outside double quotes, besides a blank.
const WORD_END = "<>,;=";
// A redirection before a command: [n]>, [n]>> or <, with its target or before it.
const REDIRECTION = /^\d?(?:>>?|<)/;
const BARE_REDIRECTION = /^\d?(?:>>?|<)$/;

// A script split into commands as cmd.exe splits it when pnpm runs it (cmd /d /s /c <script>). It
// drops every carriage return, and with `strip`, the first " and the last, as /s does when only
// blanks come before the first. Then each " toggles quoting, a caret outside quotes takes the next
// character as it is, and a mark (MARKS) ends a command only outside both, an & right after a
// redirection's < or > aside. cmd.exe runs nothing after a line feed; here one ends the command and
// any quote, which gives more commands.
function cmdCommands(script: string, strip: boolean): string[] {
	const dropped = script.replaceAll("\r", "");
	const text = strip ? slashS(dropped) : dropped;
	const commands: string[] = [];
	let command = "";
	let quoted = false;
	let redirect = false;
	for (let at = 0; at < text.length; at++) {
		const char = text.charAt(at);
		const next = text.charAt(at + 1);
		if (char === "\n") {
			commands.push(command);
			command = "";
			quoted = false;
			redirect = false;
		} else if (quoted) {
			quoted = char !== '"';
			command += char;
		} else if (char === "^" && next !== "" && next !== "\n") {
			command += `${char}${next}`;
			at++;
			redirect = false;
		} else if (MARKS.includes(char) && !(char === "&" && redirect)) {
			commands.push(command);
			command = "";
			redirect = false;
		} else {
			quoted = char === '"';
			redirect = char === "<" || char === ">";
			command += char;
		}
	}
	commands.push(command);
	return commands;
}

// A script as /s leaves it: without its first " and its last, or its only one.
function slashS(text: string): string {
	const first = text.indexOf('"');
	const last = text.lastIndexOf('"');
	if (first === -1) return text;
	return last > first
		? `${text.slice(0, first)}${text.slice(first + 1, last)}${text.slice(last + 1)}`
		: `${text.slice(0, first)}${text.slice(first + 1)}`;
}

// Whether cmd.exe's /s could drop a script's first " and its last: only blanks, line ends and other
// controls come before the first.
function leadingQuote(script: string): boolean {
	for (const char of script) {
		if (char === '"') return true;
		const code = char.codePointAt(0) ?? 0;
		if (!(code <= 0x20 || (code >= 0x7f && code <= 0xa0) || CMD_BLANK.test(char))) return false;
	}
	return false;
}

// A form of a script that sh reads differently from this check, or that this check doesn't follow.
type ShStop =
	| "sh-character"
	| "sh-expansion"
	| "sh-glob"
	| "sh-brace"
	| "sh-tilde"
	| "sh-word"
	| "sh-input"
	| "sh-redirection"
	| "sh-unlisted";

// A word as sh reads it: unquoted plain characters, or the text of one whole quoted word.
interface ShWord {
	readonly text: string;
	readonly quoted: boolean;
}

// A command as sh reads it: its words.
interface ShCommand {
	readonly words: readonly ShWord[];
}

// What an unquoted word may hold. A ! is text: sh -c expands no history.
const SH_PLAIN = /[A-Za-z0-9\-_./:@+,=!]/;
const SH_BLANK = " \t";
// What ends a command, besides the end: && and || too.
const SH_OPERATOR = "&|\n";

// A script as sh reads it when pnpm runs it there (sh -c <script>): its commands, or the first form
// this check doesn't follow. Followed: plain unquoted words; a whole double-quoted word with no $,
// backtick or backslash; blanks; and the operators &&, ||, | and &, which end a command in cmd.exe
// too, and line feeds, after which cmd.exe runs nothing. Not a ;, a parenthesis or a single quote
// outside double quotes: cmd.exe reads them as text inside a command, so it would give the command
// before them words this check never sees. Not a > outside double quotes either: cmd.exe ends a
// redirection's target at a comma, ; or = as well as at a blank, and gives the command the rest as
// one more argument, or runs it as the command when the redirection comes first. Commands with no
// word are left out.
function shReading(
	script: string,
): { readonly commands: readonly ShCommand[] } | { readonly stop: ShStop } {
	const commands: ShCommand[] = [];
	let words: ShWord[] = [];
	let word = "";
	let quote = "";
	let quoted = "";
	let closed = false;
	const endWord = (): void => {
		if (word !== "") words.push({ text: word, quoted: false });
		word = "";
	};
	const endCommand = (): void => {
		endWord();
		if (words.length > 0) commands.push({ words });
		words = [];
	};
	for (let at = 0; at < script.length; at++) {
		const char = script.charAt(at);
		const code = char.charCodeAt(0);
		if (char !== "\t" && char !== "\n" && (code < 0x20 || code > 0x7e)) {
			return { stop: "sh-character" };
		}
		// Text inside double quotes is text to both shells.
		if (quote !== "") {
			if (char === quote) {
				words.push({ text: quoted, quoted: true });
				quote = "";
				quoted = "";
				closed = true;
			} else if (char === "\\") return { stop: "sh-word" };
			else if (char === "$" || char === "`") return { stop: "sh-expansion" };
			else quoted += char;
			continue;
		}
		// sh joins a quoted word to the text right after it.
		if (closed && !SH_BLANK.includes(char) && !SH_OPERATOR.includes(char) && char !== ">") {
			return { stop: "sh-word" };
		}
		closed = false;
		if (SH_BLANK.includes(char)) endWord();
		else if (SH_OPERATOR.includes(char)) {
			endCommand();
			if ((char === "&" || char === "|") && script.charAt(at + 1) === char) at++;
		} else if (char === ">") return { stop: "sh-redirection" };
		else if (char === '"') {
			if (word !== "") return { stop: "sh-word" };
			quote = char;
		} else if (char === "$" || char === "`") return { stop: "sh-expansion" };
		else if ("*?[]".includes(char)) return { stop: "sh-glob" };
		else if (char === "{" || char === "}") return { stop: "sh-brace" };
		else if (char === "~") return { stop: "sh-tilde" };
		else if (char === "#" || char === "\\") return { stop: "sh-word" };
		else if (char === "<") return { stop: "sh-input" };
		else if (SH_PLAIN.test(char)) word += char;
		// %, ^, ;, ( and ) and a single quote.
		else return { stop: "sh-unlisted" };
	}
	if (quote !== "") return { stop: "sh-word" };
	endCommand();
	return { commands };
}

// What cmd.exe ends a command's name at beyond its own marks: the blanks JavaScript's \s knows, and
// U+0085 and U+180E, which \s doesn't.
const CMD_BLANK = /[\s\u0085\u180e]/u;

// A command's tokens as cmd.exe groups them, at blanks outside double quotes, each past a leading
// comma, ; or =: its text, and the words its name could be. A word ends at the first <, >, comma, ;
// or = outside quotes and drops each ". Outside quotes, a caret takes the next character as it is
// (a last one is dropped), and a blank or one of those marks it takes also ends a word, as cmd.exe
// ends a name at an escaped blank: each piece between them counts too.
function cmdTokens(command: string): { readonly raw: string; readonly words: string[] }[] {
	const tokens: { readonly raw: string; readonly words: string[] }[] = [];
	let raw = "";
	let words: string[] = [];
	let piece = "";
	let full: string | undefined = "";
	let quoted = false;
	const close = (): void => {
		if (raw !== "")
			tokens.push({ raw, words: full === undefined ? words : [...words, piece, full] });
		raw = "";
		words = [];
		piece = "";
		full = "";
	};
	const add = (char: string): void => {
		if (full === undefined) return;
		piece += char;
		full += char;
	};
	for (let at = 0; at < command.length; at++) {
		const char = command.charAt(at);
		if (!quoted && CMD_BLANK.test(char)) {
			close();
		} else if (raw === "" && ",;=".includes(char)) {
			// cmd.exe reads a leading comma, ; or = as a blank.
		} else if (char === '"') {
			raw += char;
			quoted = !quoted;
		} else if (quoted) {
			raw += char;
			add(char);
		} else if (char === "^") {
			if (at + 1 >= command.length) continue;
			const next = command.charAt(++at);
			raw += `${char}${next}`;
			if (full !== undefined && (CMD_BLANK.test(next) || WORD_END.includes(next))) {
				words.push(piece);
				piece = "";
			}
			if (next !== '"') add(next);
		} else if (WORD_END.includes(char)) {
			raw += char;
			if (full !== undefined) words.push(piece, full);
			full = undefined;
		} else {
			raw += char;
			add(char);
		}
	}
	close();
	return tokens;
}

// The names cmd.exe could look a command up by, in lower case, each again without single quotes,
// which cmd.exe keeps in a name: past leading blanks and @, NAME=value assignments and redirections
// (>x, >> x, 2>x, <x), the first token's words (cmdTokens).
function firstWords(command: string): string[] {
	const tokens = cmdTokens(command.replace(/^[\s@\u0085\u180e]+/u, ""));
	for (let at = 0; at < tokens.length; at++) {
		const { raw, words } = tokens[at] ?? { raw: "", words: [] };
		if (ASSIGNMENT.test(raw)) continue;
		if (REDIRECTION.test(raw)) {
			if (BARE_REDIRECTION.test(raw)) at++;
			continue;
		}
		const found = words.map((word) => word.trim().toLowerCase()).filter((word) => word !== "");
		if (found.length === 0) continue;
		const both = found.flatMap((word) => [word, word.replaceAll("'", "")]);
		return [...new Set(both.filter((word) => word !== ""))];
	}
	return [];
}

// The commands this check follows, each with the arguments it pins (commandForm). Any other
// command, a wrapper among them, would read its arguments again or start what they name.
const FOLLOWED: ReadonlySet<string> = new Set([
	"node",
	"pnpm",
	"tsc",
	"vitest",
	"biome",
	"tsdown",
	"tauri",
]);

// A command of sh's reading this check doesn't follow, or one with an argument it doesn't pin.
type FormStop = "cmd-word" | "node-form" | "pnpm-form" | "tool-args";

// A --filter value pnpm reads as exactly one package's name: a package name (bareName) with no
// subpath and no ..., which pnpm reads as a selector of the packages around it, as it reads a
// leading ! or ., a *, ? or ^, braces and brackets; and no leading -, which an argument parser may
// take for an option.
function plainFilter(value: string): boolean {
	const read = bareName(value);
	const plain = read !== null && "name" in read && read.subpath === "";
	return plain && !value.startsWith("-") && !value.includes("...");
}

// pnpm's pinned form: in any order at most one --filter <name>, `names` holding the name and pnpm
// reading it as that name alone (plainFilter), and at most one --fail-if-no-match (pnpm then fails
// when the filter selects nothing), then run <script> and nothing after it. Not run start: pnpm
// runs node server.js for a start script the manifest doesn't define, a file no manifest names.
function pnpmRuns(words: readonly string[], names: ReadonlyMap<string, string>): boolean {
	if (words.some((word) => reservedWord.test(word))) return false;
	let filters = 0;
	let strict = 0;
	let at = 0;
	for (; at < words.length && words[at] !== "run"; at++) {
		if (words[at] === "--filter") {
			filters++;
			const name = words[++at] ?? "";
			if (!plainFilter(name) || !names.has(name)) return false;
		} else if (words[at] === "--fail-if-no-match") strict++;
		else return false;
	}
	const script = words[at + 1] ?? "";
	const named = /^[A-Za-z0-9:_.-]+$/.test(script) && script !== "start";
	return filters <= 1 && strict <= 1 && at + 2 === words.length && named;
}

// Vitest's pinned form: run, then at most one each of --mode heavy (the config picks the heavy
// tier's files), --passWithNoTests=false (the exit code) and --maxWorkers=<n> (scheduling).
function vitestRuns(words: readonly string[]): boolean {
	if (words[0] !== "run") return false;
	const seen = new Set<string>();
	for (let at = 1; at < words.length; at++) {
		const word = words[at] ?? "";
		let option = word;
		if (word === "--mode" && words[at + 1] === "heavy") at++;
		else if (word !== "--passWithNoTests=false") {
			if (!/^--maxWorkers=[1-9]\d{0,2}$/.test(word)) return false;
			option = "--maxWorkers";
		}
		if (seen.has(option)) return false;
		seen.add(option);
	}
	return true;
}

// What node's file word may not hold: = or a comma, at which the script token reader splits it, so
// that it would check other paths than the file node opens; or a colon, which names a stream of a
// file on Windows, and a path the token reader skips.
const NODE_FILE_UNREAD = /[=,:]/;
// The files node runs as code, by their extensions in lower case. node runs any other word too, as
// CommonJS, as ESM, as a folder's main or as a native addon (.node), which no reader here reads as
// what node makes of it.
const NODE_CODE = /\.(?:[cm]?[jt]s)$/;

// node's file word among a node command's arguments: the first, or the second after one unquoted
// --disable-sigusr1.
const nodeFile = (args: readonly ShWord[]): ShWord | undefined =>
	args[args[0]?.text === "--disable-sigusr1" && args[0]?.quoted === false ? 1 : 0];

// What a command of sh's reading breaks, or null for a form this check follows, every word unquoted
// unless said: node, then --disable-sigusr1 at most once (it only turns off starting the inspector
// by a signal), the file it runs, with a NODE_CODE extension and none of NODE_FILE_UNREAD, and that
// file's own words, plain or quoted; pnpm (pnpmRuns); tsc -b or tsc -p tsconfig*.json; vitest
// (vitestRuns); biome ci . or biome check --write .; tsdown and tauri alone.
function commandForm(command: ShCommand, names: ReadonlyMap<string, string>): FormStop | null {
	const [name, ...args] = command.words;
	if (name === undefined || name.quoted) return "cmd-word";
	const plain = args.every((word) => !word.quoted);
	const words = args.map((word) => word.text);
	const pinned = (...forms: string[]): boolean => plain && forms.includes(words.join(" "));
	switch (name.text) {
		case "node": {
			const file = nodeFile(args);
			if (file === undefined || file.quoted || file.text.startsWith("-")) return "node-form";
			if (!NODE_CODE.test(file.text)) return "node-form";
			return NODE_FILE_UNREAD.test(file.text) ? "node-form" : null;
		}
		case "pnpm":
			return plain && pnpmRuns(words, names) ? null : "pnpm-form";
		case "tsc": {
			const config = /^tsconfig[A-Za-z0-9._-]*\.json$/.test(words[1] ?? "");
			const project = plain && words.length === 2 && words[0] === "-p" && config;
			return pinned("-b") || project ? null : "tool-args";
		}
		case "vitest":
			return plain && vitestRuns(words) ? null : "tool-args";
		case "biome":
			return pinned("ci .", "check --write .") ? null : "tool-args";
		case "tsdown":
		case "tauri":
			return args.length === 0 ? null : "tool-args";
		default:
			return "cmd-word";
	}
}

// The rules the commands of sh's reading of a script break (commandForm): none when sh's reading
// stops, as one of its own rules refuses the script then.
function formStops(script: string, names: ReadonlyMap<string, string>): Set<FormStop> {
	const read = shReading(script);
	const found = new Set<FormStop>();
	if ("stop" in read) return found;
	for (const command of read.commands) {
		const stop = commandForm(command, names);
		if (stop !== null) found.add(stop);
	}
	return found;
}

// Whether every name cmd.exe's split of a script starts (firstWords) is one this check follows:
// cmd.exe ends a command where sh may not, as at the | of >|.
function cmdNamesFollowed(script: string): boolean {
	const commands = [
		...cmdCommands(script, false),
		...(leadingQuote(script) ? cmdCommands(script, true) : []),
	];
	return commands.flatMap(firstWords).every((name) => FOLLOWED.has(name));
}

// A command start cmd.exe reads past where this check doesn't follow it.
type CmdStart = "cmd-lead" | "cmd-assignment" | "cmd-redirection";

// The command starts of a script that cmd.exe reads another way than firstWords, in any of its
// three splits (COMMAND_END's, cmd.exe's, and /s's when it may start with a quote): a lead of more
// than blanks and one @ (cmd.exe skips a leading comma, ; or = and then an @); a first token, past
// its leading redirections, that is NAME=value (cmd.exe has no assignment: it looks NAME up as a
// command); and a leading redirection with characters after its &<digit> handle, which cmd.exe runs
// as the command.
function cmdStarts(script: string): Set<CmdStart> {
	const found = new Set<CmdStart>();
	const commands = [
		...script.split(COMMAND_END),
		...cmdCommands(script, false),
		...(leadingQuote(script) ? cmdCommands(script, true) : []),
	];
	for (const command of commands) {
		const lead = /^[ \t@,;=]*/.exec(command)?.[0] ?? "";
		if (!/^[ \t]*(?:@[ \t]*)?$/.test(lead)) found.add("cmd-lead");
		const tokens = cmdTokens(command.slice(lead.length));
		for (let at = 0; at < tokens.length; at++) {
			const raw = tokens[at]?.raw ?? "";
			if (REDIRECTION.test(raw)) {
				if (/&\d./.test(raw)) found.add("cmd-redirection");
				if (BARE_REDIRECTION.test(raw)) at++;
				continue;
			}
			if (ASSIGNMENT.test(raw)) found.add("cmd-assignment");
			break;
		}
	}
	return found;
}

// The scripts of a package.json, each as written; null when a scripts field isn't an object or holds
// a script that isn't a string, which no rule reads: pnpm runs such a script as its string form (an
// array's elements joined by commas), and an element of a scripts array by its index.
function scriptsOf(text: string): string[] | null {
	const json = parseJson(text);
	const found: string[] = [];
	for (const [field, scripts] of isObject(json) ? json.object : []) {
		if (field !== "scripts") continue;
		if (!isObject(scripts)) return null;
		for (const [, script] of scripts.object) {
			if (typeof script !== "string") return null;
			found.push(script);
		}
	}
	return found;
}

// The names each command one script starts could be looked up by, in lower case (firstWords):
// split at COMMAND_END wherever it stands, or with `quoting` as cmd.exe splits it (cmdCommands), and
// again with /s's quotes dropped when it may start with one.
function commandWords(script: string, quoting: boolean): string[] {
	const commands = quoting
		? [...cmdCommands(script, false), ...(leadingQuote(script) ? cmdCommands(script, true) : [])]
		: script.split(COMMAND_END);
	return commands.flatMap(firstWords);
}

// The names each command a package.json's scripts start could be looked up by, in lower case
// (firstWords). A word that starts by a path is kept as it is: cmd.exe still looks one up from the
// folder (the part before a / as a command, a \ path or a drive's working folder with each
// extension), so the gate refuses a script that starts a command so. Without `quoting`, each script
// is split at COMMAND_END wherever it stands, which gives more words to look for. With it, each is
// split as cmd.exe splits it, and again with /s's quotes dropped when it may start with one: the
// words a path refusal goes by.
export function scriptCommands(text: string, quoting = false): string[] {
	return [...new Set((scriptsOf(text) ?? []).flatMap((script) => commandWords(script, quoting)))];
}

// node's file word in each command of sh's reading of a package.json's scripts, where commandForm
// follows it: with a NODE_CODE extension and none of NODE_FILE_UNREAD. Any other word refuses the
// manifest already.
function nodeFileWords(text: string): string[] {
	const found: string[] = [];
	for (const script of scriptsOf(text) ?? []) {
		const read = shReading(script);
		if ("stop" in read) continue;
		for (const { words } of read.commands) {
			const [name, ...args] = words;
			if (name === undefined || name.quoted || name.text !== "node") continue;
			const file = nodeFile(args);
			if (file === undefined || file.quoted || file.text.startsWith("-")) continue;
			if (NODE_CODE.test(file.text) && !NODE_FILE_UNREAD.test(file.text)) found.push(file.text);
		}
	}
	return found;
}

// cmd.exe expands %name% before it splits the line, from the environment pnpm gives a script, the
// manifest's config among it.
const expands = (script: string): boolean => script.includes("%");

// A caret outside double quotes, as cmd.exe reads the script (a line feed ends any quote) or as /s
// leaves it. The first parse uses the caret up, and cmd.exe parses each side of a pipe again, where
// the & or | it took ends a command.
function escapes(script: string): boolean {
	const outside = (reading: string): boolean => {
		let quoted = false;
		for (const char of reading) {
			if (char === "\n") quoted = false;
			else if (char === '"') quoted = !quoted;
			else if (char === "^" && !quoted) return true;
		}
		return false;
	};
	return outside(script) || (leadingQuote(script) && outside(slashS(script)));
}

// A rule of the script reader: whether it refuses one script of a package.json. `names` maps the
// workspace's package names to their folders.
export interface ScriptRule {
	readonly id: string;
	readonly refuses: (script: string, names: ReadonlyMap<string, string>) => boolean;
}

const stopsAt = (id: ShStop): ScriptRule => ({
	id,
	refuses: (script) => {
		const read = shReading(script);
		return "stop" in read && read.stop === id;
	},
});

const startsAt = (id: CmdStart): ScriptRule => ({
	id,
	refuses: (script) => cmdStarts(script).has(id),
});

const formAt = (id: FormStop): ScriptRule => ({
	id,
	refuses: (script, names) => formStops(script, names).has(id),
});

// Every rule a script of the root's or a package folder's package.json must pass, in order: cmd.exe's
// own refusals, sh's reading (shReading), the commands it follows (commandForm, and cmd.exe's split's
// names), then cmd.exe's command starts (cmdStarts).
export const SCRIPT_RULES: readonly ScriptRule[] = Object.freeze([
	{
		id: "path-start",
		refuses: (script: string) => commandWords(script, true).some((word) => PATH_WORD.test(word)),
	},
	{ id: "percent", refuses: expands },
	{ id: "caret", refuses: escapes },
	stopsAt("sh-character"),
	stopsAt("sh-expansion"),
	stopsAt("sh-glob"),
	stopsAt("sh-brace"),
	stopsAt("sh-tilde"),
	stopsAt("sh-word"),
	stopsAt("sh-input"),
	stopsAt("sh-redirection"),
	stopsAt("sh-unlisted"),
	{
		id: "cmd-word",
		refuses: (script: string, names: ReadonlyMap<string, string>) =>
			formStops(script, names).has("cmd-word") || !cmdNamesFollowed(script),
	},
	formAt("node-form"),
	formAt("pnpm-form"),
	formAt("tool-args"),
	startsAt("cmd-lead"),
	startsAt("cmd-assignment"),
	startsAt("cmd-redirection"),
]);

// Whether a package.json holds a script one of `rules` refuses, or one no rule reads (scriptsOf).
export function scriptsUnsupported(
	text: string,
	names: ReadonlyMap<string, string>,
	rules: readonly ScriptRule[] = SCRIPT_RULES,
): boolean {
	const scripts = scriptsOf(text);
	if (scripts === null) return true;
	return scripts.some((script) => rules.some((rule) => rule.refuses(script, names)));
}

// The root scripts a workflow starts through pnpm, each with its reviewed text. pnpm adds the step's
// own arguments to the script, runs pre<name> before it and post<name> after it, and with no such
// script runs a program of that name from node_modules/.bin instead.
export const ROOT_SCRIPTS: Readonly<Record<string, string>> = Object.freeze({
	verify: "node tools/verify/verify.ts",
	build: "node tools/verify/turbo.ts run build",
	"fetch-node": "node tools/fetch-node/fetch-node.mjs",
});

// Whether a root package.json holds one scripts object with each of ROOT_SCRIPTS once, with exactly
// its text, and no pre or post script for any of them.
export function rootScriptsHeld(text: string): boolean {
	const json = parseJson(text);
	const fields = isObject(json) ? json.object.filter(([field]) => field === "scripts") : [];
	const scripts = fields.length === 1 ? fields[0]?.[1] : undefined;
	if (!isObject(scripts)) return false;
	const names = scripts.object.map(([name]) => name);
	return Object.entries(ROOT_SCRIPTS).every(([name, reviewed]) => {
		const own = scripts.object.filter(([key]) => key === name);
		const around = names.includes(`pre${name}`) || names.includes(`post${name}`);
		return own.length === 1 && own[0]?.[1] === reviewed && !around;
	});
}

// tsdown's config files, which it looks for by name in the folder it runs in and in each folder above
// it, in any case on Windows and macOS; with none found, it takes the package.json's tsdown field. It
// resolves a config's entry and outDir from the folder it runs in, or from the config's cwd.
const TSDOWN_CONFIG = /^tsdown\.config\.(?:[cm]?[jt]s|json)$/i;
// Those names as tsdown spells them, which it finds on every platform.
const TSDOWN_NAMED = new RegExp(TSDOWN_CONFIG.source);
// The entry tsdown builds where a config sets none, from the folder it runs in.
const TSDOWN_ENTRY = "src/index.ts";
// An entry value tsdown takes for none: a false value, [] or {}.
const unsetEntry = (value: Json): boolean =>
	!value ||
	(Array.isArray(value) && value.length === 0) ||
	(isObject(value) && value.object.length === 0);
// Whether a package.json's scripts start tsdown, as either reading of their commands finds it
// (scriptCommands): pnpm runs a script in its manifest's folder.
const runsTsdown = (text: string): boolean =>
	[false, true].some((quoting) => scriptCommands(text, quoting).includes("tsdown"));
// A short name Windows gives a long one, such as NODE_M~1.
const SHORT_NAME = /~\d/;
// The keys a tsdown config may set, each with the form its value must take. Measured on the
// configs of the milestone branches m0 to m11, they are the keys those configs set that this hold
// keeps to a plain build: entry, format and platform, which every one of them sets; dts, unbundle
// and fixedExtension, which many set (packages/protocol's sets all three); clean, which
// tools/egress-recorder's sets to tsdown's own default, true, and which only empties outDir, held
// below; and outDir, which tsdownRefusals places. Every other key is refused by its name, whatever
// its value: copy, deps, noExternal and root, which configs there set too, among them. tsdown acts
// on many of them past a plain build: onSuccess runs a command through a shell, copy writes files
// anywhere from the package folder, a clean array and exe empty other folders, and alias,
// tsconfig, root, envFile, fromVite, workspace, plugins and hooks load or name more. A cwd, which
// moves where tsdown resolves the rest, is one of them.
const FORMATS: ReadonlySet<string> = new Set([
	"esm",
	"es",
	"module",
	"cjs",
	"commonjs",
	"iife",
	"umd",
]);
const PLATFORMS: ReadonlySet<string> = new Set(["node", "neutral", "browser"]);
// The name an entry object gives an output file below outDir: plain parts, none of them . or ...
const OUTPUT_NAME = /^\w[\w.-]*(?:\/\w[\w.-]*)*$/;
const oneOf =
	(names: ReadonlySet<string>) =>
	(value: Json): boolean =>
		typeof value === "string" && names.has(value);
const isBoolean = (value: Json): boolean => typeof value === "boolean";
const TSDOWN_KEYS: ReadonlyMap<string, (value: Json) => boolean> = new Map<
	string,
	(value: Json) => boolean
>([
	[
		"entry",
		(value) =>
			typeof value === "string" ||
			(Array.isArray(value) && value.every((item) => typeof item === "string")) ||
			(isObject(value) &&
				value.object.every(([name, item]) => OUTPUT_NAME.test(name) && typeof item === "string")),
	],
	[
		"format",
		(value) => oneOf(FORMATS)(value) || (Array.isArray(value) && value.every(oneOf(FORMATS))),
	],
	["platform", oneOf(PLATFORMS)],
	// Declarations, by Oxc where a generator is named.
	[
		"dts",
		(value) =>
			isBoolean(value) ||
			(isObject(value) &&
				value.object.every(([key, item]) => key === "generator" && item === "oxc")),
	],
	["unbundle", isBoolean],
	["fixedExtension", isBoolean],
	["outDir", (value) => typeof value === "string"],
	// Whether tsdown empties outDir first: a boolean, as an array names other folders to empty.
	["clean", isBoolean],
]);
// The marks tinyglobby reads in an entry or a folder to clean: wildcards, classes, braces,
// extglobs, a leading ! and a backslash.
const GLOB_MARK = /[*?[\]{}()!+@\\]/;
// A name pattern's own glob form, its only marks * and ?, as a pattern that matches more names than
// tinyglobby's: in any case, and with a leading dot too.
const wildcards = (name: string): RegExp =>
	new RegExp(
		`^${[...name].map((char) => (char === "*" ? "[^/]*" : char === "?" ? "[^/]" : char.replace(/[.*+?^${}()|[\]\\]/, "\\$&"))).join("")}$`,
		"i",
	);
// What tsdownModule reads of a module, with blanks and comments (a // comment ends at any line end
// JavaScript reads as one): names, strings with no backslash or line end, plain numbers, and the
// marks of imports, declarations and literals.
const CONFIG_TOKEN =
	/\s+|\/\/[^\n\r\u2028\u2029]*|\/\*[\s\S]*?\*\/|"[^"\\\n\r]*"|'[^'\\\n\r]*'|[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|[{}[\](),:;=]/y;
const LITERAL_WORDS: ReadonlyMap<string, Json> = new Map<string, Json>([
	["true", true],
	["false", false],
	["null", null],
]);

const dirOf = (rel: string): string => rel.slice(0, Math.max(rel.lastIndexOf("/"), 0));
const baseOf = (rel: string): string => rel.slice(rel.lastIndexOf("/") + 1);

// A tsdown config module's default export, in the one form read here, or undefined: imports from
// "tsdown" alone, const <name>[: <type>] = <value>, and one export default <name or value>, where a
// value is a literal or tsdown's defineConfig(<literal>), and a literal is a string, a number, true,
// false, null, or an array or object of literals with plain keys. Any other form (a spread, a
// computed key or value, a call, a template, an operator, another import) may hold what this check
// doesn't read.
function tsdownModule(text: string): Json | undefined {
	const tokens: { readonly quoted: boolean; readonly value: string }[] = [];
	for (let at = 0; at < text.length; ) {
		CONFIG_TOKEN.lastIndex = at;
		const token = CONFIG_TOKEN.exec(text)?.[0];
		if (token === undefined) return undefined;
		at += token.length;
		if (/^(?:\s|\/[/*])/.test(token)) continue;
		const quoted = token.startsWith('"') || token.startsWith("'");
		tokens.push({ quoted, value: quoted ? token.slice(1, -1) : token });
	}
	let at = 0;
	const plain = (ahead = 0): string | undefined => {
		const token = tokens[at + ahead];
		return token === undefined || token.quoted ? undefined : token.value;
	};
	const take = (value: string): boolean => {
		if (plain() !== value) return false;
		at++;
		return true;
	};
	const name = (): string | undefined => {
		const value = plain();
		if (value === undefined || !/^[A-Za-z_$]/.test(value)) return undefined;
		at++;
		return value;
	};
	const literal = (depth: number): Json | undefined => {
		const token = tokens[at++];
		if (token === undefined || depth > 64) return undefined;
		if (token.quoted) return token.value;
		if (/^\d/.test(token.value)) return Number(token.value);
		if (LITERAL_WORDS.has(token.value)) return LITERAL_WORDS.get(token.value);
		if (token.value !== "[" && token.value !== "{") return undefined;
		const close = token.value === "[" ? "]" : "}";
		const items: Json[] = [];
		const entries: [string, Json][] = [];
		while (!take(close)) {
			let key: string | undefined;
			if (close === "}") {
				const keyed = tokens[at];
				if (keyed?.quoted === true) {
					at++;
					key = keyed.value;
				} else key = name();
				if (key === undefined || key === "__proto__" || !take(":")) return undefined;
			}
			const value = literal(depth + 1);
			if (value === undefined) return undefined;
			if (key === undefined) items.push(value);
			else entries.push([key, value]);
			if (!take(",") && plain() !== close) return undefined;
		}
		return close === "]" ? items : { object: entries };
	};
	const defineConfig = new Set<string>();
	const declared = new Map<string, Json>();
	const exported: Json[] = [];
	const value = (): Json | undefined => {
		const callee = plain();
		if (callee === undefined || !defineConfig.has(callee) || plain(1) !== "(") return literal(0);
		at += 2;
		const inner = literal(0);
		return inner !== undefined && take(")") ? inner : undefined;
	};
	while (at < tokens.length) {
		if (take(";")) continue;
		if (take("import")) {
			take("type");
			if (!take("{")) return undefined;
			while (!take("}")) {
				const first = name();
				const typed = first === "type" && ![",", "}", "as"].includes(plain() ?? ",");
				const imported = typed ? name() : first;
				const local = take("as") ? name() : imported;
				if (imported === undefined || local === undefined) return undefined;
				if (!typed && imported === "defineConfig") defineConfig.add(local);
				if (!take(",") && plain() !== "}") return undefined;
			}
			const source = tokens[at + 1];
			if (!take("from") || source?.quoted !== true || source.value !== "tsdown") return undefined;
			at++;
		} else if (take("export")) {
			if (!take("default")) return undefined;
			const named = plain();
			let found: Json | undefined;
			if (named !== undefined && declared.has(named)) {
				at++;
				found = declared.get(named);
			} else found = value();
			if (found === undefined) return undefined;
			exported.push(found);
		} else if (take("const")) {
			const declaring = name();
			if (declaring === undefined || (take(":") && name() === undefined) || !take("=")) {
				return undefined;
			}
			const found = value();
			if (found === undefined) return undefined;
			declared.set(declaring, found);
		} else return undefined;
	}
	return exported.length === 1 ? exported[0] : undefined;
}

// Every string of a JSON value, keys aside.
const stringsOf = (value: Json): string[] =>
	typeof value === "string"
		? [value]
		: Array.isArray(value)
			? value.flatMap(stringsOf)
			: isObject(value)
				? value.object.flatMap(([, inner]) => stringsOf(inner))
				: [];

// The folders whose code isn't reviewed yet, by their list in the checkout, a JSON array of folder
// paths, each spelled as git lists it: a file there that holds a use, a config key or a script the
// checks can't follow isn't refused for it. What they can follow there is held as anywhere, and so
// are Rust and Cargo files and every rule on names, places and kinds. A folder leaves the list with
// the entries its code needs (REVIEWED), and a list in any other form counts as empty.
const UNREVIEWED_FOLDERS = "tools/verify/unreviewed-folders.json";
const FOLDER_PATH = /^[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/;
export function unreviewedFolders(text: string | null): (rel: string) => boolean {
	const list = text === null ? [] : parseJson(text);
	const folders = Array.isArray(list) ? list : [];
	const paths = folders.flatMap((folder) =>
		typeof folder === "string" && FOLDER_PATH.test(folder) ? [`${folder}/`] : [],
	);
	if (paths.length < folders.length) return () => false;
	return (rel) => paths.some((folder) => rel.startsWith(folder));
}

// What tsdownRefusals reads: the gate's listing, and the package folders.
interface TsdownInput {
	readonly checkout: Checkout;
	readonly listed: (rel: string) => boolean;
	readonly unreviewed: (rel: string) => boolean;
	// Reserved-named, or in an allowed root.
	readonly held: (rel: string) => boolean;
	readonly files: readonly string[];
	readonly text: (rel: string) => string | null;
	readonly allowedRoots: readonly string[];
	readonly dirs: readonly string[];
	// The index's paths.
	readonly indexed: readonly string[];
}

// What tsdown would load past this check, held as a vite build's files are: a file of its config
// names in the root, a package folder or a folder between that isn't a regular, listed file, or one
// this check can't read (past the text limit, say), which tsdown loads all the same; and in
// each listed config and each package.json's tsdown field, a form this check doesn't read
// (tsdownModule: a function, which tsdown would call for its configs, among them), a config that
// isn't an object, of an array's configs each held as one, an empty array of configs, a key
// outside TSDOWN_KEYS or a value of another form, any string value that names a reserved word or
// could reach an allowed root from such a folder, an entry object's output name that names a
// reserved word, and:
// - an entry that isn't a regular, listed file, or that this check can't place: one resolveFrom
//   gives nothing for, but a glob of a fixed folder whose last part's only marks are * and ?, and
//   holds no **, of which every match there must be one;
// - where a config sets no entry, or one with nothing in it, tsdown's own src/index.ts from each
//   folder a package script runs tsdown in, that isn't a regular, listed file there;
// - an outDir, or tsdown's own dist where a config names none, that isn't a relative path below each
//   folder it builds from, outside node_modules and .git, by no short name and with no link on the
//   way (as Vite's is), with no glob mark, or that holds a tracked file: tsdown empties it first,
//   or under clean: false writes over what it holds.
// tsdown takes the first config of its names it finds from the folder it runs in up through each
// folder above it, before that folder's package.json tsdown field, and resolves the config's entry
// and outDir from the folder it runs in. So a config builds from its own folder and each package
// folder below it, every config at or above a package being held as that package's; a tsdown
// field, from its package's. A package script that runs tsdown with neither builds with tsdown's
// defaults, held as an empty config in its package.json's name. A package script runs tsdown alone
// (commandForm): -c and --config, which name a file of any name, and --no-config are refused there.
function tsdownRefusals(input: TsdownInput): readonly Refusal[] {
	const { checkout } = input;
	const candidates = new Candidates(checkout, input.listed, input.unreviewed);
	const roots = input.allowedRoots.map((root) => (root.endsWith("/") ? root : `${root}/`));
	const runs = [...new Set(["", ...input.dirs])].filter((dir) => !input.held(dir));
	// The folders a package script runs tsdown in, and those of them whose package.json sets a tsdown
	// field.
	const tsdownRuns = new Set<string>();
	const fields = new Set<string>();
	for (const dir of runs) {
		const own = input.text(dir === "" ? "package.json" : `${dir}/package.json`);
		if (own === null || !runsTsdown(own)) continue;
		tsdownRuns.add(dir);
		const json = parseJson(own);
		if (isObject(json) && json.object.some(([key]) => key === "tsdown")) fields.add(dir);
	}
	const searched = new Set<string>();
	for (const dir of runs) {
		for (let at = dir; !searched.has(at); at = dirOf(at)) {
			searched.add(at);
			if (at === "") break;
		}
	}
	// And the folders that hold a file of tsdown's config names as tsdown spells them.
	const configured = new Set<string>();
	for (const folder of searched) {
		checkout.walk(folder, (rel) => {
			if (TSDOWN_CONFIG.test(baseOf(rel))) candidates.file(rel);
			if (TSDOWN_NAMED.test(baseOf(rel))) configured.add(folder);
			return false;
		});
	}
	// Each folder that holds a tracked file, in any case.
	const holding = new Set<string>();
	for (const rel of input.indexed) {
		for (let at = dirOf(rel); at !== "" && !holding.has(anyCase(at)); at = dirOf(at)) {
			holding.add(anyCase(at));
		}
	}
	// An entry glob from folder `dir`, in the one form placed here: each entry of its folder whose name
	// its last part could match must be a regular, listed file, or a folder, which tinyglobby skips.
	// false for any other glob, or one whose folder is no path this check places. A last part holding
	// ** is another glob: tinyglobby reads a whole ** part as any depth of folders, below the one
	// folder listed here.
	const globbed = (dir: string, item: string): boolean => {
		const cut = item.lastIndexOf("/");
		const name = item.slice(cut + 1);
		const folderText = cut < 0 ? "." : item.slice(0, cut);
		const others = item.replace(/[*?]/g, "");
		const marked = GLOB_MARK.test(others) || GLOB_MARK.test(folderText);
		if (marked || !/[*?]/.test(name) || name.includes("**")) return false;
		const folder = resolveFrom(checkout, dir, folderText);
		if (typeof folder !== "string") return false;
		if (input.held(folder)) return true;
		const pattern = wildcards(name);
		const kind = checkout.walk(folder, (rel, found) => {
			if (!pattern.test(baseOf(rel))) return false;
			if (found === "file") candidates.file(rel);
			else if (found !== "dir") candidates.refuse(rel, found);
			return false;
		});
		if (!["dir", "file", "missing"].includes(kind)) candidates.refuse(folder, kind);
		return true;
	};
	const entry = (file: string, value: Json, from: readonly string[]): void => {
		const items = isObject(value)
			? value.object.map(([, inner]) => inner)
			: Array.isArray(value)
				? value
				: [value];
		for (const item of items) {
			if (typeof item !== "string") {
				candidates.refuse(file, "unsupported");
				continue;
			}
			for (const dir of from) {
				if (GLOB_MARK.test(item)) {
					if (!globbed(dir, item)) candidates.refuse(file, "unsupported");
					continue;
				}
				const rel = resolveFrom(checkout, dir, item);
				if (rel === OUTSIDE) candidates.refuse(file, "outside");
				else if (rel === null) candidates.refuse(file, "unsupported");
				else candidates.file(rel);
			}
		}
	};
	const outDir = (file: string, value: Json, from: readonly string[]): void => {
		const text = typeof value === "string" ? value.replaceAll("\\", "/") : null;
		const unwalked = (text ?? "")
			.split("/")
			.some((part) => ["node_modules", ".git"].includes(anyCase(part)) || SHORT_NAME.test(part));
		if (text === null || absolutePath(text) || unwalked || GLOB_MARK.test(text)) {
			candidates.refuse(file, "unsupported");
			return;
		}
		for (const dir of from) {
			const rel = resolveFrom(checkout, dir, text);
			const below =
				typeof rel === "string" && (dir === "" ? rel !== "" : rel.startsWith(`${dir}/`));
			if (rel === OUTSIDE) candidates.refuse(file, "outside");
			else if (!below) candidates.refuse(file, "unsupported");
			else {
				const kind = checkout.kindOf(rel);
				if (kind !== "dir" && kind !== "missing") candidates.refuse(rel, kind);
				else if (holding.has(anyCase(rel))) candidates.refuse(file, "unsupported");
			}
		}
	};
	// tsdown's own entry from each of `from` a package script runs tsdown in: a missing one refuses
	// `file`, and any other must be a regular, listed file (tsdown would build a folder of that name by
	// what it holds).
	const defaultEntry = (file: string, from: readonly string[]): void => {
		for (const dir of from.filter((each) => tsdownRuns.has(each))) {
			const rel = resolveFrom(checkout, dir, TSDOWN_ENTRY);
			if (typeof rel !== "string" || candidates.kindOf(rel) === "missing") {
				candidates.refuse(file, "unsupported");
			} else candidates.file(rel);
		}
	};
	// A config, or each config of an array, which tsdown builds one by one. An empty array, which
	// tsdown builds as one empty config, is refused, and held as that config all the same.
	const config = (file: string, value: Json, from: readonly string[]): void => {
		const configs = Array.isArray(value) ? value : [value];
		if (configs.length === 0) candidates.refuse(file, "unsupported");
		for (const each of configs.length > 0 ? configs : [{ object: [] }]) {
			if (!isObject(each)) {
				candidates.refuse(file, "unsupported");
				continue;
			}
			const outDirs: Json[] = [];
			for (const [key, inner] of each.object) {
				const form = TSDOWN_KEYS.get(key);
				if (form === undefined || !form(inner)) candidates.refuse(file, "unsupported");
				else if (key === "entry") entry(file, inner, from);
				else if (key === "outDir") outDirs.push(inner);
			}
			for (const out of outDirs.length > 0 ? outDirs : ["dist"]) outDir(file, out, from);
			const entries = each.object.filter(([key]) => key === "entry").map(([, inner]) => inner);
			if (entries.length === 0 || entries.some(unsetEntry)) defaultEntry(file, from);
			const named = stringsOf(each).some((text) => from.some((dir) => reaches(text, dir, roots)));
			// An entry object's names, the output files tsdown writes below outDir.
			const outputs = entries.flatMap((inner) => (isObject(inner) ? inner.object : []));
			const reserved = outputs.some(([name]) => reservedWord.test(name));
			if (named || reserved) candidates.refuse(file, "unsupported");
		}
	};
	for (const file of input.files) {
		const named = TSDOWN_CONFIG.test(baseOf(file));
		if (!named && fileKind(file) !== "manifest") continue;
		const text = input.text(file);
		if (text === null) {
			if (named) candidates.refuse(file, "unreadable");
			continue;
		}
		const dir = dirOf(file);
		if (!named) {
			const json = parseJson(text);
			for (const [key, value] of isObject(json) ? json.object : []) {
				if (key === "tsdown") config(file, value, [dir]);
			}
			continue;
		}
		const value = /\.json$/i.test(file) ? parseJson(text) : tsdownModule(text);
		if (value === undefined) {
			candidates.refuse(file, "unsupported");
			continue;
		}
		const below = runs.filter((run) => dir === "" || run === dir || run.startsWith(`${dir}/`));
		config(file, value, [...new Set([dir, ...below])]);
	}
	// A script that runs tsdown where it finds no config and no tsdown field.
	const configuredFrom = (dir: string): boolean => {
		for (let at = dir; ; at = dirOf(at)) {
			if (configured.has(at)) return true;
			if (at === "") return false;
		}
	};
	for (const dir of tsdownRuns) {
		if (fields.has(dir) || configuredFrom(dir)) continue;
		config(dir === "" ? "package.json" : `${dir}/package.json`, { object: [] }, [dir]);
	}
	return candidates.refused;
}

// The entry names cmd.exe would run for a command word from its current folder: the word with each
// extension, and the word itself when it ends in one.
const shadowNames = (word: string): string[] => [
	...RUNNABLE.map((extension) => `${word}.${extension}`),
	...(RUNNABLE.some((extension) => word.endsWith(`.${extension}`)) ? [word] : []),
];

// A refused path and why: a kind, or the workspace file's or a pinned file's problem.
interface Refused {
	readonly rel: string;
	readonly kind: Refusal["kind"] | WorkspaceProblem | PinProblem;
}

const ancestors = (rel: string): string[] => {
	const parts = rel.split("/");
	return parts.slice(0, -1).map((_, end) => parts.slice(0, end + 1).join("/"));
};

// The runner places: each listed runner config's folder, its name read in any case, where a run
// starts or a project is rooted. tool-configs reads the files each holds and each folder above it,
// and scan-biome leaves those to it. No check here reads a folder a config's value names, a project
// or css.postcss folder or an envDir: the file rule refuses each listed PostCSS config and .env file
// below the root wherever it lies (viteFiles).
const runnerPlaces = (files: readonly string[]): string[] =>
	files.filter((rel) => RUNNER_CONFIG.test(anyCase(baseOf(rel)))).map(dirOf);

// gateWith(GATE_CHECKS, options).
export function runGate(options: GateOptions): Promise<GateResult> {
	return gateWith(GATE_CHECKS, options);
}

// The gate with only `checks`, for the mutation tests. In order: one listing (its problems stop
// everything); the kind of every listed path, before any read (a missing one is counted and never
// read); the tree rules, reading only regular, ordinary, listed files; the references; the scans;
// the files pnpm and the tools it starts load by name; the command shadows; the root scripts; the
// workspace file.
export async function gateWith(
	checks: readonly GateCheck[],
	options: GateOptions,
): Promise<GateResult> {
	const names = options.names === true;
	const enabled = new Set(checks);
	const listed = await listCheckout(options.root, {
		...(options.env === undefined ? {} : { env: options.env }),
		...(options.git === undefined ? {} : { git: options.git }),
	});
	const listing = listed.listing;
	if (listing === null) {
		return {
			ok: false,
			lines: [...listingLines(listed.problems, names), STOP_LINE],
			listing: null,
			tracked: [],
		};
	}
	const allowedRoots = options.allowedRoots ?? ALLOWED_ROOTS;
	const allowedDocs = options.allowedDocs ?? ALLOWED_DOCS;
	const checkout = new Checkout(listing.root, options.fs, options);
	const { crates } = checkout;
	const tracked = [...new Set(listing.entries.map((entry) => entry.path))];
	const known = new Set(tracked);
	const paths = [...tracked, ...new Set(listing.untracked.filter((file) => !known.has(file)))];

	// Every listed path's kind first, and the folders on its way. Paths are keyed as the platform
	// compares them, so a path spelled in another case finds what the listing holds.
	const key = (rel: string): string => fold(rel);
	const kinds = new Map<string, Kind>();
	const folders = new Set<string>();
	const refused = new Map<GateCheck, readonly Refused[]>();
	const kindRefusals: Refusal[] = [];
	for (const rel of paths) {
		const kind = checkout.kindOf(rel);
		kinds.set(key(rel), kind);
		for (const folder of ancestors(rel)) folders.add(key(folder));
		if (kind !== "file" && kind !== "missing") kindRefusals.push({ rel, kind });
	}
	if (enabled.has("kinds")) refused.set("kinds", kindRefusals);

	// Reads: only listed regular files, each once, and never one in an allowed root or reserved-named
	// (Checkout refuses those too) but a reserved crate's. A missing file reads as absent.
	const folded = listedSet(listing);
	const isListed = (rel: string): boolean => folded.has(fold(rel));
	const texts = new Map<string, string | "unreadable" | "absent">();
	const reserved = (rel: string): boolean =>
		!inCrate(crates, rel) &&
		(reservedWord.test(rel) || allowedRoots.some((root) => fold(`${rel}/`).startsWith(fold(root))));
	const read = (rel: string): string | "unreadable" | "absent" => {
		const done = texts.get(key(rel));
		if (done !== undefined) return done;
		const kind = kinds.get(key(rel)) ?? "missing";
		let text: string | "unreadable" | "absent";
		if (kind === "missing" || !kinds.has(key(rel))) text = "absent";
		else if (kind !== "file") text = enabled.has("kinds") ? "absent" : checkout.readText(rel);
		else text = checkout.readText(rel);
		texts.set(key(rel), text);
		return text;
	};
	const text = (rel: string): string | null => {
		if (!isListed(rel) || reserved(rel)) return null;
		const got = read(rel);
		return got === "unreadable" || got === "absent" ? null : got;
	};

	// The files that may connect to a reserved package, judged before the tree rules and the lockfile's,
	// which let a held one's connection through. The reviewed list is the repository's allowed roots'
	// own, so other roots come without it.
	const reviewed = options.allowedRoots === undefined ? PINNED_FILES : [];
	const pins = judgePins(checkout, tracked, options.pinnedFiles ?? reviewed);
	const problems = enabled.has("tree-rules")
		? tripwire({
				entries: listing.entries,
				untracked: listing.untracked,
				text: read,
				allowedRoots,
				allowedDocs,
				crates,
				spelling: (rel) => checkout.spelling(rel),
				pins,
			})
		: null;

	// The files the checks read; a reserved crate's are for those of Rust and Cargo files alone.
	const regular = paths.filter((rel) => kinds.get(key(rel)) === "file" && !reserved(rel));
	const files = regular.filter((rel) => !inCrate(crates, rel));
	// The package folders, read once: the scans, the .npmrc and command-shadow checks take them as
	// they are, and the reference checks take them with their manifests' names.
	const packages = packageDirs(checkout, listing);
	const indexed = new Set(tracked.map((rel) => fold(rel)));
	const isTracked = (rel: string): boolean => indexed.has(fold(rel));
	const input = {
		checkout,
		listed: isListed,
		tracked: isTracked,
		files,
		text,
		allowedRoots,
		packages: workspacePackages(packages.dirs, text),
		unreviewed: unreviewedFolders(text(UNREVIEWED_FOLDERS)),
	};
	// The same list's package names, each to its folder: the packages a script may name.
	const packageNames: ReadonlyMap<string, string> = new Map(
		input.packages.flatMap(({ dir, name }) => (name === null ? [] : [[name, dir] as const])),
	);
	// Rust and Cargo files alone may lead into a reserved crate: to its folder, what is in it, and
	// src/<name>.rs, where Cargo looks for a library that has no src/lib.rs (rule G1 refuses a listed
	// one).
	const library = ({ root }: ReservedCrate): string =>
		`${root}src/${root.split("/")[1]?.replaceAll("-", "_") ?? ""}.rs`;
	const inside = (rel: string): boolean =>
		inCrate(crates, `${rel}/`) || crates.some((crate) => library(crate) === rel);
	const cargo = { files: regular, inside };
	for (const check of ["refs-rust", "refs-cargo", "refs-modules", "refs-config"] as const) {
		if (!enabled.has(check)) continue;
		const given = check === "refs-rust" || check === "refs-cargo" ? { ...input, ...cargo } : input;
		refused.set(check, references(check as ReferenceCheck, given).refused);
	}
	// rustup takes the toolchain from the toolchain file nearest the folder cargo starts in, so one in
	// a crate's folder, or a legacy rust-toolchain, would pick another Rust than CI installs from the
	// root's rust-toolchain.toml: every listed toolchain file but that one is refused. scan-cargo
	// refuses an unlisted one in a crate's folder or above it.
	if (enabled.has("refs-cargo")) {
		const own = refused.get("refs-cargo") ?? [];
		const seen = new Set(own.map(({ rel }) => fold(rel)));
		const toolchains = files.filter(
			(rel) => cargoFile(rel) === "toolchain" && rel !== TOOLCHAIN && !seen.has(fold(rel)),
		);
		refused.set("refs-cargo", [
			...own,
			...toolchains.map((rel): Refused => ({ rel, kind: "unsupported" })),
		]);
	}
	// And the configs tsdown loads by name, and the tsdown fields it falls back to (tsdownRefusals);
	// and node's file word in the root's and each package folder's scripts (nodeFileWords), from
	// that folder, where pnpm runs them. The word must name a regular, listed file: for a missing
	// one, node loads <word>.js, .json or .node in its place (an addon among them), and for a
	// folder, its package.json's main. One a build left (buildOutput) counts as missing.
	if (enabled.has("refs-config")) {
		const found = [...(refused.get("refs-config") ?? [])];
		const known = new Set(found.map(({ rel }) => rel));
		const tsdown = tsdownRefusals({
			...input,
			held: reserved,
			dirs: packages.dirs,
			indexed: tracked,
		});
		const node = new Candidates(checkout, isListed, input.unreviewed, buildOutput(input));
		for (const dir of new Set(["", ...packages.dirs])) {
			const manifest = dir === "" ? "package.json" : `${dir}/package.json`;
			const own = text(manifest);
			for (const word of own === null ? [] : nodeFileWords(own)) {
				const rel = resolveFrom(checkout, dir, word);
				if (rel === OUTSIDE) node.refuse(manifest, "outside");
				else if (rel === null || node.kindOf(rel) === "missing")
					node.refuse(manifest, "unsupported");
				else node.file(rel);
			}
		}
		for (const item of [...tsdown, ...node.refused]) {
			if (known.has(item.rel)) continue;
			known.add(item.rel);
			found.push(item);
		}
		refused.set("refs-config", found);
	}
	// Every entry of the reviewed list that isn't as it says, and every file in an allowed root that a
	// pinned file leads to and that breaks a rule for ordinary code. No such file is read otherwise.
	if (enabled.has("pinned-files")) {
		const opened = new Map<string, string | null>();
		const opens = (rel: string): string | null => {
			if (!reserved(rel)) return text(rel);
			if (!opened.has(rel)) {
				const got = isListed(rel) ? checkout.openPinned(rel) : "unreadable";
				opened.set(rel, got === "unreadable" ? null : got);
			}
			return opened.get(rel) ?? null;
		};
		const led = pinnedClosure({ ...input, text: opens }, pins.held);
		refused.set("pinned-files", [...pins.refused, ...led.refused]);
	}
	// The runner places (runnerPlaces): tool-configs reads the files each holds, and scan-biome leaves
	// those to it.
	const runners = runnerPlaces(files);
	const scans: readonly ScanCheck[] = [
		"scan-pnpm",
		"scan-tsc",
		"scan-vitest",
		"scan-cargo",
		"scan-verify",
		"scan-prefetch",
		"scan-biome",
	];
	if (scans.some((check) => enabled.has(check))) {
		const scanInput = {
			...input,
			allowedRoots,
			workspace: input.packages,
			packages,
			runners,
			walks: new Walks(checkout, allowedRoots),
		};
		for (const check of scans) {
			if (!enabled.has(check)) continue;
			const given = check === "scan-cargo" ? { ...scanInput, ...cargo } : scanInput;
			const result = scan(check, given);
			refused.set(check, [...result.refused]);
			for (const folder of result.folders) if (folder !== "") folders.add(key(folder));
		}
	}

	// The files pnpm and the tools it starts load by name from the root, a package folder or a folder
	// between (PACKAGE_INPUTS), by names and kinds alone: the children of a gated entry start pnpm
	// there. Vite's .env files count in each runner place too.
	const places = { dirs: packages.dirs, runners };
	const inputs = packageInputs(checkout, isListed, places, "gate");
	for (const [check, items] of inputs) if (enabled.has(check)) refused.set(check, items);

	// Vite takes a PostCSS config and .env files by name from folders a config can name: a project's
	// root, the folder css.postcss names, an envDir, a root a module sets, and for PostCSS each folder
	// above one. So every listed one below the root, at any depth and in any case (viteFiles), is
	// refused under tool-configs by its name and kind and never read, but one the rows above or
	// scan-vitest already count, so each counts once; the root's PostCSS configs stay the rows'. So is
	// a listed .env file in the root, which a config whose envDir is the root has Vite read, but the
	// reviewed .env.live.example (REVIEWED_ENV): a regular file by that exact name whose bytes, read
	// only to hash them, hash to its sha256. Vite joins a mode onto .env. with path.join, so a mode
	// with a slash reads a file inside a folder of an .env file's name: each such folder that holds a
	// listed path, at any depth and in any case, one in the root among them (envFolders), is refused
	// the same way, by its name and kind alone. A package.json's postcss field, the root's too, is
	// refs-config's (lib/references.ts). The PostCSS search above the checkout, which no check here
	// holds, is a boundary, as browserslist's is.
	if (enabled.has("tool-configs")) {
		const own = refused.get("tool-configs") ?? [];
		const counted = new Set(
			[...own, ...(refused.get("scan-vitest") ?? [])].map(({ rel }) => fold(rel)),
		);
		const reviewed = (rel: string, kind: Kind): Refused["kind"] | null => {
			if (rel !== REVIEWED_ENV.name || kind !== "file") return kind;
			const bytes = checkout.readBytes(rel);
			if (bytes === "unreadable") return bytes;
			const sha256 = createHash("sha256").update(bytes).digest("hex");
			return sha256 === REVIEWED_ENV.sha256 ? null : "unsupported";
		};
		const found: Refused[] = [];
		for (const rel of viteFiles(paths)) {
			const kind = kinds.get(key(rel)) ?? "missing";
			if (kind === "missing" || counted.has(fold(rel))) continue;
			const why = reviewed(rel, kind);
			if (why !== null) found.push({ rel, kind: why });
		}
		for (const rel of envFolders(paths)) {
			const kind = checkout.kindOf(rel);
			if (kind !== "missing" && !counted.has(fold(rel))) found.push({ rel, kind });
		}
		const byPath = (a: Refused, b: Refused): number => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);
		refused.set("tool-configs", [...own, ...found].toSorted(byPath));
	}

	// turbo restores a task's outputs from its cache, held to the root's .turbo/cache, whose listed
	// paths the turbo-configs rows refuse: every listed turbo.json, its name in any case, is read for
	// a key given twice (repeatsKey), cacheDir (movesCache), its env lists (heldEnv), tasks keyed for
	// one package (packageTasks) and futureFlags, and one that can't be read or parsed is refused.
	if (enabled.has("turbo-configs")) {
		const moved: Refused[] = [];
		for (const rel of files) {
			const cut = rel.lastIndexOf("/");
			if (anyCase(rel.slice(cut + 1)) !== "turbo.json") continue;
			const own = text(rel);
			const json = own === null ? undefined : parseJson(own);
			const folder = rel.slice(0, Math.max(cut, 0));
			if (!isObject(json)) moved.push({ rel, kind: own === null ? "unreadable" : "unparsable" });
			else if (
				repeatsKey(json) ||
				movesCache(json, cut < 0) ||
				!heldEnv(json, folder) ||
				packageTasks(json) ||
				unreviewedFlags(json)
			) {
				moved.push({ rel, kind: "unsupported" });
			}
		}
		refused.set("turbo-configs", [...(refused.get("turbo-configs") ?? []), ...moved]);
	}

	// An entry of any kind in the root or a package folder, tracked or not, named for a command
	// started there with an extension cmd.exe runs: pnpm and npm run scripts through cmd.exe on
	// Windows, which would run it in place of the tool. By names and kinds alone, and in any case;
	// only each folder's own package.json is read, for its scripts' first words. A package.json
	// whose script starts a command by a path, as cmd.exe splits it, is refused as unsupported:
	// cmd.exe looks that up from the folder too, in ways no name here covers. So is one with a script
	// any of SCRIPT_RULES refuses, or one no rule reads (scriptsOf): pnpm runs a script through sh on
	// Linux and macOS, so each must read the same to sh as to this check.
	if (enabled.has("command-shadows")) {
		const found: Refusal[] = [];
		for (const dir of new Set(["", ...packages.dirs])) {
			const manifest = dir === "" ? "package.json" : `${dir}/package.json`;
			const own = text(manifest);
			const words = own === null ? [] : scriptCommands(own);
			const byPath = (word: string): boolean => PATH_WORD.test(word);
			const started = own === null ? [] : scriptCommands(own, true);
			const unread =
				started.some(byPath) || (own !== null && scriptsUnsupported(own, packageNames));
			if (unread && !input.unreviewed(manifest)) found.push({ rel: manifest, kind: "unsupported" });
			const names = new Set(
				[...STARTED, ...words, ...started].filter((word) => !byPath(word)).flatMap(shadowNames),
			);
			checkout.walk(dir, (rel, kind) => {
				const name = rel.slice(rel.lastIndexOf("/") + 1).toLowerCase();
				if (names.has(name)) found.push({ rel, kind });
				return false;
			});
		}
		// A listed path in a node_modules folder, in any case and by name and kind alone: pnpm puts the
		// node_modules/.bin of a script's package folder and of each folder above it first on that
		// script's PATH, so a file there would run in place of the command, and pnpm fills the folder.
		for (const rel of paths) {
			const installed = rel.split("/").some((part) => anyCase(part) === "node_modules");
			if (installed) found.push({ rel, kind: kinds.get(key(rel)) ?? "missing" });
		}
		refused.set("command-shadows", found);
	}

	// The root manifest's scripts a workflow starts, held to their reviewed text (rootScriptsHeld): a
	// step's verdict is theirs.
	if (enabled.has("root-scripts")) {
		const own = text("package.json");
		const kind = own === null ? "unreadable" : rootScriptsHeld(own) ? null : "unsupported";
		refused.set("root-scripts", kind === null ? [] : [{ rel: "package.json", kind }]);
	}

	// The workspace file by hooks.ts's rule, the pre-install check's own: the children of a gated
	// entry start pnpm, which would take its settings.
	if (enabled.has("workspace-file")) {
		const problem = workspaceProblem(checkout, regularListed(listing), approvedWorkspace);
		refused.set("workspace-file", problem === null ? [] : [{ rel: WORKSPACE, kind: problem }]);
	}

	// The root manifest's pnpm pin by the pre-install check's own rule: Corepack and pnpm start the
	// package manager it names.
	if (enabled.has("package-manager")) {
		const problem = managerProblem(checkout, regularListed(listing), approvedManager);
		refused.set("package-manager", problem === null ? [] : [{ rel: MANIFEST, kind: problem }]);
	}

	// The root lockfile by content, beside the lockfiles below the root that PACKAGE_INPUTS refuses by
	// name and kind: a frozen install installs and links what the root's names.
	if (enabled.has("lockfile")) {
		const kind = checkout.kindOf(LOCKFILE);
		let why: Refused["kind"] | null = null;
		if (kind !== "file") why = kind === "missing" ? null : kind;
		else if (!regularListed(listing)(LOCKFILE)) why = "unlisted";
		else {
			const own = text(LOCKFILE);
			if (own === null) why = "unreadable";
			else if (lockfileProblems(own, input.packages, pins.links).length > 0) why = "unsupported";
		}
		const below = refused.get("lockfile") ?? [];
		refused.set("lockfile", why === null ? below : [{ rel: LOCKFILE, kind: why }, ...below]);
	}

	// The root's Biome configs by the names its folder gives, and biome.json's own files.includes:
	// one regular biome.json, listed as spelled, whose includes hold the reserved negations that keep
	// pnpm lint and pnpm format off reserved files, and which leaves its linter and formatter on and
	// extends no other config, whose settings Biome would merge into it unread.
	// Biome takes no other spelling on Linux, so any other root entry it could take a config from is
	// refused, in any case as anyCase reads a name. This check alone holds the root's Biome configs:
	// scan-biome and tool-configs leave them to it.
	if (enabled.has("biome-root")) {
		const found: Refused[] = [];
		const exact = (rel: string): boolean => rel === BIOME_ROOT;
		let own = "missing" as Kind;
		let name = BIOME_ROOT;
		checkout.walk("", (rel, kind) => {
			if (exact(rel)) [own, name] = [kind, rel];
			else if (BIOME_CONFIGS.has(anyCase(rel))) found.push({ rel, kind: "unsupported" });
			return false;
		});
		const spelled = [...known, ...listing.untracked].some(exact);
		const json = own === "file" && spelled ? parseJson(text(name) ?? "") : undefined;
		if (own !== "file") found.push({ rel: BIOME_ROOT, kind: own });
		else if (!spelled) found.push({ rel: BIOME_ROOT, kind: "unlisted" });
		else if (!isObject(json)) found.push({ rel: BIOME_ROOT, kind: "unparsable" });
		else if (!negated(json)) found.push({ rel: BIOME_ROOT, kind: "unsupported" });
		else if (switchedOff(json)) found.push({ rel: BIOME_ROOT, kind: "unsupported" });
		else if (json.object.some(([key]) => key === "extends")) {
			found.push({ rel: BIOME_ROOT, kind: "unsupported" });
		}
		// A listed Biome config below the root takes files in for its folder, which could bring back
		// what the root's force-ignores leave out: each must be "root": true, a config Biome reads only
		// where the root config doesn't reach, in a folder the root's files.includes leaves out.
		const excluded = isObject(json) ? excludedFolders(json) : [];
		for (const rel of files) {
			const slash = rel.lastIndexOf("/");
			if (slash < 0 || !BIOME_CONFIGS.has(anyCase(rel.slice(slash + 1)))) continue;
			const nested = parseJson(text(rel) ?? "");
			const root = isObject(nested) ? nested.object.findLast(([key]) => key === "root")?.[1] : null;
			const folder = rel.slice(0, slash);
			const out = excluded.some((dir) => folder === dir || folder.startsWith(`${dir}/`));
			if (root !== true || !out) found.push({ rel, kind: "unsupported" });
		}
		refused.set("biome-root", found);
	}

	const tripLines =
		problems === null ? [] : tripwireLines(problems, names).filter((line) => line !== STOP_LINE);
	const own: string[] = [];
	for (const check of GATE_CHECKS) {
		const items = refused.get(check) ?? [];
		if (items.length === 0) continue;
		const line = `${TRIPWIRE} ${items.length} ${COUNTED[check]}`;
		own.push(
			names ? `${line}: ${items.map(({ rel, kind }) => `${rel} (${kind})`).join(", ")}` : line,
		);
	}
	if (tripLines.length + own.length > 0) {
		const leftovers = new Set<string>();
		let others = tripLines.length > 0;
		for (const check of GATE_CHECKS) {
			for (const { rel, kind } of refused.get(check) ?? []) {
				const named = reserved(rel) || reservedWord.test(rel);
				const plain = kind === "unlisted" && !isListed(rel) && !named;
				if (LEFTOVER_CHECKS.has(check) && plain) leftovers.add(rel);
				else others = true;
			}
		}
		const named = [...leftovers].map(leftoverLine);
		const stop = others ? STOP_LINE : LEFTOVER_STOP_LINE;
		return { ok: false, lines: [...tripLines, ...own, ...named, stop], listing, tracked };
	}
	const checked = problems?.checked ?? { paths: 0, untracked: 0, cargo: 0, rust: 0, modules: 0 };
	return {
		ok: true,
		lines: [checkLine({ ...checked, folders: folders.size })],
		listing,
		tracked,
		packages: packageNames,
	};
}

// The folders a Biome config's own files.includes leaves out by name: each ! or !! pattern of a plain
// folder path, with or without a /** after it.
function excludedFolders(json: JsonObject): string[] {
	const last = (holder: Json | undefined, key: string): Json | undefined =>
		isObject(holder) ? holder.object.filter(([name]) => name === key).at(-1)?.[1] : undefined;
	const includes = last(last(json, "files"), "includes");
	if (!Array.isArray(includes)) return [];
	return includes.flatMap((glob) => {
		const folder =
			typeof glob === "string"
				? /^!!?((?:[\w.-]+\/)*[\w.-]+)(?:\/\*\*)?$/.exec(glob)?.[1]
				: undefined;
		return folder === undefined || folder.split("/").some((part) => /^\.+$/.test(part))
			? []
			: [folder];
	});
}

// Whether a Biome config's own files.includes (the last of each key, as JSON.parse reads them) is
// an array holding each reserved negation, and only negations from the first of them on: Biome
// reads the patterns in order, so a later one that takes files in brings back what a force-ignore
// left out.
function negated(json: JsonObject): boolean {
	const last = (holder: Json | undefined, key: string): Json | undefined =>
		isObject(holder) ? holder.object.filter(([name]) => name === key).at(-1)?.[1] : undefined;
	const includes = last(last(json, "files"), "includes");
	if (!Array.isArray(includes)) return false;
	const first = includes.findIndex(
		(glob) => typeof glob === "string" && biomeNegations.includes(glob),
	);
	const later = includes.slice(Math.max(first, 0));
	return (
		biomeNegations.every((glob) => includes.includes(glob)) &&
		later.every((glob) => typeof glob === "string" && glob.startsWith("!"))
	);
}

// Whether a Biome config turns its linter or its formatter off where Biome reads one: at the top
// level, in a language's section or in an override, by an enabled key that isn't true. Either makes
// pnpm lint pass without checking what it turns off.
function switchedOff(json: Json): boolean {
	if (Array.isArray(json)) return json.some(switchedOff);
	if (!isObject(json)) return false;
	return json.object.some(([key, value]) => {
		if ((key === "linter" || key === "formatter") && isObject(value)) {
			if (value.object.some(([name, on]) => name === "enabled" && on !== true)) return true;
		}
		return switchedOff(value);
	});
}

// Set for an entry's children, to the listing's root, only after a passing gate (lib/bootstrap.ts
// holds it, for the entries that never load this file).
export { GATE_ROOT_ENV } from "./bootstrap.ts";
